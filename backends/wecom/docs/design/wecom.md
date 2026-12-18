# 企业微信 backend 设计（`backends/wecom`）

> 状态：已实现（`src/*.ts`、`tests/*.test.ts`、`README.md`），设计已通过审核。
> 面向实现者与审阅者。平台事实以 [调研文档](../research/wecom.md) 为准（下文 `[S#]` 指它的来源编号）；
> 公共约定见 [backends/README.md](../../../README.md)，合同见 [backend-contract.md](../../../../docs/design/backend-contract.md)。
> 标注“已核实（SDK）”的事实，是在已安装的 `@wecom/aibot-node-sdk@1.0.7` 的 `dist/index.esm.js` 里确认的，
> 调研文档没有覆盖这些细节。其中三处直接影响实现方式：`sendMessage` 把 `body` 原样展开进请求体
> （§3.1）、平台拒绝时 SDK 的拒绝理由是回执帧而不是 `Error`（§4.3）、`connect()` 同步返回（§3.1）。

## 0. 三个关键决定

1. **用官方 SDK，延迟导入，只改它的两个默认值**（§3.1）。订阅、心跳、回执关联与超时、断线重连都已经在
   SDK 里，自己实现等于在 backend 里再写一遍协议栈。改的两处是：网络断开后无限重连（SDK 默认 10 次后放弃，
   合计约 3 分钟）；把默认打到 `console` 的日志换成 `context.logger`。
2. **群聊的 @ 判定靠平台的投递规则，剔除靠正文**（§3.4）。回调里没有 mention 列表，@ 只体现在正文里。
   平台只在有人 @机器人 时才投递群消息 [S36]，所以“这是一条群聊回调”本身就说明被 @ 了。剔除时优先按
   用户配置的 `botName` 精确删除所有 `@机器人名`；没有配置就删掉开头的一个 `@词`。
3. **出站一律走主动推送，本地按会话控制发送节奏，不重试**（§4）。`aibot_send_msg` 不依赖回调的 `req_id`，
   而输出点一定由一条入站消息固定，天然满足“用户先在该会话发过消息”。超限的错误码没有文档，所以不等
   平台拒绝：每个会话按滚动窗口计数，60 秒内最多 25 条、1 小时内最多 900 条，满了就等最早一条过期。
   任何一次发送失败都不重试，直接返回 `false`。

## 1. 目标与范围

支持：

- 单聊（`chattype: 'single'`）里用户键入的文字：`text` 消息，以及 `mixed`（图文混排）消息里的文字部分；
- 群聊（`chattype: 'group'`）里真正 @机器人 的文字消息（同样只取 `text` 与 `mixed` 里的文字）；
- 引用回复：被引用消息的文字拼成 `> ` 引用块（§3.5）；
- 固定窗口与 `/set-window-here`（按 README §4）；
- 发送文本（平台只有 Markdown 类型，§7.3），超长消息无损分段；
- 按发送者 `from.userid` 的白名单。

不支持（入口处直接忽略，不报错）：

- 话题 / 线程：智能机器人没有这个概念，窗口就是“一个单聊”或“一个群”；
- 图片、文件、视频、语音的收发：入站只取用户键入的文字，语音消息的转写文本也不取；纯附件消息不调用 `input`；
- 模板卡片、流式回复、欢迎语（`enter_chat` 事件）、消息编辑与撤回、出站引用；
- 回调地址（Webhook）接入方式与扫码绑定（§6）；一个进程多个机器人。

## 2. 模块划分

源码全部是 TypeScript，由 `tsc -p backends/tsconfig.json` 就地编译（README §2）。

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | 合同的三个导出；启动顺序：校验 context 与配置 → 创建并启动 runtime | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send` |
| `src/config.ts` | 读取并校验 backend 自己的配置键，从环境变量取凭据 | `parseBackendConfig(raw, env = process.env)`、类型 `WecomConfig` |
| `src/platform.ts` | 与 SDK 有关的全部知识：延迟导入并构造客户端、SDK 日志适配、发送失败原因的描述 | `createWecomClient`、`describeSendFailure`；类型 `WecomClient`、`WecomFrame`、`WecomLogger` |
| `src/inbound.ts` | 入站的纯函数：把一帧判定为“忽略 / 命令 / 输入”，剔除 `@机器人`，拼引用块 | `parseInbound`、`stripBotMention`；类型 `Target`、`ChatType`、`Parsed` |
| `src/runtime.ts` | 有状态的部分：SDK 事件订阅、去重、固定窗口、发送预算、`send`、固定回执、`stop` | `createRuntime({ config, logger, input, createClient, clock? })` |

依赖方向：`index → config / platform / runtime`，`runtime → inbound / platform` 与 `../shared/src/segment.js`，
`inbound` 不依赖其它文件。只有 `platform.ts` 的 `createWecomClient` 引用 SDK，而且是在函数体内
`await import(...)`。不使用 SDK 的类型，需要的最小形状在 `platform.ts` 里自己声明，所以编译后的 `src/*.js`
没有任何对 SDK 的静态 import，没装 SDK 也能加载模块（简报的硬性约束）。

```ts
// platform.ts
interface WecomClient {            // runtime 需要的最小能力；真实的 WSClient 在结构上满足它，测试提供替身
  on(event: 'authenticated' | 'reconnecting' | 'error'
        | 'event.disconnected_event' | 'message', handler: (...args: never[]) => void): unknown
  connect(): void
  disconnect(): void
  sendMessage(chatId: string, body: Record<string, unknown>): Promise<unknown>
}
interface WecomFrame { cmd: string; headers: { req_id: string }; body: Record<string, unknown> }   // SDK 推来的帧
interface Clock {                  // 默认真实时钟；测试注入虚拟时钟
  now(): number
  sleep(ms: number): { promise: Promise<void>; cancel(): void }
}

// inbound.ts
type ChatType = 'single' | 'group'
interface Target { chatId: string; chatType: ChatType }    // 单聊：发送者的 userid；群聊：chatid
type Parsed =
  | { kind: 'ignore'; reason: 'unsupported' | 'bot' | 'missing-fields' | 'not-allowed'; senderId?: string }
  | { kind: 'command'; target: Target }
  | { kind: 'input'; target: Target; senderId: string; text: string }

// runtime.ts —— clock 是测试注入点；预算等待与截止计时都经过 clock
createRuntime({ config, logger, input, createClient, clock? }): {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}
```

`login/` 目录：**不需要**（§6）。

实现时删除旧文件：`src/*.mjs`、`tests/*.mjs`。旧的 `docs/analysis.md`、`design.md`、`design-review.md`、
`code-review.md`、`protocol.md`、`README.md` 已被 `docs/research/wecom.md` 与本文取代，一并删除。按 README §7
重写 `backends/wecom/README.md`（现有文档里“登录管理后台创建机器人”“18000 字节分段”“群聊 @ 只是平台假设”
三处结论已过时）。

## 3. 入站数据流

### 3.1 连接：官方 SDK，延迟导入，改两个默认值

```ts
export async function createWecomClient(
  config: WecomConfig,
  log: WecomLogger,
  loadSdk: () => Promise<{ WSClient: new (options: Record<string, unknown>) => WecomClient }> =
    () => import('@wecom/aibot-node-sdk'),
): Promise<WecomClient> {
  let sdk
  try {
    sdk = await loadSdk()
  } catch (cause) {
    throw new Error('dsh-imi wecom: 无法加载 @wecom/aibot-node-sdk，请确认已安装依赖（npm install）', { cause })
  }
  return new sdk.WSClient({
    botId: config.botId,
    secret: config.secret,
    maxReconnectAttempts: -1,       // 网络断开后无限重连；SDK 自带指数退避，1 秒起步、上限 30 秒
    logger: sdkLogger(log),         // 丢弃 info / debug，把 warn / error 转给 logger.warn
    ...(config.wsUrl === null ? {} : { wsUrl: config.wsUrl }),
  })
}
```

`loadSdk` 参数只是为了让测试能检查传给 SDK 的选项。

选择 SDK 而不是自己实现的理由：

- 协议里的每一步 SDK 都已经做了：建连后发订阅帧、每 30 秒心跳、连续两次没有回应就判定连接失效、
  按 `req_id` 关联回执并设 5 秒超时、断线后指数退避重连、认证失败单独计数 [S29][S30]（已核实（SDK））。
  自己实现要在 backend 里维护一套 WebSocket 协议栈，而 `ws` 只是 SDK 的间接依赖，不是本仓库的直接依赖。
- SDK 的行为满足合同：连接关闭时，所有还没收到回执的发送立刻被拒绝（已核实（SDK）），`send` 不会挂死；
  SDK 在 WebSocket 的 `message` 回调里同步调用我们的处理函数（已核实（SDK）），所以两条消息调用 `input`
  的先后就是它们到达的先后。

必须改的两个默认值（都是已核实（SDK）的事实）：

1. **重连次数。** 默认最多 10 次，退避 1、2、4…30 秒，合计约 3 分钟，用尽后发出
   `WSReconnectExhaustedError` 并永久停止。合同 §4 把断线重连列为 backend 的职责，一次几分钟的网络中断
   不应让机器人永久离线，所以设为 `-1`（无限）。退避上限是 30 秒，长时间断网时每分钟最多两次订阅尝试，
   不会撞上订阅请求的频率保护 [S35]。
2. **日志。** SDK 默认用 `console` 输出日志，`debug` 级别还会打印每一条入站消息的完整 `body`。合同 §11
   不允许 backend 用 `console`，所以换成适配器：`info` / `debug` 丢弃，`warn` / `error` 把全部参数拼成
   一行、加前缀转给 `logger.warn`（合同的 logger 只有 `info` 和 `warn` 两个方法）。SDK 的日志不包含 Secret。

保持 SDK 默认的一个值：**认证失败最多重试 5 次**（退避 1、2、4、8、16 秒，约 31 秒）。认证失败意味着
Bot ID 或 Secret 不对，或者机器人没有以长连接方式接入，重试无益；用尽后 SDK 发出带
`code: 'WS_AUTH_FAILURE_EXHAUSTED'` 的错误并停止。

另有一处不改选项、改调用方式：SDK 的 `sendMessage` 不设 `chat_type`，走“优先按群聊解析”的兼容模式 [S32]，
而官方建议显式设置 [S35]。SDK 把 `body` 原样展开进请求体（已核实（SDK）），所以本 backend 在 `body` 里
自己带上 `chat_type`（§4.3）。

`index.ts` 的启动顺序：校验 `context`（缺 `logger` 或 `input` 抛错）→ 已启动或正在启动则抛
`backend already started` → `parseBackendConfig`（配置或凭据错误抛错）→ `createRuntime` 并 `await start()`
（SDK 未安装时 `start` 抛错，抛错前先 `stop()` 清理）→ 把 runtime 记到模块变量里。

`runtime.start()` 只做三件事：`client = await createClient(config, logger)`、订阅下面的事件、
`client.connect()`。`connect()` 是同步的，只负责建立 WebSocket，认证在后台完成（已核实（SDK））。
`start` 不等认证结果，插件加载不被网络阻塞。凭据是否有效只能由平台在订阅时回答，回答否定时按下面的
“断线后的行为”处理。

**断线后的行为。** 三种情形，backend 都不自行恢复，只记日志：

| 情形 | SDK 的行为 | 本 backend |
|---|---|---|
| 网络断开、心跳超时 | 自动重连，退避 1 秒到 30 秒，不设次数上限 | 每次重连前 SDK 发 `reconnecting` 事件，本 backend 对每个 `reconnecting` 记一条 warn（含第几次）；认证失败引起的那次重试除外——SDK 在认证失败后同样会发 `reconnecting`，本 backend 用前一个 `error` 事件是否为认证失败来区分，这种情况不再多记一条“连接断开”；断线期间 `send` 返回 `false`；连上后继续收消息。离线期间的消息不补处理（平台是否补推未确认） |
| 认证失败：Bot ID / Secret 不对，或机器人没有以长连接方式接入 | 每次失败发一条 `error` 事件；重试 5 次后停止，发 `WS_AUTH_FAILURE_EXHAUSTED` | 每条认证失败的 `error` 事件都记一条 warn，内容含平台的 `errcode` 和 `errmsg`——这是区分“Secret 填错”和“未开启长连接”的直接线索；用尽后另记一条 warn，提示检查 Bot ID、Secret 和机器人的接入方式后重启 dsh；此后不收不发 |
| 被另一个连接挤下线（收到 `disconnected_event`） | 不重连 [S30] | 记 warn，提示同一组 Bot ID / Secret 只能运行一个进程，确认后重启 dsh；此后不收不发 |

被挤下线时不自动重连是刻意的：重连会把对方挤下线，两个进程互踢，还会反复触发有频率保护的订阅请求 [S35]。
后两种情形都需要人工介入，处理后重启 dsh 即可。本 backend 不订阅 `disconnected` 事件：被挤下线时 SDK
也会先发 `disconnected`，在那里记日志会多出一条误导性的“连接断开”；网络断开的日志只挂在 `reconnecting` 上。

### 3.2 事件形态

只订阅 SDK 的 `message` 事件来收消息，它只对 `cmd: 'aibot_msg_callback'` 的帧触发；事件回调走 `event`
系列，本 backend 只订阅其中的 `event.disconnected_event`（已核实（SDK））。消息帧的形状是
`{ cmd, headers: { req_id }, body }`，本 backend 只读 `body` 的这些字段 [S35][S36]：

| 字段 | 用途 |
|---|---|
| `msgid` | 去重键（§3.6） |
| `aibotid` | 机器人自己的 id；用于识别机器人自己的消息（§3.3） |
| `chattype` | `single` 单聊 / `group` 群聊；其它值忽略 |
| `chatid` | 群聊的会话 id；单聊没有这个字段 |
| `from.userid` | 发送者；白名单按它匹配，单聊的会话 id 也用 |
| `msgtype` | 只处理 `text` 和 `mixed` |
| `text.content` | `text` 消息的正文 |
| `mixed.msg_item[]` | `mixed` 消息的子项，只取 `msgtype: 'text'` 的 `text.content`，按顺序用换行拼接 |
| `quote` | 用户引用了另一条消息时出现，结构与消息体相同（§3.5） |
| `compat_info` | 值存在且不为 `null` 时表示不是普通用户的消息（来自智能助理或频道）[S35][S36]，忽略；值为 `null` 视为不存在（防止平台对普通消息也带上这个字段） |

帧里没有 mention 字段 [S33]。`headers.req_id` 本 backend 不使用（§4.1）。

### 3.3 处理步骤

`runtime.handleFrame(frame)` 是同步函数，从入口到 `input()` 之间没有任何 `await`：

```ts
function handleFrame(frame: WecomFrame) {
  if (stopped) return
  const msgid = frame?.body?.msgid
  if (typeof msgid !== 'string' || msgid === '') return
  if (seen.has(msgid)) return                        // 去重先于解析：重复推送不再记日志
  seen.add(msgid)
  if (seen.size > MAX_SEEN_IDS) seen.delete(/* 最早加入的那个 */)

  const parsed = parseInbound(frame, config.allowedUsers, config.botName)
  if (parsed.kind === 'ignore') {
    if (parsed.reason === 'not-allowed') warn(`忽略白名单之外的用户 ${parsed.senderId} 发来的消息`)
    else if (parsed.reason === 'missing-fields') info('忽略缺少发送者或会话 id 的消息')
    return                                           // unsupported、bot 是正常现象，不记日志
  }
  if (parsed.kind === 'command') {                   // /set-window-here：固定窗口并发回执，不调用 input
    pin = parsed.target
    sendReceipt(parsed.target)
    return
  }
  if (pin !== null && !sameTarget(pin, parsed.target)) return   // 其它窗口的消息静默忽略
  if (pin === null) pin = parsed.target              // 窗口未固定：首条有效输入自动固定，不发回执

  info(`已接收 ${parsed.target.chatType} 消息，发送者 ${parsed.senderId}`)
  callInput(parsed.text)                             // 包在 try/catch 里，返回的 promise 也挂上 .catch，两种情况都只记 warn
}
```

`parseInbound(frame: unknown, allowedUsers, botName)` 是纯函数，参数按 `unknown` 接收、自己检查形状，
所以 `inbound.ts` 不需要引用其它文件。它按顺序判定：

| 步骤 | 条件 | 结果 |
|---|---|---|
| 1 | `frame.cmd` 不是 `aibot_msg_callback`，或 `body` 不是对象 | 忽略 |
| 2 | `body.compat_info` 存在且不为 `null` | 忽略（`unsupported`）；值为 `null` 时视为不存在 |
| 3 | `body.chattype` 不是 `single` 或 `group` | 忽略 |
| 4 | `body.from.userid` 等于 `body.aibotid` | 忽略（`bot`） |
| 5 | 缺 `from.userid`；群聊缺 `chatid` | 忽略（`missing-fields`） |
| 6 | `allowedUsers` 非空且不包含 `from.userid` | 忽略（`not-allowed`） |
| 7 | `msgtype` 不是 `text` / `mixed`，或者取出的文字 `trim()` 后为空 | 忽略（`unsupported`） |
| 8 | 群聊：剔除 `@机器人`（§3.4）后 `trim()` 为空 | 忽略 |
| 9 | 正文（群聊已剔除 `@机器人`）`trim()` 后恰好是 `/set-window-here` | 命令 |
| 10 | 其它 | 输入：`text = 引用块 + 正文` |

说明：

- 第 4 步是防御性的：回调里没有“发送者是不是机器人”的标志，平台是否会把机器人自己的消息回推也未确认；
  用户的 userid 不会等于机器人的 `aibotid`，这条规则不会误伤。
- 第 6 步的日志带上发送者的 userid，方便用户把它填进 `allowedUsers`。机器人创建者不是企业超级管理员时，
  `from.userid` 是加密后的密文 [S44]，白名单里要填日志里出现的那个值。
- 私聊正文里的 `@` 不做任何处理（合同 §5：DM 文本不按 mention 处理）。

### 3.4 `@bot` 判定与剔除

**判定**：`chattype === 'group'` 的回调就是 @机器人 的消息。依据是平台的投递规则——“用户群里 @ 智能机器人”
是触发回调的场景，平台只把这类群消息推给机器人 [S36]（调研 §6.4 已核实这一依据）。正文里有没有
“@机器人”字样不作为依据。合同 §5 要求“不能用正文里的字样冒充 mention”，本 backend 依据的是平台的投递
规则，不是文字。

**怎样确定机器人自己的名字或 id**：

- id：每条回调的 `body.aibotid` 就是机器人自己的 id，与配置里的 Bot ID 相同。
- 名字：正文里的 @ 写的是机器人的名字（官方示例 `"@RobotA hello robot"` [S35]），而回调里没有名字字段，
  平台也没有提供查询机器人信息的接口。所以名字只能由用户提供：配置键 `botName`，可选。

**剔除规则**（只对群聊、只对正文；引用内容不处理）：

```ts
export function stripBotMention(text: string, botName: string | null): string {
  if (botName !== null) {
    // @botName 后面紧跟字母或数字的不算命中：botName 为 Robot 时，@RobotA 不是 @Robot
    const mention = new RegExp(`@${escapeRegExp(botName)}(?![\\p{L}\\p{N}])`, 'gu')
    const stripped = text.replace(mention, '')                      // 所有出现都删
    if (stripped !== text) return stripped
  }
  return text.replace(/^\s*@\S+\s*/u, '')                             // 名字未知或没有命中：删开头的一个“@词”
}
```

结果再 `trim()`。配置了 `botName` 且正文里确实命中了 `@botName` 时，只做精确剔除，不再删开头的 `@词`，
这样其他用户的 @ 不会被误删。没有配置 `botName`，或配置的名字在正文里没有出现（例如写错了），退回
启发式：删掉开头的一个 `@` 加非空白字符再加空白。

| 群聊原文 | `botName` | 送入核心的正文 |
|---|---|---|
| `@RobotA 帮我看看日志` | 未设置 | `帮我看看日志` |
| `@RobotA` | 未设置 | 空，忽略 |
| `@DSH 助手 帮我看看日志` | `DSH 助手` | `帮我看看日志` |
| `@DSH 助手 帮我看看日志` | 未设置 | `助手 帮我看看日志`（局限，见下） |
| `@RobotA @RobotA 在吗` | `RobotA` | `在吗` |
| `@RobotA @alice 在吗` | `RobotA` | `@alice 在吗` |
| `@alice @RobotA 在吗` | 未设置 | `@RobotA 在吗`（局限，见下） |
| `@RobotA /set-window-here` | 未设置 | 命令 |
| `@RobotA 你好` | `Robot` | `你好`（`@RobotA` 不算命中 `@Robot`，退回启发式） |

启发式的两个局限：机器人名字里有空格时只能删掉第一个词；只删开头的一个，所以 `@alice @RobotA` 会删掉
`@alice` 而留下 `@RobotA`。设置 `botName` 后两种情况都能正确处理。精确命中的边界只排除字母和数字：
`botName` 是别的名字的前缀时（`Robot` 与 `RobotA`）不会误删，但如果别的名字是用符号接在它后面
（例如 `@Robot-2`），仍会被当作命中。@ 与正文之间的分隔符，官方示例里是空格 [S35]，客户端是否总是
普通空格未确认；正则里的 `\s` 覆盖所有 Unicode 空白（包括某些微信客户端使用的 U+2005），不影响识别。

### 3.5 引用拼装

`body.quote` 存在表示用户引用了另一条消息，它的 `msgtype` 可以是 `text`、`image`、`mixed`、`voice`、
`file`、`video` [S36]。本 backend 取其中的文字：`text` 取 `text.content`，`mixed` 把文字子项按顺序用换行
拼接（与正文共用一个 `extractText`）。图片、文件、语音、视频的引用没有可取的文字，省略引用块，只送正文
（合同 §6）。

引用块的格式（合同 §6）：

```text
> 引用内容第一行
> 
> 引用内容第三行
消息正文
```

- 换行统一为 `\n`，去掉末尾的空行；空行也写成 `> `（带一个空格），保证每一行都以 `> ` 开头，核心据此
  识别引用块。
- 引用文字超过 2000 个 UTF-16 code unit 时截断并加 `…`，截断不拆开代理对。
- 引用块以一个换行结尾，后面直接是正文。先剔除正文里的 `@机器人`，再拼引用；引用内容里的 `@` 原样保留。
- 用户在正文里手打的 `> ` 开头的行属于正文，不剥离。

### 3.6 去重

平台可能因为网络原因重复推送同一条消息 [S35][S36]。runtime 用一个 `Set` 记录已处理的 `msgid`，超过
1000 条时删最早加入的一条；只在内存里，进程重启后清空。本 backend 不拆分也不合并气泡，同一条消息的
重复推送必然带着同一个 `msgid`。

### 3.7 `/set-window-here` 与窗口

窗口（输出点）是一个会话：`Target = { chatId, chatType }`。单聊的 `chatId` 是发送者的 userid，群聊的
`chatId` 是 `chatid`；`chatType` 和 `chatId` 都相同才是同一个窗口。企业微信没有话题，窗口不细分到话题。

识别（README §4）：§3.3 第 9 步的正文（群聊已剔除 `@机器人`、尚未拼引用）`trim()` 后恰好等于
`/set-window-here`。带参数、多余文字、换行或大小写不同都不算命令，按普通输入处理；引用着另一条消息、
正文恰好是命令的也算命令。

放行与固定：

- 截获在 `allowedUsers` 过滤之后（第 6 步先于第 9 步）。
- 任何聊天里的命令都执行：把窗口固定到命令所在的聊天，然后发回执。同一窗口重复执行也固定并发回执。
- 窗口未固定时，第一条会调用 `input` 的消息自动把所在聊天固定为窗口，不发回执。
- 窗口固定后，其它聊天的消息静默忽略：不调用 `input`、不回复、不发回执。
- 输出点只在内存里，进程重启后为空。

回执：固定后向命令所在的聊天发送 `[窗口] 已固定在此处。`（文本在本 backend 里复制一份，不建共享常量）。
它由入站处理直接触发，经 §4.2 的 `deliver` 发送，时间预算与 `send` 相同，也占用该会话的发送预算。
它不经过核心，不与在途的 `send` 串行，不调用 `input`。失败或超时只记 warn，不重试，不回滚固定；
`stop` 时放弃仍在发送中的回执。

## 4. 出站数据流

### 4.1 `imi_backend_send(text)`

核心保证串行调用（合同 §1），所以 `send` 写成朴素的顺序函数，不建队列：

```ts
function send(text: string): Promise<boolean> {
  if (stopped || pin === null) return Promise.resolve(false)   // 没有输出点，或已停止
  if (typeof text !== 'string') return Promise.resolve(false)
  if (text.trim() === '') return Promise.resolve(true)          // 没有要发的内容，不调用 SDK
  const deadline = clock.now() + SEND_DEADLINE_MS
  return bounded(deliver(text, pin, deadline), deadline)       // 输出点在开始执行时读取
}
```

- 空串和纯空白的文本返回 `true`：没有要发的物理消息，也就没有失败。
- 一次调用是一条逻辑消息，用共享模块 `segmentText(text, MAX_CHUNK_BYTES, utf8ByteLength)` 拆成多条物理
  消息（§7.1）。footer 所在的最后一行由分段模块保证落在最后一段。
- 所有消息都用主动推送 `aibot_send_msg`（SDK 的 `sendMessage`），不用带回调 `req_id` 的被动回复。理由：
  被动回复的 `req_id` 有有效期且时长未确认（错误码 `846604` [S40]），还受“不允许重复回复”约束（`846606`）；
  主动推送没有这些约束，而本 backend 的输出点一定由一条入站消息固定，“用户先在该会话发过消息”的前提
  [S35] 天然满足。两种发送合计计入同一个会话预算（§4.2）。参考实现用流式回复发第一段 [S15]，本 backend
  不采用：流式消息有 10 分钟内必须结束的规则 [S17]，对一次发完的发送模型没有好处。
- 分段按顺序逐条发送。任何一条最终失败，这条逻辑消息返回 `false`，后面的分段不再发送；已发出的不撤回。
- `send` 的调用栈内不会调用 `input`。

### 4.2 `deliver` 与发送预算

`send` 与固定回执共用一个 `deliver`：

```ts
async function deliver(text: string, target: Target, deadline: number): Promise<boolean> {
  for (const chunk of segmentText(text, MAX_CHUNK_BYTES, utf8ByteLength)) {
    if (stopped || clock.now() >= deadline) return false
    if (!(await waitForSlot(target.chatId, deadline))) return false    // 预算已满：等到名额，或放弃（记 warn）
    if (!(await post(target, chunk))) return false                     // 平台拒绝、超时、断线（记 warn）
  }
  return true
}
```

平台的频率限额是每个会话（回复与主动推送合计）每分钟 30 条、每小时 1000 条 [S35]；超出时返回什么
错误码没有文档（调研 §4.3）。所以本 backend 不等平台拒绝，自己控制节奏：

- runtime 为每个会话（按 `chatId`）保存最近一小时内的发送时间戳。**每次尝试都记一条**，包括失败和超时
  的尝试——平台可能已经投递并计入了它们。
- `waitForSlot`：最近 60 秒内的条数达到 25，或者最近 1 小时内的条数达到 900 时，计算最早一条过期还需要
  多久。等待之后还要给平台回执留出 5 秒（SDK 的回执超时），留不出就放弃并记 warn（带上最近的条数）；
  否则 `await clock.sleep(等待时长)`，然后记下本次的时间戳。
- 25 和 900 是在官方数字之下留的余量，用来吸收两处差异：平台的“每分钟”是固定窗口还是滚动窗口未确认；
  回执与 `send` 可能同时取名额，各记一条。
- 预算等待计入本次发送的 60 秒预算（§4.4）。预算刚被填满时，下一条发送要等将近 60 秒，留不出回执时间，
  会立即放弃：用户在聊天里看到 `[发送失败] 消息未送达。`，日志里有 warn。README 会建议用
  `/output-interval <秒>` 聚合输出，减少一个回合里的气泡数。

### 4.3 一次发送：`post`，以及错误怎样判断和记录

```ts
async function post(target: Target, content: string): Promise<boolean> {
  try {
    await client.sendMessage(target.chatId, {
      chat_type: target.chatType === 'group' ? 2 : 1,     // 官方建议显式设置：1 单聊（userid），2 群聊 [S35]
      msgtype: 'markdown',                                // 主动推送没有纯文本类型 [S35][S31]
      markdown: { content },
    })
    return true
  } catch (reason) {
    warn(`发送失败：${describeSendFailure(reason)}（该会话最近 60 秒已尝试发送 ${recentCount(target.chatId)} 条）`)
    return false
  }
}
```

- SDK 对每次发送等待回执，5 秒没有收到就拒绝；连接关闭或尚未连接时也会拒绝（都已核实（SDK））。
  `post` 不再自己设计时器，失败一律返回 `false`，不抛异常。
- **错误的两种形态。** 平台拒绝时，SDK 拒绝的理由是回执帧本身，带有 `errcode` 和 `errmsg`，不是 `Error`
  （已核实（SDK）；SDK 的类型注释写的是“超时或 errcode 非 0 时 reject(Error)”，与代码不符）。超时和断线
  时拒绝的理由才是 `Error`。`describeSendFailure` 区分两者：前者写成 `平台拒绝（errcode 846607：…）`，
  后者取 `message`。
- **不做错误码分支**，任何失败都不重试：
  - `846607` 的官方说明是“频率超限，或用户未在该会话中给机器人发过消息”[S40]，两种原因共用一个码，
    无法区分。本 backend 只向有入站记录的会话发送，所以多半是频率限制，或者未公开的每日总量限制；
    日志里的本地计数可以帮助判断。
  - 其它错误码原样记入日志（`846601` 机器人未开启长连接模式、`846609` 机器人未订阅、`45009`、`48002`
    等 [S40]），用户对照 README 的错误码表处理。
  - 超时（发出去了但没有回执）不重试：消息可能已经送达，重发会产生重复气泡。断线、未连接也不重试，
    不缓存到以后再发（合同 §7）。

### 4.4 有限时间返回与 `stop`

- **截止时间。** 每次 `send`（以及每条回执）从调用起有 60 秒（`SEND_DEADLINE_MS`），覆盖全部分段、
  预算等待和等待平台回执的时间。`bounded` 让 `deliver` 与“截止时间到”“已停止”两个信号赛跑，后两者
  到达时立即返回 `false`：

  ```ts
  function bounded(operation: Promise<boolean>, deadline: number): Promise<boolean> {
    const timer = clock.sleep(deadline - clock.now())
    const result = Promise.race([operation, timer.promise.then(() => false), stoppedPromise.then(() => false)])
    result.then(timer.cancel, timer.cancel)   // 操作或“已停止”先结束时取消截止计时器，不留挂起的定时器
    return result
  }
  ```

  正常情况下每个物理消息的回执在 5 秒内必有结果，60 秒只是兜底；操作先结束时截止计时器被取消，不会
  留下拖住进程退出的定时器。到达截止时间时还在等待的那个 SDK 调用不取消，它稍后自行结束，结果被丢弃。
- **`stop()`**：

  ```ts
  async function stop() {
    if (stopped) return
    stopped = true
    resolveStopped()        // 在途的 send 与回执立即以 false 结束
    client?.disconnect()    // SDK 关闭连接，并拒绝所有等待回执的发送（已核实（SDK））
  }
  ```

  之后事件处理函数一律直接返回，`send` 一律返回 `false`。`imi_backend_stop` 先把模块级的 runtime 引用
  置空再调用 `stop()`，所以停止之后到达的 `send` 立即返回 `false`。

### 4.5 固定回执

`sendReceipt(target)` 不等待地执行
`bounded(deliver('[窗口] 已固定在此处。', target, clock.now() + SEND_DEADLINE_MS), deadline)`。它与在途的
`send` 可能同时调用平台，先后顺序不做保证；两者都经过 `waitForSlot`，并发时各占一个名额。失败只记 warn
（原因已由 §4.2、§4.3 记录），不回滚固定；`stop` 时在途的回执被放弃，不记错误。

## 5. 配置

backend 只读下表的键，其余键（包括核心键）忽略。配置值不合法时 `start` 抛错，错误信息写明键名和期望的格式。

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `botIdEnv` | 可选 | `DSH_IMI_WECOM_BOT_ID` | 存放 Bot ID 的环境变量名 |
| `secretEnv` | 可选 | `DSH_IMI_WECOM_SECRET` | 存放 Secret 的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 发送者 `from.userid` 白名单，单聊和群聊都生效；必须是非空字符串组成的数组，`null` 报错；空数组表示不限制 |
| `botName` | 可选 | 未设置 | 机器人在企业微信里的名字，用于精确剔除群聊正文里的 `@机器人名`（§3.4）；非空、不含换行的字符串。机器人名字里没有空格、也不在意正文中间的 @ 时可以不填 |
| `wsUrl` | 可选 | 未设置（SDK 默认 `wss://openws.work.weixin.qq.com` [S24]） | 私有部署企业的长连接地址 [S35]；必须是 `wss://`，且不能带用户名或密码——SDK 会把 Secret 发到这个地址 |

凭据只从环境变量读取，不写进 YAML：`process.env[botIdEnv]` 和 `process.env[secretEnv]`，去掉首尾空白后
不能为空，否则 `start` 抛错，错误信息只含变量名。Secret 不写日志、不写偏好、不写窗口状态。

核心的 `markdown` 键本 backend **不读取**：两种取值下发送方式相同，原因见 §7.3。

写成常量、不做成配置的项：

| 常量 | 值 | 说明 |
|---|---|---|
| `MAX_CHUNK_BYTES` | 20000 | 每条物理消息的 UTF-8 字节上限（§7.1） |
| `SEND_DEADLINE_MS` | 60 000 | 一次 `send` 或一条回执的总预算 |
| `ACK_MARGIN_MS` | 5 000 | 预算等待之后必须给平台回执留出的时间（SDK 的回执超时也是 5 秒），留不出就放弃（§4.2） |
| `SENDS_PER_MINUTE` / `SENDS_PER_HOUR` | 25 / 900 | 每个会话的本地发送预算（§4.2） |
| `MAX_SEEN_IDS` | 1000 | 去重缓存条数 |
| `MAX_QUOTE_UNITS` | 2000 | 引用块截断长度（UTF-16 code unit） |

删除的旧键：`sendTimeoutMs`（改为常量 `SEND_DEADLINE_MS`）、`maxReconnectAttempts`（固定为无限重连，§3.1）。

## 6. 登录

企业微信智能机器人的“登录”就是一对凭据：Bot ID 和 Secret。它们是静态配置，每次连接都用同一对重新订阅
[S24][S29]；是否会过期未确认（§8.2）。整个过程不需要扫码。用户要做的：

1. 在企业微信客户端进入 **工作台 → 智能机器人 → 创建机器人 → 手动创建**，选择 **API 模式创建**，连接方式
   选 **使用长连接**。页面生成 Bot ID 和 Secret，需要妥善保存 [S41]。
2. 如果创建页看不到 Bot ID 和 Secret，说明没有“长连接方式接入”的权限：通讯录超过 1000 人的企业默认
   没有人有这个权限。请管理员在 **管理后台 → 智能专区 → 智能机器人 → 权限管理 → API 模式管理** 里授权，
   或者提交审批单 [S41]。
3. 配置机器人的可见范围，让要使用的成员能看到它 [S41]；群聊场景把机器人拉进群。
4. 把 Bot ID 和 Secret 写进环境变量（§5），然后启动 dsh。日志出现 `已连接并通过认证` 即表示接通；
   在单聊里发一条消息，日志里的 `已接收 single 消息，发送者 …` 可以查到自己的 userid，用于填写
   `allowedUsers`。

`login/` 目录不需要脚本。平台没有可以单独验证凭据的 HTTP 接口，凭据只在建立长连接、发送订阅帧时被校验
[S35]。一个检查脚本如果自己做一次订阅，就会把正在运行的进程挤下线（每个机器人只允许一条长连接 [S35]），
所以不做。凭据错误时的表现见 §3.1“断线后的行为”的第二行。

扫码绑定（调研 §3.4）依赖没有公开文档的接口，本 backend 不接入。

## 7. 平台限制的应对

### 7.1 单条消息长度

`markdown.content` 最长 20480 字节，按 UTF-8 计 [S35][S38]。本 backend 取 **20000 字节**作为分段上限，用
共享模块的 `segmentText(text, MAX_CHUNK_BYTES, utf8ByteLength)`。官方没有说明边界是否包含等号、按什么口径
计量，留 480 字节余量没有代价。分段规则由共享模块保证：拼接无损、footer 落在最后一段、不拆代理对和
CRLF。分段不识别 Markdown 语法，很长的代码块或表格可能被切到两条消息里，后一条的渲染会不完整。

### 7.2 回复预算

平台的规则（调研 §4）：收到消息回调后 24 小时内可以回复该会话；主动推送要求用户先在该会话发过消息；
回复与主动推送合计，每个会话每分钟 30 条、每小时 1000 条 [S35]。超出后的错误码、每日总量上限、提额办法
都没有文档。

本 backend 的做法：

- **发送方式**：一律主动推送（§4.1）。24 小时的回复窗针对的是被动回复；主动推送没有时间窗的说法，长时间
  没有互动的会话是否仍能推送未确认。
- **节奏**：本地按会话做滚动窗口预算，60 秒 25 条、1 小时 900 条，满了就等到最早一条过期，等待受 60 秒
  总预算约束（§4.2）。正常使用远达不到上限：一条逻辑消息通常只有一两个气泡。
- **用户文档要写的建议**：一个回合的气泡数越少越不容易撞额度。dsh-imi 默认 `outputIntervalSec = 0`，
  多工具回合可能产生多条逻辑消息；建议用 `/output-interval <秒>` 聚合输出。

### 7.3 Markdown

- 企业微信智能机器人原生渲染 Markdown，不需要开关：发送时用 `msgtype: 'markdown'` 即可 [S35]。长连接方式
  下发送文本只有这一种类型，没有纯文本类型（只有欢迎语能用 `text`）[S35][S31]。
- 所以出站一律以 Markdown 发送，核心的 `markdown` 键为 `true` 或 `false` 时 backend 的做法相同：
  **原样发送，不转义，不改写**。
- `markdown: true` 时核心输出的就是 Markdown，平台按 Markdown 渲染，两者匹配。
- `markdown: false` 时核心输出的是按终端排版的纯文本，平台仍然按 Markdown 渲染。调研只确认了官方示例
  覆盖的语法（标题、斜体、加粗、列表、引用、链接、图片、分割线、行内代码、围栏代码块、表格 [S35][S38]），
  没有逐条列出哪些字符会被当作语法；反斜杠转义是否受支持、老客户端是否降级为纯文本，都**未确认**。
- 不做转义的理由：语法集合和转义方式都没有依据，猜错的代价是每条消息里都出现可见的反斜杠，比个别符号
  被误渲染更糟；参考实现 dsh-im 也是原样发送 [S48]；模型的回复本身通常就是 Markdown，按 Markdown 渲染
  一般正是期望的效果。
- 已知影响（`markdown: false` 时）：行首的 `#`、`>`、`-`、`*`、`---`、“数字加句点”，以及成对的 `*`、`_`、
  反引号和 `[文字](链接)` 可能被渲染成标题、引用、列表、强调、代码或链接；其中哪些真的会被渲染未确认。
  原文完整发出，但标记符号会在渲染时被吃掉：例如星号包裹的文字显示为斜体，星号本身不再显示；行首的
  井号变成标题。README 照此说明，并告诉用户：希望显示效果可预期时把 `markdown` 设为 `true`。
- 平台没有关闭渲染的途径。`template_card` 的排版更可控 [S35]，但不在本 backend 的范围内。

### 7.4 其它平台约束

- **单连接**：每个机器人同一时间只能有一条长连接，新连接会挤掉旧连接 [S35]。同一组 Bot ID / Secret 只能
  运行一个 dsh 进程。
- **接入方式二选一**：机器人在管理端切换到“回调地址”方式后，长连接失效 [S35]。预计表现为认证失败
  （§3.1；对应的错误码应是 `846601`“机器人未开启长连接模式” [S40]，未实测）。
- **入站文本长度**：官方没有给出上限（未确认）。本 backend 不截断入站正文，原样交给核心；只有引用块按
  2000 截断。
- **发送者 userid 可能是密文**：机器人创建者不是超级管理员时，`from.userid` 是加密后的值 [S44]，白名单按
  日志里显示的值填写。

## 8. 错误处理

尺度是“让用户知道有异常即可”：记日志、返回 `false`、让插件加载失败，不做重试框架或恢复机制。日志经
`context.logger`，前缀 `[dsh-imi:backend:wecom]`，不输出 Secret。

### 8.1 各失败路径

| 失败路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context` 缺 `logger` 或 `input` | `start` 抛错 | 插件加载失败 |
| 配置键的值不合法；环境变量里没有 Bot ID 或 Secret | `start` 抛错，信息含键名或变量名 | 插件加载失败 |
| 同一进程第二次 `start` | 抛错 `backend already started` | 插件加载失败 |
| SDK 未安装（延迟导入失败） | `start` 抛错，提示安装依赖 | 插件加载失败 |
| 认证失败：Bot ID / Secret 错误，或机器人没有以长连接方式接入 | 每次失败的 `error` 事件都记 warn，含平台的 `errcode` 和 `errmsg`；SDK 重试 5 次后停止，另记一条 warn 提示检查后重启 dsh | 日志；机器人不收不发 |
| 网络断开 | SDK 自动重连；每个 `reconnecting` 事件记一条 warn | 日志；断线期间 `send` 返回 `false` |
| 被另一个连接挤下线 | 不重连；记 warn，提示只保留一个进程后重启 | 日志 |
| 收到的消息缺少发送者或会话 id | 记 info；消息丢弃 | 日志 |
| 发送者不在白名单 | 记 warn，带发送者的 userid；消息丢弃 | 日志 |
| 发送：本地预算已满，等不到名额 | 放弃，记 warn（带最近的条数）；这条逻辑消息返回 `false` | 聊天里的 `[发送失败] 消息未送达。`（如果它发得出去）；日志 |
| 发送：平台拒绝 | 不重试，记 warn（带 `errcode`、`errmsg` 和本地计数）；返回 `false` | 同上 |
| 发送：回执超时、断线、未连接 | 不重试，记 warn（带 SDK 的错误信息）；返回 `false` | 同上 |
| 发送：超过 60 秒总预算 | 返回 `false` | 同上 |
| `stop` 时仍在发送 | 立即返回 `false`，不记错误 | 无 |
| 固定回执失败或超时 | 记 warn；固定不回滚 | 日志 |
| `input()` 抛错 | 记 warn（防御性处理） | 日志 |
| SDK 内部的告警（SDK 日志的 warn / error） | 转记为 warn | 日志 |

### 8.2 调研中“未确认”事项的取舍

| 事项 | 取舍 | 出错时怎样知道 |
|---|---|---|
| Secret 是否会过期、能否轮换 [S35][S41] | 当作长期有效的静态凭据，不做过期检测；运行中认证失败按 §3.1 处理 | 认证连续失败 5 次后的 warn |
| 超出 30 条/分钟、1000 条/小时时的错误码 [S35] | 不依赖任何错误码；用本地预算预防，被拒绝时不重试、只记日志 | warn 里的 `errcode` / `errmsg` 与本地计数 |
| 主动发送的每日总量上限 [S35] | 不本地记账（没有数字可记）；被拒绝时返回 `false` | 同上；出现文档里没有的 `errcode` 时，README 提醒用户反馈 |
| 频率限额是固定窗口还是滚动窗口 | 本地用滚动窗口并留余量（25 / 900） | 余量不够时同上 |
| 入站文本长度上限 | 不截断正文，原样交给核心 | 不会出错 |
| @ 与正文之间的分隔符；机器人名字能否含空格 | `\s` 覆盖全部 Unicode 空白；名字含空格时由用户配置 `botName` | 剔除不干净时，`@机器人名` 或名字的剩余部分会出现在送给模型的正文里，群里的 `/set-window-here` 也不会被识别 |
| 机器人名字的来源 | 回调里没有名字，也没有查询接口；由 `botName` 提供，缺省用启发式 | 同上一行 |
| 平台是否会把机器人自己的消息回推；帧里有没有发送者类型 | 防御性地忽略 `from.userid === aibotid` 和带 `compat_info` 的消息 | 不会出错 |
| Markdown 的语法集合、反斜杠转义、老客户端的降级 [S35][S42] | 不转义、不改写 | `markdown: false` 时原文完整发出，但 Markdown 符号可能在渲染时被吃掉（例如星号变成斜体、行首井号变成标题） |
| 24 小时回复窗是否也约束主动推送；久未互动的会话能否推送 | 只用主动推送；被拒绝（`846607`）时返回 `false` | warn 带错误码 |
| 回调模式的“最多三条消息交互中”是否适用于长连接（调研 §4.1） | 不做本地限制；只用主动推送 | 被拒绝时按 §4.3 返回 `false` 并记日志 |
| 被动回复的 `req_id` 有效期 [S40] | 不使用被动回复 | 不涉及 |
| 离线期间的消息平台是否补推 | 不假设；去重后按到达处理，不补拉 | 离线期间的消息可能丢失，日志里有断线记录 |
| 订阅请求的频率保护数值 [S35] | 重连退避上限 30 秒；认证失败 5 次即停 | 不依赖 |
| 外部群 / 客户群能否使用 [S41] | 不区分；不可用时表现为群里的消息没有回调 | 日志里没有该群的接收记录 |
| SDK 对 Node 版本的要求 [S46] | 以仓库自身的要求（Node ≥ 22）为准 | — |

## 9. 测试计划

测试写在 `backends/wecom/tests/*.test.ts`，用 `node:test` 与 `node:assert/strict`，不访问真实平台。
替身与注入点：

- **假客户端**（`tests/helpers.ts`）：实现 §2 的 `WecomClient`。`on` 记下处理函数，测试直接调用它们来模拟
  SDK 事件；`connect` / `disconnect` 只记录调用；`sendMessage` 把每次调用的 `(chatId, body)` 记进数组，
  并按测试的设置返回成功、以回执帧 `{ errcode, errmsg }` 拒绝（与真实 SDK 一致）、以 `Error` 拒绝，
  或永不结束。
- **假的 `loadSdk`**：传给 `createWecomClient`，返回一个假的 `WSClient` 类，用来检查传给 SDK 的选项。
- **虚拟时钟**（`createRuntime` 的 `clock`）：`now()` 返回虚拟时间；`sleep(ms)` 返回的 `promise` 在测试
  调用 `advance(ms)` 之后才结束，`cancel` 把它撤掉。用来触发预算等待和 60 秒的截止时间。
- `collectLogger()` 收集日志；`collectInput()` 记录 `input` 的调用；`singleFrame()` / `groupFrame()` 构造入站帧。

对应 README §6 的每一条（只列测什么；断言都是“`input` 是否被调用、调用了几次、文本是什么”和
“假客户端记录到的发送”）：

| README §6 的要求 | 测什么 |
|---|---|
| 入站过滤：私聊 | 单聊的 `text` 帧；私聊正文里的 `@RobotA` 原样保留 |
| 入站过滤：群里真正 @bot | 群聊帧，正文已剔除 `@机器人` |
| 入站过滤：bot 自己的消息 | `from.userid` 等于 `aibotid` 的帧；带 `compat_info` 的帧；`compat_info` 为 `null` 的帧照常处理 |
| 入站过滤：非白名单用户 | 发送者不在 `allowedUsers` 里 |
| 入站过滤：没有正文的消息；剔除 @bot 后为空 | `image` / `file` / `video` / `voice` 帧、空白正文、只含图片的 `mixed`、只发了 `@RobotA` 的群消息 |
| 入站过滤：`mixed` 的文字 | 多个文字子项与图片子项混排 |
| 一次气泡一次 `input`、保持到达顺序 | 连续三帧（含带引用的多行消息）；同一个 `msgid` 重发 |
| 引用拼装 | 单行、多行、含空行、CRLF 的引用；引用里的 `@RobotA`；图片引用；超长引用的截断 |
| 剔除 `@机器人` | §3.4 表格的每一行；`botName` 在正文里没有命中时退回启发式；`@botName` 后面紧跟字母或数字时不算命中 |
| 窗口固定：首条有效消息自动固定 | 自动固定后的输出目标；自动固定没有回执 |
| 窗口固定：其它聊天的消息不调用 `input` | 固定后另一个聊天的消息 |
| `/set-window-here` 在任何聊天都能重新固定并发回执 | 回执的文本与目标；`input` 不被调用；之后的 `send` 发往新窗口 |
| `/set-window-here` 带参数时不是命令 | `/set-window-here now`、多行、大写 |
| 非白名单用户发 `/set-window-here` | 没有回执，窗口不变 |
| 引用回复时的 `/set-window-here` | 引用着另一条消息、正文恰好是命令：算命令，发回执，不调用 `input` |
| 用户手打的 `> ` 行 | 正文以 `> ` 开头的普通消息原样进入 `input`，不被剥离 |
| 回执：发送失败只记日志，不影响固定 | `sendMessage` 失败后的日志与固定结果 |
| 回执：`stop` 时放弃在途的回执 | `sendMessage` 永不结束时调用 `stop()` |
| 发送：按调用顺序逐条发送 | 两次 `send` 的先后；单聊与群聊的 `chat_type`；`msgtype` 都是 `markdown` |
| 发送：超长消息分段后顺序不变、拼接无损 | 超过 20000 字节的多行中英混排文本；`send('')` 与纯空白 |
| 发送：没有输出点、未 start、已 stop | 三种情形的返回值 |
| 发送：平台失败或超时返回 `false` 且不抛异常 | 以回执帧拒绝、以 `Error` 拒绝、永不结束（虚拟时钟推进到截止时间） |
| 发送预算 | 连续 25 次之后的等待与放弃；失败的尝试也计数 |
| `stop` 之后不再调用 `input`；在途的 `send` 以 `false` 结束 | 在途发送时调用 `stop()`；`stop` 之后再推消息 |
| `send` 的调用栈内不调用 `input` | 记录“是否正在 `send` 中”的 `input` 替身 |

另外覆盖本设计新增的行为：

- `config.test`：默认值；自定义的环境变量名；缺凭据时报错且信息不含变量值；`allowedUsers` 为 `null` 或含
  非字符串时报错；`botName` 含换行或是空串时报错；`wsUrl` 不是 `wss://` 或带用户名密码时报错；未知键被忽略。
- `platform.test`：用假的 `loadSdk` 测 `createWecomClient` 传给 SDK 的选项里有 `botId`、`secret`、
  `maxReconnectAttempts: -1`；配置了 `wsUrl` 时有 `wsUrl`，没有配置时没有这个键。SDK logger 的
  `warn` / `error` 转给了 `logger.warn`，`info` / `debug` 被丢弃。`loadSdk` 抛错时得到“无法加载”的错误，
  信息不含凭据。`describeSendFailure` 对回执帧和 `Error` 两种理由的输出。
- `runtime.test`：§3.1 表格里的三种断线情形各自记录对应的日志，认证失败的日志含 `errcode`，认证重试的 `reconnecting` 不记“连接断开”；`error` 事件
  带 `code: 'WS_AUTH_FAILURE_EXHAUSTED'` 时日志提示重启；`disconnected` 事件不记日志；`connect()` 在
  `start()` 里被调用，且 `start()` 不等认证。
- `index.test`：只导出合同的三个函数；缺 `logger` / `input` 的报错信息；读取编译后的 `src/*.js`，断言
  没有对 `@wecom/aibot-node-sdk` 的静态 `import`。

真机验证（手动，不进自动化）：私聊、群聊 @、引用回复、`/set-window-here`、审批的回答。另外四项针对
未确认的事实，用来回头修正本文：在群里发一条 @机器人 出现在正文中间的消息（例如 `你好 @机器人 再见`），
确认剔除结果；用一个名字带空格的机器人发消息，确认 `botName` 的效果；连续发送超过 30 条，确认平台的
限额表现和返回的错误码；用非超级管理员创建的机器人（发送者 userid 是密文）验证单聊回复，因为本 backend
把这个密文直接当作 `chatid` 发送，调研没有说明平台是否接受。

## 10. 与 `backends/README.md` 或合同不一致的地方

没有违反合同的地方。下面三点是机制上的取舍，写明以便审阅：

1. **群聊的 @ 判定不依赖 mention 列表，剔除靠正文。** 合同 §5 写的是“平台 mention 元数据里确实包含
   bot”，而企业微信的回调没有 mention 元数据，@ 只体现在正文里 [S33]。本 backend 用平台的投递规则（群聊
   回调只在 @机器人 时产生 [S36]）代替 mention 元数据做判定，剔除则按 §3.4 处理正文。合同要求剔除 bot 的
   “所有出现”：配置了 `botName` 时可以做到，没有配置时只能剔除开头的一个。
2. **`send` 对空串和纯空白的文本返回 `true`。** 没有要发的物理消息，也就没有失败；平台的 Markdown 消息会
   拒绝空内容，返回 `true` 才能与空串一致。合同没有规定这种情况，核心也不会这样调用（空块不进发送链）。
3. **`allowedUsers` 按企业微信的 `from.userid` 匹配。** 合同 §5 规定非空时按该 backend 文档定义的用户标识
   匹配，本 backend 定义的标识是 `from.userid`，与合同一致；企业微信没有 username，回调里只有 `userid`
   （可能是密文，§7.4）。
