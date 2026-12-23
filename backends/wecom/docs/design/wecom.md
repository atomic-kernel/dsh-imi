# 企业微信 backend 设计（`backends/wecom`）

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 逐部件发送，图片 / 文件经 SDK `uploadMedia` 上传后以 `media_id` 发出。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法。**图片 / 文件 + 引用带图**的设计见 [§11](#11-媒体与引用设计2026-12-20-追加)（2026-12-20 追加并实现；与伪码的出入记在 §11.11）。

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
- 单聊的图片（`image` 消息、`mixed` 图项）与文件（独立 `file` 消息）：下载解密后交给核心（§11）；语音取 `voice.content` 转写文字；
- 群聊（`chattype: 'group'`）里真正 @机器人 的文字消息与图文混排消息（同样只取 `text` 与 `mixed`，含 `mixed` 里的图片）；
- 引用回复：被引用消息的文字与图片 / 文件作为独立 quote 气泡交给核心（§3.5、§11.5）；
- 固定窗口与 `/set-window-here`（按 README §4）；
- 发送文本（平台只有 Markdown 类型，§7.3），超长消息无损分段；发送图片 / 文件（`uploadMedia` 整读 ≤ 10 / 20 MiB，§11.6）；
- 按发送者 `from.userid` 的白名单。

不支持（入口处直接忽略，不报错）：

- 话题 / 线程：智能机器人没有这个概念，窗口就是“一个单聊”或“一个群”；
- 视频、语音本身的收发：视频整条忽略，语音只取转写文字；
- 模板卡片、流式回复、欢迎语（`enter_chat` 事件）、消息编辑与撤回、出站引用；
- 回调地址（Webhook）接入方式与扫码绑定（§6）；一个进程多个机器人。

## 2. 模块划分

源码全部是 TypeScript，由根 `tsconfig.build.json` 编译到 `dist/backends/wecom/`（README §2）。

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | 合同的三个导出；启动顺序：校验 context 与配置 → 创建并启动 runtime | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send` |
| `src/config.ts` | 读取并校验 backend 自己的配置键，从环境变量取凭据 | `parseBackendConfig(raw, env = process.env)`、类型 `WecomConfig` |
| `src/platform.ts` | 与 SDK 有关的全部知识：延迟导入并构造客户端、SDK 日志适配、发送失败原因的描述 | `createWecomClient`、`describeSendFailure`；类型 `WecomClient`（含 `uploadMedia`）、`WecomFrame`、`WecomLogger` |
| `src/inbound.ts` | 入站的纯函数：把一帧判定为“忽略 / 命令 / 输入”，剔除 `@机器人`，拆出引用文字与媒体，解析下载文件名 | `parseInbound`、`stripBotMention`、`mediaRefs`、`quoteOf`、`contentDispositionName`；类型 `Target`、`ChatType`、`Parsed`、`MediaRef`、`Quote` |
| `src/crypto.ts` | 入站媒体的 AES-256-CBC 解密（纯函数，`node:crypto`） | `parseAesKey`、`decryptCbc`、`decryptStreamCbc`、`encryptCbc`（仅测试） |
| `src/runtime.ts` | 有状态的部分：SDK 事件订阅、去重、固定窗口、到达序链上的下载 / `stage`、发送预算、`send(bubble)`、固定回执、`stop` | `createRuntime({ config, logger, input, stage, createClient, clock?, fetch?, … })` |

依赖方向：`index → config / platform / runtime`，`runtime → inbound / platform / crypto` 与 `../shared/src/segment.js`，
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
  uploadMedia(bytes: Buffer, options: { type: 'image' | 'file'; filename: string }): Promise<{ media_id?: unknown }>   // §11.6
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
  | { kind: 'input'; target: Target; senderId: string; text: string; media: MediaRef[]; quote: Quote | null }   // §11.2

// runtime.ts —— clock 是测试注入点；预算等待与截止计时都经过 clock
createRuntime({ config, logger, input, stage, createClient, clock?, fetch?, downloadTimeoutMs?, mediaBudgetMs?, uploadTimeoutMs? }): {
  start(): Promise<void>
  stop(): Promise<void>
  send(bubble: Bubble): Promise<boolean>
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
| 7 | `msgtype` 不是 `text` / `mixed` / `image` / `file` / `voice`，或者取出的文字 `trim()` 后为空且没有媒体、引用也没有内容 | 忽略（`unsupported`） |
| 8 | 群聊：剔除 `@机器人`（§3.4）后 `trim()` 为空且没有媒体、引用 | 忽略 |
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
| SDK 对 Node 版本的要求 [S46] | 以仓库自身的要求（`engines.node`，现为 `^24.22.3 || >=26.13.1`）为准 | — |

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
| 入站过滤：没有正文的消息；剔除 @bot 后为空 | `video` 帧、没有媒体和引用的空白正文、只发了 `@RobotA` 且没有引用的群消息 |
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

## 11. 媒体与引用设计（2026-12-20 追加）

> 状态：**已实现**（2026-12-20）。lead 已定的条目在 §11.1；拍板点（§11.10）全部按推荐落地，与伪码的出入记在 §11.11。
> 事实依据是 [研究 §9](../research/wecom.md#9-媒体与引用开放平台事实与参考2026-12-20-补查)
> （下文 `[S49]`–`[S57]` 沿用该文编号，`[S35]` / `[S36]` 是官方「长连接」/「接收消息」两页）。合同条款：
> [backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；总设计 [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。
> 组织方式与 [wechat §13](../../wechat/docs/design/wechat.md#13-媒体与引用设计2026-12-20-追加)、
> [qq §12](../../qq/docs/design/qq.md#12-媒体与引用设计2026-12-20-追加)、[feishu §13](../../feishu/docs/design/feishu.md#13-媒体与引用设计2026-12-20-追加)、
> [telegram §11](../../telegram/docs/design/telegram.md#11-媒体与引用设计2026-12-20-追加) 对齐，便于对照；本节只写 wecom 特有的部分，
> §0～§10 描述的文字收发行为不变（§3.3 第 7–10 步、§4.1 的 `send` 签名按下文扩展）。

### 11.1 已定（lead 拍板）

1. **一条消息一次 `input`，不合并**。按研究 §9.1 的消息形状映射：
   - `image` 消息、`mixed` 的 image 子项 → `{ type:'image', data }`（整读——图片本就整读，media.md §4.1；不填 `mediaType`，核心按魔数嗅探）；
   - 独立 `file` 消息 → 流式解密 → `context.stage(name, stream)` → `{ type:'file', path, name }`。`mixed` **没有** file 子项（研究 §9.1），
     所以文件只有这一种来源；
   - `voice`：`voice.content` 转写是否取为正文见拍板点 3（本文按「取」写）；`video`：没有可取正文，整条忽略。
   下载后的解密是 AES-256-CBC（IV = aeskey 前 16 字节，PKCS#7 填充到 32 字节倍数）。SDK 的 `decryptFile` 只支持整块，算法可流式——
   路径选择见拍板点 1，下文按推荐的「自写 `fetch` + 流式解密」写。
2. **引用**：沿用 `body.quote`；被引用消息的图片 / 文件同样下载进 quote 气泡（有 `url` + `aeskey` 才下载，否则占位），引用文字照 §3.5 取。
3. **出站**：image / file 走 `aibot_send_msg` 的 `msgtype: image` / `file`，字段是 `{ media_id }`（研究 §9.3；**不是** base64）——
   先经 SDK `uploadMedia`（三步分片，整块 Buffer 入参）换 `media_id`，再 `sendMessage`。**整读例外**（backends/README §5.2）：上限 = 平台上限
   （图片 10 MB、文件 20 MB），超过即占位、不读文件。文字照常；无 caption 合并；失败原位占位继续、返回 `true`；
   媒体消息占会话名额（§4.2）与主动消息时效（§7.2）。
4. **过滤**（白名单 / 群 @ 判定 / 窗口 / `/set-window-here`）全部在同步段完成，通过后才下载。
5. **不做**：语音 / 视频的收发、卡片媒体、重试、断点、清理。

### 11.2 模块与类型

| 文件 | 改动 |
|---|---|
| `src/crypto.ts`（新） | 纯函数（`node:crypto`）：`parseAesKey`、`decryptCbc`、`decryptStreamCbc`、`encryptCbc`（仅测试造密文） |
| `src/inbound.ts` | `extractText` 多认 `voice`（拍板点 3）；新增 `mediaRefs(source)`、`quoteOf(quote)`、`contentDispositionName(header)`；`Parsed` 的 `input` 分支改为 `text` + `media` + `quote: Quote \| null`；`MAX_QUOTE_UNITS` 不变 |
| `src/platform.ts` | `WecomClient` 多 `uploadMedia(bytes, options)`；`describeSendFailure` 不变（`uploadMedia` 被拒时 reject 的也是回执帧） |
| `src/runtime.ts` | `Runtime.send(text)` → `send(bubble)`；`RuntimeOptions` 多 `stage`、`fetch?`、`downloadTimeoutMs?`、`mediaBudgetMs?`、`uploadTimeoutMs?`；`handleFrame` 保持同步，下载放进到达序链（§11.4）；`post` 泛化为任意 body；新增 `processInput` / `materialize` / `load` / `toBubble` / `sendMedia` / `deliverText`；`stop()` 中止在途下载；新增常量（下表） |
| `src/index.ts` | `createRuntime({ …, stage })`（`stage` 已在 start 校验）；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`，删掉 `bubbleToText` 的 import |
| `backends/shared/src/bubble.ts` | 不变（`mediaPlaceholder(part)` 已导出，`bubble.ts:15-17`） |
| `src/config.ts` | 不变 |

```ts
// inbound.ts
export interface MediaRef {
  kind: 'image' | 'file'
  /** 下载地址；不是 https 时为 null（按下载失败占位）。 */
  url: string | null
  /** 回调里的 aeskey 原文（Base64）；缺失或不是字符串时为 null。解码在 crypto.ts。 */
  aesKey: string | null
}
/** 被引用消息：text 已按 §3.5 归一 / 截断；media 是它的图片 / 文件。 */
export interface Quote { text: string; media: MediaRef[] }
export type Parsed =
  | { kind: 'ignore'; reason: IgnoreReason; senderId?: string }
  | { kind: 'command'; target: Target }
  | { kind: 'input'; target: Target; senderId: string; text: string; media: MediaRef[]; quote: Quote | null }

// crypto.ts
export function parseAesKey(base64: string | null): Uint8Array | null    // Base64 → 32 字节；否则 null
export function decryptCbc(ciphertext: Uint8Array, key: Uint8Array): Uint8Array
export async function* decryptStreamCbc(body: AsyncIterable<Uint8Array>, key: Uint8Array): AsyncGenerator<Uint8Array>
export function encryptCbc(plain: Uint8Array, key: Uint8Array): Buffer   // 仅测试

// platform.ts —— WecomClient 多一个方法；真实的 WSClient 在结构上满足它，测试提供替身
uploadMedia(bytes: Buffer, options: { type: 'image' | 'file'; filename: string }): Promise<{ media_id?: unknown }>

// runtime.ts —— createRuntime 的新注入（import type { StageFn } from '../../../src/backends.js'）
stage: StageFn                                                       // 合同 §16
fetch?: (url: string, init?: RequestInit) => Promise<Response>       // 缺省 globalThis.fetch；只用于入站下载
downloadTimeoutMs?: number; mediaBudgetMs?: number; uploadTimeoutMs?: number   // 测试缝，缺省即下表常量（不进配置）
```

新增常量（`runtime.ts`，与 §5 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 单个入站媒体「响应头 + 正文流」的总上界（与 telegram / feishu / qq / wechat 一致）；每次 `load` 各自计时，不是整条消息 |
| `MEDIA_BUDGET_MS` | 120 000 | 每个出站媒体部件给本次 `send` 追加的截止时间：`stat` + 整读 + `uploadMedia`（init + N 片 + finish，每片 SDK 内最多 3 次尝试）+ `sendMessage`。dsh-im 给两步合计 120 s [S56]；拍板点 4 |
| `UPLOAD_TIMEOUT_MS` | 120 000 | 单次 `uploadMedia` 的外部封顶（§11.11 第 2 条）：`race(min(deadline − now, UPLOAD_TIMEOUT_MS), stop)`，到点 → 占位 |
| `IMAGE_MAX_BYTES` | 10 MiB | **整读上限**（backends/README §5.2 整读例外）= 平台图片上限 [S35]；`stat.size` 超过即占位，不读文件 |
| `FILE_MAX_BYTES` | 20 MiB | 同上，平台普通文件上限 [S35] |
| `MIN_UPLOAD_BYTES` | 5 | 平台 `total_size` 最少 5 字节 [S35]；更小的文件占位，不上传 |

平台写的是 10 MB / 20 MB，是 10⁶ 还是 1024² 未说明；取 1024²（更宽），若平台按十进制卡，多出的 4.8% 由平台拒绝 → 占位兜底。

### 11.3 入站：消息形状 → 气泡

`parseInbound` 第 1–6 步不变（§3.3：`compat_info` / `chattype` / 机器人自己 / 缺字段 / 白名单）；第 7–10 步改为：

| 步骤 | 条件 | 结果 |
|---|---|---|
| 7 | `msgtype` ∉ {`text`, `mixed`, `image`, `file`, `voice`}（含 `video`、`stream`）；或取出的文字 `trim()` 后为空（含 null）**且** `mediaRefs(body)` 为空 **且** `quoteOf(body.quote)` 为 null | 忽略（`unsupported`） |
| 8 | 群聊：剔除 `@机器人`（§3.4）后 `trim()` 为空 **且没有媒体、没有引用** | 忽略 |
| 9 | 正文 `trim()` 后恰好是 `/set-window-here` | 命令（媒体不下载，与 wechat §13.3 一致） |
| 10 | 其它 | 输入：`{ text, media: mediaRefs(body), quote: quoteOf(body.quote) }`；正文空 + 引用有内容 → `input([], quote)` |

- `extractText(source)`：`text.content`；`mixed` 的 text 子项按序用 `\n` 拼接；**`voice.content`**（拍板点 3）。没有对应字段时返回 null，与今天相同。
- `mediaRefs(source)` 对消息体和 `body.quote` 都适用（两者结构相同，研究 §9.1）：

| source | → `MediaRef[]` |
|---|---|
| `msgtype: 'image'` | `[{ kind:'image', url: httpsOf(image.url), aesKey: stringOr(image.aeskey) }]` |
| `msgtype: 'mixed'` | `msg_item[]` 里 `msgtype: 'image'` 的子项各一个 `{ kind:'image', … }`，顺序 = `msg_item`；text 子项跳过（已进 text） |
| `msgtype: 'file'` | `[{ kind:'file', … }]` |
| 其它 | `[]` |

  `httpsOf(url)`：不是字符串、`new URL()` 抛错或 `protocol !== 'https:'` → `null`（dsh-im 同样只认 https，研究 §9.1）。缺 `url` / `aeskey` 时**仍产出**
  一个 `MediaRef`（相应字段为 `null`），留给下载阶段占位——用户看得到「这里有个附件但没拿到」。
- `quoteOf(quote)`：`quote` 不是对象 → `null`；否则 `{ text: quotedText(quote), media: mediaRefs(quote) }`；两者皆空 → `null`（合同 §6：引用内容缺失时省略）。
- **文字在前、媒体在后**：`mixed` 的 `msg_item` 虽然有序，但一条消息里文字与图片交错出现没有来源证实（官方示例只有「一段文字 + 一张图」[S36]），
  而且 `bubble[0]` 是 text 才能让 `/status` + 图得到 `[错误] 命令不接受附件。`、让 `/pending add 看看这个` + 图走投递路径（media.md §4.5）——
  与 wechat §13.3 / telegram §11.3 / qq 同一取舍。

| 消息形状 | `text` | `media` | `input` 的气泡 | 备注 |
|---|---|---|---|---|
| 纯文本 | `text` | `[]` | `[text]` | 与今天相同 |
| 单聊纯图片 | `''` | `[image]` | `[image]`（`data` 是解密后字节，无 `mediaType`；`name` 仅当下载响应带 `Content-Disposition`） | 有效输入，固定窗口 |
| `mixed`：字 + 图 | 字 | `[image]` | `[text, image]` | 群里 @机器人 的 mixed 同样处理（已剔除 `@机器人`） |
| `mixed`：只有图 | `''` | `[image, …]` | `[image, …]` | 按 `msg_item` 顺序 |
| 单聊纯文件 | `''` | `[file]` | `[file]`（`path` 来自 `stage`，`name` 见 §11.4） | 平台 ≤ 100 MB |
| 语音（拍板点 3 取转写） | 转写 | `[]` | `[text(转写)]` | 今天是整条忽略 |
| 视频 | — | — | 忽略 | 第 7 步：`video` 不在集合里 |
| 图片下载失败 / `url: null` / `aesKey: null` | 字 | `[image]` | `[text('字\n[图片: 平台不支持下载]')]` | 占位与相邻文字合并（`toBubble`）；原因只进日志 |
| 纯图下载失败 | `''` | `[image]` | `[text('[图片: 平台不支持下载]')]` | 仍调用 `input`、仍固定窗口（用户确实发了东西） |
| 文件下载失败 | `''` | `[file]` | `[text('[文件: 平台不支持下载]')]` | 回调里没有文件名，占位不带名字 |
| 正文恰为 `/set-window-here`（可带图） | 命令 | — | 不调 `input`，媒体不下载 | §3.7 同步段截获 |
| 引用一张图 +「这是什么」 | 字 | `[]` | `input([text], [image])` | §11.5：quote 气泡就是被引用的图 |
| 引用一段字 + 一张图 +「对比下」 | 字 | `[]` | `input([text], [text(引用字), image])` | §11.5 |

### 11.4 入站：到达序链与下载 / 解密 / stage

**到达序 Promise 链。** 今天 `handleFrame` 从入口到 `input()` 全程同步（`runtime.ts:199-225`）。下载是异步的，合同 §2 要求「异步处理仍按到达序
调用 `input`」，所以把「下载 → stage → input」放进一条链。`handleFrame` 本身**仍同步**（SDK 在 WebSocket 的 `message` 回调里同步调它，§3.1）：
去重、过滤、窗口固定、命令截获都留在这个同步段里，只有已接受的消息才进链。

```ts
let inboundTail: Promise<void> = Promise.resolve()      // createRuntime 体内建一次
const inboundAbort = new AbortController()               // stop() 时 abort

function handleFrame(frame: WecomFrame): void {         // 同步，签名不变
  if (stopped) return
  // 去重 → parseInbound → ignore / command（固定 + 回执）/ 窗口过滤 / bootstrap —— 与 §3.3 完全相同
  info(`已接收 ${parsed.target.chatType} 消息，发送者 ${parsed.senderId}`)
  inboundTail = inboundTail
    .then(() => processInput(parsed))                    // 全部过滤已通过，这里才下载（合同 §16）
    .catch((error) => log.warn(`处理入站消息失败：${reasonOf(error)}`))
}

async function processInput(parsed: InputParsed): Promise<void> {   // InputParsed = Extract<Parsed, { kind: 'input' }>
  const media = await materialize(parsed.media)
  const quoteMedia = parsed.quote === null ? [] : await materialize(parsed.quote.media)
  if (stopped) return                                    // stop 之后不再 input
  callInput(toBubble(parsed.text, media), parsed.quote === null ? [] : toBubble(parsed.quote.text, quoteMedia))
}
```

链保证一条处理完（含下载、解密、`stage`、`input`）才处理下一条；代价是 media.md §2.1 已接受的：一个大文件的下载会推迟同一 backend 之后的输入。
`/set-window-here` 的截获与回执在同步段，不经链；正在下载的那条消息在到达时就已被接受（窗口判定用的是当时的 `pin`），照常进 `input`。

**段 → 气泡**：

```ts
/** 文字（非空时）在前、媒体按序在后；占位文字与前面的文字合并（合同 §16：不出现连续 text）。 */
function toBubble(text: string, media: readonly BubblePart[]): Bubble {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const part of media) {
    const last = parts.at(-1)
    if (part.type === 'text' && last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${part.text}` }
    else parts.push(part)
  }
  return parts
}

/** 逐个下载；任一失败只让该部件变成一行占位文字，同消息其它部件与文字照常。 */
async function materialize(refs: readonly MediaRef[]): Promise<BubblePart[]> {
  const parts: BubblePart[] = []
  for (const ref of refs) {
    if (stopped || inboundAbort.signal.aborted) break
    try { parts.push(await load(ref)) }
    catch (error) {
      if (stopped || inboundAbort.signal.aborted) break                 // stop 打断的下载不记 warn
      log.warn(`下载入站${ref.kind === 'image' ? '图片' : '文件'}失败：${reasonOf(error)}`)   // 原因只进日志
      parts.push({ type: 'text', text: ref.kind === 'image' ? '[图片: 平台不支持下载]' : '[文件: 平台不支持下载]' })
    }
  }
  return parts
}

/** 下载 → 解密 → 部件。不带任何鉴权头（研究 §9.1：URL 本身是预签名的，5 分钟有效）。 */
async function load(ref: MediaRef): Promise<BubblePart> {
  if (ref.url === null) throw new Error(`${ref.kind} has no https download URL`)
  const aesKey = parseAesKey(ref.aesKey)
  if (aesKey === null) throw new Error(`${ref.kind} has no usable aeskey`)
  const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])   // 每个媒体各自计时，覆盖整个正文
  const response = await fetch(ref.url, { method: 'GET', signal, redirect: 'follow' })
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`download failed with HTTP ${response.status}`) }
  if (response.body === null) throw new Error('download returned no body')
  const name = contentDispositionName(response.headers.get('content-disposition'))   // 唯一的文件名来源（研究 §9.1）
  if (ref.kind === 'image') {
    // 图片整读：解密后的字节进内存可接受（media.md §4.1）；不设本地上限，受 DSH 单图 50 MiB 约束
    const data = decryptCbc(new Uint8Array(await response.arrayBuffer()), aesKey)
    return { type: 'image', data, ...(name === undefined ? {} : { name }) }
  }
  const path = await stage(name ?? 'file', decryptStreamCbc(response.body, aesKey))  // 解密流原样交核心落盘，不聚合
  return { type: 'file', path, name: name ?? 'file' }
  // catch：未 stop 而 signal 已中止 → 把原因改写成 `download exceeded ${downloadTimeoutMs} ms`，日志里能区分超时与平台错误
}
```

**解密**（`src/crypto.ts`，纯函数，`node:crypto`；与 wechat `crypto.ts` 同骨架，差别是 CBC 带 IV、填充块长 32）：

```ts
function cbcDecipher(key: Uint8Array) {                   // AES-256-CBC，IV = key 前 16 字节（研究 §9.1）
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  decipher.setAutoPadding(false)                           // PKCS#7 填充到 32 字节倍数，Node 的自动去填充只认 16
  return decipher
}
function unpad32(buf: Uint8Array): Uint8Array {            // 末字节 padLen ∈ [1,32] 且填充字节一致，否则抛
  const padLen = buf[buf.length - 1]
  if (!(padLen >= 1 && padLen <= 32) || padLen > buf.length) throw new Error(`Invalid PKCS#7 padding value: ${padLen}`)   // 空密文时 padLen 为 undefined，同样抛
  for (let i = buf.length - padLen; i < buf.length; i += 1) if (buf[i] !== padLen) throw new Error('Invalid PKCS#7 padding: padding bytes mismatch')
  return buf.subarray(0, buf.length - padLen)
}
export function parseAesKey(base64: string | null): Uint8Array | null {
  if (typeof base64 !== 'string' || base64 === '') return null
  const key = Buffer.from(base64, 'base64')
  return key.length === 32 ? key : null                     // 非 32 字节 createDecipheriv 会抛，提前按「没有可用密钥」占位
}
export function decryptCbc(ciphertext: Uint8Array, key: Uint8Array): Uint8Array {
  const decipher = cbcDecipher(key)
  return unpad32(Buffer.concat([decipher.update(ciphertext), decipher.final()]))   // 密文长非 16 倍数 → final 抛
}
export async function* decryptStreamCbc(body: AsyncIterable<Uint8Array>, key: Uint8Array): AsyncGenerator<Uint8Array> {
  const decipher = cbcDecipher(key)
  let held: Buffer = Buffer.alloc(0)
  for await (const chunk of body) {
    const out = Buffer.concat([held, decipher.update(chunk)])
    const cut = Math.max(0, out.length - 32)               // 扣留末尾 32 字节：最后一块的填充最多 32 字节
    held = out.subarray(cut)
    if (cut > 0) yield out.subarray(0, cut)
  }
  yield unpad32(Buffer.concat([held, decipher.final()]))  // 空 body / 坏填充 → 抛 → stage 以流错误 reject
}
export function encryptCbc(plain: Uint8Array, key: Uint8Array): Buffer   // 测试造密文：aes-256-cbc + 手工 32 字节 PKCS#7
```

- 流式解密下明文 chunk 的边界与密文不同（`update` 扣留不足 16 字节的尾巴，再扣留末尾 32 字节），但总量相等；流中途出错 / 中止时 `for await` 抛出，
  `stage` 以流错误 reject（合同 §16：核心不留半写文件）→ `load` 抛 → 占位。空密文时 `final()` 不抛、`unpad32` 抛（已用 Node 验证：非 16 倍数密文
  `final()` 抛 `ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH`，31 字节密钥抛 `ERR_CRYPTO_INVALID_KEYLEN`）。
- **超时覆盖整个正文**：`AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)` 与 `inboundAbort.signal` 合成后交给 `fetch`；超时或 `stop()` 让 `arrayBuffer()`
  抛错、或让 `response.body` 流报错 → 解密生成器抛 → `stage` reject → 占位。每次 `load` 各自建计时器，上限是「每个媒体 60 s」。100 MB 文件在慢链路上
  可能超时 → 占位，README 写明（拍板点 4）。
- `stage` reject（磁盘满、核心已关闭）与平台下载失败同一条路径：`load` 抛 → 占位。
- **`stop()`**：`stopped = true` → `inboundAbort.abort()` → 在途下载随之中止。`stop` 不等链，靠 `processInput` 里的 `stopped` 守卫保证 stop 后不再
  `input`；已 `stage` 的文件由核心在 shutdown 时随进程目录删除。`stop` 的其余行为（§4.4）不变。
- `redirect: 'follow'`（SDK 的 axios 与 dsh-im 都是 follow，研究 §9.1 / §9.2），只认初始 `https:`。不做 host 白名单（官方没给固定 host）、不做 Range 分片、不重试。
- 文件名：`Content-Disposition`（`filename*=UTF-8''` 优先，其次 `filename=`，百分号解码；`inbound.ts` 的纯函数），没有就 `'file'`。官方没有说明该头
  （研究 §9.1），真机验证项之一。

### 11.5 入站：引用带图

- quote 气泡 = `[text(引用文字)?, ...被引用的图片 / 文件]`。引用文字照 §3.5（`quotedText`：换行归一、去尾空行、2000 截断、不加 `> `）；被引用的媒体
  走 §11.4 同一个 `materialize`：`quote.image`、`quote.mixed` 的图项、`quote.file`，有 `url` + `aeskey` 才下载（研究 §9.1 / §9.5）。
- 两个气泡分别 `toBubble`：`input(toBubble(正文, 正文媒体), toBubble(引用字, 引用媒体))`；引用为空时第二参传 `[]`（合同 §6）。
- 下载顺序：正文媒体 → 引用媒体，串行，各自 60 s。URL 只有 5 分钟（研究 §9.1），但链在回调被接受时就开始处理，没有 dsh-im 的排队问题（研究 §9.5），不额外预取。
- `quote` 的 `msgtype: 'voice'`：转写进引用文字（与拍板点 3 一致）；`video`：没有可取内容。
- 被引用消息已撤回 / 只剩系统提示时的 quote 形态未查到（研究 §9.1）：按「没有文字也没有媒体」处理 → quote 为 `[]`，不记日志。
- 被引用的媒体下载失败 → quote 气泡里留占位（`[图片: 平台不支持下载]`），模型至少知道用户回复了一张图。
- 出站引用不做：`aibot_send_msg` 没有引用参数（研究 §9.5）。

### 11.6 出站：`send(bubble)` 逐部件

签名改为 `send(bubble: Bubble): Promise<boolean>`；`!Array.isArray(bubble)` → `false`，`bubble.length === 0` → `true`（对应今天的空字符串）。
输出点快照与 §4.1 相同（`target = pin`，开始时读取一次）。截止时间在 §4.4 的 60 s 之上按媒体数追加：

```ts
async function send(bubble: Bubble): Promise<boolean> {
  if (stopped || pin === null || !Array.isArray(bubble)) return false
  if (bubble.length === 0) return true
  const target = pin                                                               // 输出点，开始时读取
  const mediaCount = bubble.filter((part) => part.type !== 'text').length
  const deadline = clock.now() + SEND_DEADLINE_MS + MEDIA_BUDGET_MS * mediaCount   // 拍板点 4
  return bounded(deliver(bubble, target, deadline), deadline)                     // bounded 不变（§4.4）
}

/** 逐部件：文字分段；媒体上传后各成一条；失败原位占位。 */
async function deliver(bubble: Bubble, target: Target, deadline: number): Promise<boolean> {
  for (const part of bubble) {
    if (stopped || clock.now() >= deadline) return false
    if (part.type === 'text') { if (!(await deliverText(part.text, target, deadline))) return false; continue }
    const outcome = await sendMedia(part, target, deadline)                        // 'sent' | 'placeholder' | 'gave-up'
    if (outcome === 'gave-up') return false
    if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(part), target, deadline))) return false
  }
  return true
}

/** §4.2 的 deliver 改名：segmentText + waitForSlot + post，逻辑一字不改；sendReceipt 也用它。 */
async function deliverText(text: string, target: Target, deadline: number): Promise<boolean>

/** §4.3 的 post 泛化：body 由调用方给（文字：markdown；媒体：media_id）。 */
async function post(target: Target, body: Record<string, unknown>): Promise<boolean>
```

- **不合并**：`msgtype: image` / `file` 没有 caption 字段（研究 §9.3）。`[text, image, text, file]` → `markdown`、`image`、`markdown`、`file`
  四条物理消息，顺序不变（合同 §1）；气泡以媒体结尾时 footer 是最后一个 text 部件，照常单独发。
- **名额与时效**：每条物理消息（文字段、媒体、占位）派发前过 `waitForSlot`（§4.2），失败也计数。**上传（init / chunk / finish）不是会话消息，
  不占会话名额**——平台对它单独计 30 次/分钟、1000 次/小时（研究 §9.4），本 backend 不本地记账，超出时平台拒绝 → 占位。24 小时回复窗与
  「用户先在该会话发过消息」对媒体消息同样成立（它也是 `aibot_send_msg`，§4.1、§7.2）。
- **`sendMedia`**：

```ts
type MediaPart = Extract<BubblePart, { path: string }>                   // 出站的 image / file 部件只有 path 变体

async function sendMedia(part: MediaPart, target: Target, deadline: number): Promise<'sent' | 'placeholder' | 'gave-up'> {
  try {
    if (stopped || clock.now() >= deadline) return 'gave-up'
    const { size } = await stat(part.path)                                 // node:fs/promises；ENOENT 等直接抛 → 占位，不发请求
    const limit = part.type === 'image' ? IMAGE_MAX_BYTES : FILE_MAX_BYTES
    if (size < MIN_UPLOAD_BYTES) throw new Error(`file is ${size} bytes, the platform needs at least ${MIN_UPLOAD_BYTES}`)
    if (size > limit) throw new Error(`file is ${size} bytes, the whole-file limit is ${limit}`)
    const bytes = await readFile(part.path)                                // 整读例外（backends/README §5.2），上限 = 平台上限；无编码 → Buffer
    if (stopped || clock.now() >= deadline) return 'gave-up'
    const filename = part.name ?? basename(part.path)                      // 平台限 256 字节，超长由平台拒绝 → 占位
    const uploaded = await client.uploadMedia(bytes, { type: part.type, filename })   // 必须传 Buffer（研究 §9.4）
    const mediaId = uploaded?.media_id
    if (typeof mediaId !== 'string' || mediaId === '') throw new Error('upload returned no media_id')
    if (stopped || clock.now() >= deadline) return 'gave-up'
    if (!(await waitForSlot(target.chatId, deadline))) return 'gave-up'    // 媒体消息占会话名额（§4.2）
    const body = { chat_type: target.chatType === 'group' ? 2 : 1, msgtype: part.type, [part.type]: { media_id: mediaId } }
    if (!(await post(target, body))) return stopped ? 'gave-up' : 'placeholder'   // 平台拒绝媒体消息（格式不支持等）→ 占位
    return 'sent'
  } catch (error) {
    if (stopped || clock.now() >= deadline) return 'gave-up'               // 只有 stop / 截止 → 整体 false
    log.warn(`发送 ${part.type} ${part.path} 失败：${describeSendFailure(error)}；改发占位`)   // 平台拒绝时 error 是回执帧
    return 'placeholder'
  }
}
```

- **三步上传全在 SDK 里**（`uploadMedia`，研究 §9.4）：init 带 `type` / `filename` / `total_size` / `total_chunks` / 整块 `md5` → 512 KiB 分片 base64 →
  finish → `media_id`（3 天有效；不缓存复用）。SDK 内部每片失败重试 2 次（500 / 1000 ms 退避）——那是 SDK 的行为，本 backend 不另加任何重试
  （AGENTS.md）；SDK 对每个命令等回执 5 s（§3.1）。
- **不可中止**：`uploadMedia` 没有 signal。截止或 `stop` 时 `bounded` 立即返回 `false`，SDK 的上传在后台继续到成功或失败，结果丢弃
  （平台侧多计一次上传频率，无害）。
- **整读上限（backends/README §5.2 整读例外，本 backend README 已注明）**：`IMAGE_MAX_BYTES = 10 MiB`、`FILE_MAX_BYTES = 20 MiB` = 平台上限（研究 §9.4）；`stat.size` 超限或
  < 5 字节 → 占位，不发请求、不读文件。内存：整读一份（≤ 20 MiB）+ SDK 每片 base64 一份（≈ 683 KiB）。
- **类型不升级、不降级**：`image.path` 一律 `type: 'image'`——平台只收 png / jpg / jpeg / gif（研究 §9.4），webp / svg / bmp 由平台拒绝 → 占位，
  **不**改按 `file` 重发；`file.path` 一律 `type: 'file'`（不把图片扩展名的文件升级成图片，media.md §5.2）。
- **文件名**：`part.name ?? basename(path)`；不消毒、不截断。图片的 `filename` 只用于上传（`image` 消息没有名字字段）。
- **`chat_type`**：媒体消息与文字一样显式带（SDK 的 `sendMediaMessage` 不带，研究 §9.3；本 backend 直接用 `sendMessage` + 自己拼的 body）。
- `send` 的调用栈内不调用 `input`：入站只从 `handleFrame` → 链进入。固定回执不变（仍是文字，经 `deliverText`）。

**与合同 / README 不一致的地方**：① **整读例外**（backends/README §5.2）：出站媒体整读 ≤ 20 MiB——SDK `uploadMedia` 只接受整块 Buffer、MD5 需整块，
且平台上限只有 10 / 20 MB；② 入站图片不设本地上限（与 feishu / wechat 一致），交给 DSH 单图 50 MiB 兜底；③ 入站文件流式解密、不设本地大小上限
（平台 100 MB 与 60 s 超时兜底）。

### 11.7 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | `image` / `file` / quote 媒体没有 `url`，或 `url` 不是 `https:` | 不下载，占位 | `[图片: 平台不支持下载]` / `[文件: 平台不支持下载]` |
| 入站 | `aeskey` 缺失，或 Base64 解码后不是 32 字节 | 不下载，占位 | 同上 |
| 入站 | 下载非 2xx、网络错误、超过 60 s（响应头或正文）、空 body | 占位 + warn（含 HTTP 状态 / 原因） | 同上 |
| 入站 | 解密失败（密文长非 16 倍数、填充错） | 占位 + warn | 同上 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | 视频 | 第 7 步忽略，不下载，不记日志 | 无 |
| 入站 | 图片不是 PNG / JPEG / GIF / WEBP（核心嗅探不出） | 作 image 交给核心；核心占位 | `[图片 #k: 未入库]` + `[附件] N 个附件未入库…` |
| 入站 | 被引用消息已撤回 / 只剩系统提示（形态未查到） | 没有文字也没有媒体 → quote 为 `[]`；不记日志 | 与没有引用相同 |
| 入站 | 被引用的图片 / 文件下载失败 | quote 气泡里留占位 | 模型看到 `[图片: 平台不支持下载]` |
| 入站 | `stop` 时在途下载 | abort，不再 `input`，不记 warn；已 `stage` 的文件由核心 shutdown 时随进程目录删除 | 无 |
| 出站 | `stat` 读不到、< 5 字节、> 10 / 20 MiB | 占位，不发请求、不读文件 | `[图片 未发送]` / `[文件 <name> 未发送]`；warn |
| 出站 | `uploadMedia` 的 init / chunk / finish 被平台拒绝（回执帧 `{ errcode }`：上传频率超限、格式不支持、`filename` 超长等） | warn（`平台拒绝（errcode …）`）；占位继续，`send` 返回 `true` | 同上 |
| 出站 | `uploadMedia` 超时 / 断线（`Error`，含 SDK 放弃重试的分片）、缺 `upload_id` / `media_id` | 同上 | 同上 |
| 出站 | 上传成功但媒体 `sendMessage` 被拒（errcode 非 0，如 `846607`） | `post` 记 warn；占位继续、`true` | 同上 |
| 出站 | 占位文字自身发送失败、任何文字段失败 | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | 预算已满、等不到名额（媒体消息也要名额） | `send` 返回 `false`，记 warn（§4.2） | 同上 |
| 出站 | 截止 / `stop` 时在途（含上传中） | `send` 立即 `false`，**不再发占位**；SDK 上传继续到结束、结果丢弃 | 无 |

### 11.8 测试清单

**`tests/helpers.ts` 的扩展**（fake 不碰网络；出站用例只读本文件，`stat` 预检用例写 `os.tmpdir()` 临时文件）：

- `createFakeClient` 多 `uploadMedia(bytes, options)`：记录 `{ type, filename, bytes: Buffer }` 进 `uploads`，按
  `uploadRespond?: (call, index) => unknown` 返回——默认 `{ media_id: 'media-fake' }`，可脚本化为以回执帧 `{ errcode, errmsg }` 拒绝、以 `Error`
  拒绝、永不结束。不需要 `sendMediaMessage`（runtime 直接用 `sendMessage`）。
- `startRuntime` 多 `stage?`、`fetch?`、`downloadTimeoutMs?`、`mediaBudgetMs?`、`uploadTimeoutMs?` 注入：默认 fake `stage` 收集 `{ name, chunks: Uint8Array[] }` 进
  `stageCalls`，返回 `/fake/inbound/<n>-<name>`；默认 fake `fetch` 按 `downloads: Record<url, Uint8Array | Response | Error>` 返回 `Response`
  （把字节切成两个 chunk，证明流式透传），记录每次请求的 `url` 与 `init` 进 `fetchCalls`。
- `Started` 新增 `bubbles: Bubble[]` / `quoteBubbles: Array<Bubble | undefined>`（原始气泡；现有 `core` / `quotes` 的文本形式由它们经 `bubbleToText`
  派生）、`stageCalls`、`fetchCalls`、`uploads`。等 `input` 用 `until(() => bubbles.length === N)` 轮询（不用固定轮数，`stat` / `readFile` 是真实 I/O）。
- 帧构造器新增 `imageFrame({ url, aeskey })`、`fileFrame({ url, aeskey })`、`mixedFrame({ items })`、`imageItem(url, aeskey)`；测试密文用
  `encryptCbc`（从 `src/crypto.ts` 导出）现算，aeskey 用测试内固定的 32 字节 Base64。
- **现有用例要改**：`pushMessage` 之后 `input` 不再同步发生——加 `await until(() => bubbles.length === N)`；`runtime.send('x')` → `runtime.send(textBubble('x'))`，
  `send('')` → `send([])`；`runtime.test.ts:58` 一类「text-less messages are ignored」改用 `video` 帧 / 空消息（纯图 / 纯文件 / 语音现在都是有效输入）。

| 文件 | 用例 |
|---|---|
| `crypto.test.ts`（新） | `parseAesKey`：44 字符 Base64 → 32 字节；空 / 非字符串 / 解码后 31 字节 → `null`。`decryptCbc` / `encryptCbc` 对 0–64 字节往返等于明文；密文长非 16 倍数、错密钥、篡改填充字节都抛。`decryptStreamCbc` 对非对齐 / 对齐 / 单字节切分都往返等于明文、不出空 chunk；坏填充与 body 中途抛错都 reject；空 body reject |
| `inbound.test.ts` | `mediaRefs`：`image` 消息 → `[image]`；`mixed` → 只取 image 子项、顺序 = `msg_item`；`file` 消息 → `[file]`；`text` / `voice` → `[]`；`url` 非 https / 缺失 → `url: null`；`aeskey` 缺失 → `aesKey: null`。`quoteOf`：字 + 图 / 只有图 / 只有字 / 非对象 → 各自形状，两者皆空 → `null`。`parseInbound` 第 7–10 步：纯图 / 纯文件 / 纯语音（拍板点 3）是输入；`video` 忽略；`mixed` 只有图是输入；群里只 `@RobotA` 没有媒体和引用 → 忽略，`@RobotA` + 图 → 输入且正文为空，`@RobotA` 回复一条消息 → `input([], quote)`；`/set-window-here` + 图 → 命令；`extractText` 认 `voice.content`。`contentDispositionName`：`filename*=UTF-8''` 优先、`filename="…"`、中文百分号编码解码、缺头 → `undefined` |
| `runtime.test.ts`（入站） | 单聊图片 → `bubbles[0]` 为 `[{ type:'image', data }]`（无 `mediaType`），`data` 等于密文解密后的明文，`fetchCalls[0].url` 等于回调 url、`init.headers` 为 undefined（不带鉴权头）、`init.redirect === 'follow'`；单聊文件 → `stageCalls[0].name` 等于 `Content-Disposition` 里的名字、chunks ≥ 2、拼接后等于明文、`bubbles[0]` 为 `[{ type:'file', path:'/fake/inbound/1-x.pdf', name:'x.pdf' }]`，`input` 在 `stage` resolve 之后才调用；响应无 `Content-Disposition` → `name: 'file'`；`mixed` 字 + 图 → `[text, image]`，群聊 mixed 已剔除 `@RobotA`；纯图 → `[image]` 且**固定窗口**；图 + 图 → `[image, image]`；`url: null` / `aesKey: null` → 占位且 `fetchCalls` 为空；下载 HTTP 500 / fetch 抛错 / 解密失败（乱密文）/ `stage` reject → `[text('看这个\n[图片: 平台不支持下载]')]` 且 warn 含原因；纯图下载失败 → `[text('[图片: 平台不支持下载]')]`（仍调用 input、仍固定窗口）；两张图第二张失败 → `[image, text('[图片: 平台不支持下载]')]`；下载挂起超过 `downloadTimeoutMs`（设短）→ 占位、`fetchCalls[0].signal.aborted`、warn 含 `exceeded`；语音帧 → `[text(转写)]`（拍板点 3）；视频帧 → 不调用 input、`fetchCalls` 为空；引用一张图 + 字 → `bubbles[0]` 为 `[text]`、`quoteBubbles[0]` 为 `[image]`，`fetchCalls` 含 quote 的 url；引用字 + 图 → quote 为 `[text, image]`；引用文件下载失败 → quote 为 `[text('[文件: 平台不支持下载]')]`；到达序：第一条带文件且 fake fetch deferred、第二条纯文本 → `bubbles` 顺序仍是到达序；非白名单 / bot 自己 / 其它窗口 / `/set-window-here` + 图 → `fetchCalls` 与 `stageCalls` 为空；`stop` 时在途下载 → `fetchCalls[0].signal.aborted`、不再 `input`、不记 warn；现有文字用例全部保留 |
| `runtime.test.ts`（出站） | `[text, image, text, file]` → `sends` 的 `msgtype` 顺序 `markdown`、`image`、`markdown`、`file`，`uploads` 顺序 image、file；媒体 body 为 `{ chat_type, msgtype: 'image', image: { media_id: 'media-fake' } }`（`chat_type` 1 / 2 按会话）；`uploads[i].bytes` 等于文件内容且 `instanceof Buffer`；`filename` = `part.name`，缺省 basename；`uploadMedia` 以回执帧 `{ errcode: 846613 }` 拒绝 → 下一条 `markdown` 为 `[图片 未发送]` 且 `send` 为 `true`；以 `Error` 拒绝 / 永不结束且 `mediaBudgetMs` 很短 → 占位继续、`true`；缺 `media_id` → 占位；媒体 `sendMessage` 被拒 → 占位且 `true`；占位自身发送失败 → `false`；`stat` ENOENT → 占位且 `uploadMedia` 未调用；4 字节文件 → 占位未上传；稀疏文件 10 MiB + 1 字节（图片）→ 占位未读；截止时间随媒体数增加（虚拟时钟推进 60 s 后带一个媒体的在途 `send` 仍未放弃）；预算：媒体消息与文字一样计数（25 个名额用尽后 `[image]` 的 `send` 等待 / 放弃），`uploadMedia` 不计名额（一条用户消息后发 `[image]` 成功 25 次，第 26 次才等）；`stop` 中止在途上传 → `send` 立即 `false`、不记 warn、不发占位；气泡以媒体结尾时 footer 文本单独一条；`send([])` → `true`，`send('x')` / `send(7)` → `false`；`sendReceipt` 仍是 `markdown` |
| `index.test.ts` | 缺 `stage` 抛错（已有）；`imi_backend_send` 对非数组返回 `false`；源码检查：`stage` 传给 runtime、`runtime.send(bubble)` 原样转发、无 `bubbleToText`；文件清单含 `src/crypto.ts`；fs 只读——唯一例外是 `runtime.ts` 一行 `import { readFile, stat } from 'node:fs/promises'`，所有写接口（`writeFile` / `appendFile` / `mkdir` / `unlink` / `rename` / `rm` / `createWriteStream` 及 `Sync` 变体）在任何文件都禁；编译产物仍无对 `@wecom/aibot-node-sdk` 的静态 import |

真机验证（不入 `node --test`）：单聊发图片 / GIF / PDF / 50 MB 文件 / 100 MB 文件（确认 60 s 内能否下完）；发视频（确认忽略）；发语音（确认转写进正文）；
回复一张图问「这是什么」；回复一个文件；群里 @机器人 发 mixed（字 + 图）；模型输出 `![](/tmp/x.png)` 与 `present` 一个 15 MB 文件；`![](/tmp/x.webp)`
（确认平台拒绝 → 占位）；下载响应是否带 `Content-Disposition`、文件名是否正确；下载 URL 是否会 3xx（决定 `redirect`）；quote 里的 `aeskey` 是否一定出现。

### 11.9 不做什么

- 视频 / 语音的下载与发送；语音消息本身不下载（只用转写）。
- `mixed` 里的文件（协议里不存在，研究 §9.1）；图文合并成一条（`msgtype: image` / `file` 没有 caption）；流式回复 + `msg_item` base64 图
  （长连接不支持，研究 §9.3）；出站引用。
- 重试（下载、上传、发送；SDK 内部的分片重试不归本 backend 管）、断点续传（平台支持 30 分钟内续传，不做）、进度、清理、本地引用缓存、`media_id` 缓存复用。
- 自写三步上传（流式分片）：平台上限 10 / 20 MB，整块足够（拍板点 2）。
- 入站图片 / 文件的本地大小上限、格式 / 尺寸校验、转码、压缩、webp → png；文件名消毒 / 截断；host 白名单。
- 下载预取（dsh-im 的做法）：本 backend 的链在回调被接受时就开始处理，没有排队延迟（研究 §9.5）。

### 11.10 拍板结果（已全部按推荐落地）

1. **入站下载 / 解密路径。** 研究结论：SDK `downloadFile` + `decryptFile` 只支持整块（研究 §9.2），AES-256-CBC 算法可流式。
   - **A（推荐，本文按此写）**：自写 `fetch` + `src/crypto.ts` 流式解密（≈ 45 行，与 wechat `crypto.ts` 同骨架）：图片整读、文件流式交 `stage`，
     内存有界；`AbortSignal` 可中止、超时可控（60 s）；不依赖 SDK 的 axios（dsh-im 遇到过它的 https 协议错误并写了回退，研究 §9.2）。
   - **B**：SDK `downloadFile(url, aeskey)` 整块（代码最少，不要 `crypto.ts`）：文件整读后 `Readable.from([buffer])` 交 `stage`（≤ 100 MB 进内存）；
     下载不可中止（`stop` 后在途下载跑完为止）；`createWecomClient` 要把 `requestTimeout` 调到 ≥ 60 s（默认 10 s 下不完大文件）。
2. **出站上传。**
   - **A（推荐，本文按此写）**：SDK `uploadMedia(Buffer)`，整读 ≤ 20 MiB（整读例外，上限 = 平台上限）。
   - **B**：自写三步分片流式上传（经 `WSClient.reply({ headers: { req_id } }, body, cmd)` 走原始命令，`stat` 定 `total_size` / `total_chunks`，
     省 `md5` 或两遍读）：多 ≈ 60 行，换来 ≤ 20 MiB 的内存节省，不值。
3. **语音转写 `voice.content` 是否取为正文。** lead 第 1 条写「有正文取正文」；今天的 README §1 写「语音的转写文本也不取」，`extractText` 也不认 `voice`。
   推荐**取**（`extractText` 多一个分支；语音消息变成 `[text(转写)]`、quote 的语音变成引用文字；wechat 也是取转写）。不取则维持现状，
   从 §11.3 表里删掉语音一行、第 7 步集合去掉 `voice`。
4. **常量**（与 wechat / qq 对齐）：`DOWNLOAD_TIMEOUT_MS = 60 s`、`MEDIA_BUDGET_MS = 120 s`；出站上限按 1024² 解释（10 MiB / 20 MiB），
   平台是十进制时多出的部分由平台拒绝 → 占位兜底。慢链路上 100 MB 文件 60 s 下不完 → 占位（README 写明）；要放宽只改常量。

### 11.11 实现偏离

已实现（`src/crypto.ts`、`src/inbound.ts`、`src/platform.ts`、`src/runtime.ts`、`src/index.ts`，`tests/*.test.ts` 共 101 项）。与上文伪码的出入：

1. **`decryptStreamCbc` 末块非空才 yield。** 明文长是 32 的倍数时末块全是填充，§11.4 的伪码会 `yield` 一个空 chunk（与 §11.8「不出空 chunk」
   矛盾，Node 实测 n = 32 / 100 000 各一次）；实现为 `if (last.length > 0) yield last`，与 wechat `decryptStream` 同。
2. **上传超时独立封顶（拍板结果 1）。** §11.6 只靠 `bounded` 的总截止；实现加 `within(uploadMedia, min(deadline − now, UPLOAD_TIMEOUT_MS = 120 s), stop)`
   ——SDK 最坏情况（每片 3 次 × (5 s ack + 0.5/1 s 退避)，20 MiB 40 片 2 并发）可超过 120 s。到点 reject → 占位继续；`stop` 胜出 → gave-up。
   stop 分支解析为 `STOPPED` 哨兵而不是 reject，免得 race 已结算后 `stoppedPromise` 派生的 promise 变成 unhandled rejection。
3. **第 7 步不设 msgtype 集合（拍板结果 2）。** `extractText`（text / mixed / voice）与 `mediaRefs`（image / mixed / file）对其它类型天然为空，
   「文字空且无媒体 → 忽略」已覆盖 video / stream / 未知，少一个常量。
4. **URL 校验（拍板结果 3）。** 不做 host 白名单（研究 §9.2：host 未说明），只认初始 `https:`；`redirect: 'follow'`——3xx 之后不再校验协议，
   真机验证项保留「下载 URL 是否会 3xx」。
5. **`contentDispositionName` 对非法百分号序列不抛**（`decodeURIComponent` 失败时返回原文）：文件名里的字面 `%` 不该让整个文件下载失败；
   `filename="…"` 允许引号内含空格（SDK 的正则止于空白，`index.esm.js:154`）。
6. **空白 text 部件跳过。** `deliver` 对 `trim() === ''` 的 text 部件直接 `continue`（对应 §4.1「纯空白的文本返回 true」），不调平台；`send([])` → `true`。
7. **`sendMedia` 在 `waitForSlot` 之前再查一次截止**（`clock.now() >= deadline` → gave-up），上传耗尽预算后不再去等名额。
8. **`createWecomClient` 零改动**：SDK `WSClient` 结构上已满足扩展后的 `WecomClient` 接口，只在该接口加 `uploadMedia` 一行；`uploadMedia` 缺 `media_id`
   时 SDK 自己抛 `Error`，§11.6 的 `typeof mediaId` 检查保留为一行防御。
9. **测试**：index.test 的「fs 只读」断言按拍板结果 4 简化为「`src/*.ts` 里 `node:fs` 的引用仅 `runtime.ts` 一行 `readFile, stat`」；§11.8 列出的
   `init.headers` 为 undefined、`redirect === 'follow'`、到达序、名额、截止随媒体数增长等断言照做；出站用例读本测试文件自身，`stat` 预检用例写 `os.tmpdir()` 临时文件。
