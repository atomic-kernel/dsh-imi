# QQ backend 设计（`backends/qq`）

> 面向实现者与审阅者。平台事实以 [调研文档](../research/qq.md) 为准（下文 `[S#]` 指它的来源编号）；
> 公共约定见 [backends/README.md](../../../README.md)，合同见 [backend-contract.md](../../../../docs/design/backend-contract.md)。
> 标注“已核实（SDK）”的事实，是在已安装的 `@tencent-connect/qqbot-nodejs@1.1.0` 的 `dist/` 源码里确认的，
> 调研文档没有覆盖这些细节；其中两条与调研文档的描述不一致，见 §11 末尾。

## 0. 三个关键决定

1. **用官方 SDK，延迟导入，并显式纠正它的三个默认值**（§3.1）。自己重写 WebSocket 网关、token 刷新和
   REST 调用需要数百行协议代码，而 SDK 已经是仓库依赖；它的问题只在默认值，传对参数即可。
2. **不在本地记录被动回复的额度和时间窗**（§4.2）。每个物理气泡先带最近一条入站消息的 `msg_id` 发送；
   平台以“锚点不可用”类错误码拒绝时，作废该锚点并把这条气泡改发主动消息。窗口是 5 分钟还是 60 分钟、
   次数是 5 还是 50 这些互相冲突的说法，因此不需要猜：以平台的实际回答为准。
3. **`start` 只做凭据预检和拉起网关，不等待连接就绪**（§3.1）。配置和凭据错误让插件加载失败；
   网络错误在后台重试，不阻塞插件加载。

## 1. 目标与范围

支持：

- 单聊（`C2C_MESSAGE_CREATE`）的文本消息；
- 群聊里真正 @机器人 的文本消息（`GROUP_AT_MESSAGE_CREATE`）；
- 引用回复：被引用消息的文本拼成 `> ` 引用块；
- 固定窗口与 `/set-window-here`（按 README §4）；
- 发送纯文本；可选发送 Markdown（§7.3）；
- 超长消息无损分段；按发送者 openid 的白名单。

不支持（入口处直接忽略，不报错）：

- 话题 / 线程：QQ 官方机器人没有这个概念 [S8][S9]；
- 图片、文件、语音、卡片、聊天记录转发：入站只取文字，出站不发富媒体；纯附件消息不调用 `input`；
- 频道（guild）消息、按钮等交互事件、机器人被加群 / 删好友等生命周期事件；
- 群聊的“接收所有消息”模式（`GROUP_MESSAGE_CREATE`，见 §3.4）；
- 消息编辑、撤回、单聊流式消息、出站视觉引用（`message_reference`）；
- 扫码绑定（§6）；一个进程多个机器人。

## 2. 模块划分

源码全部是 TypeScript，由 `tsc -p backends/tsconfig.json` 就地编译（README §2）。

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | 合同的三个导出；启动顺序：校验 context 与配置 → 凭据预检 → 创建并启动 runtime | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send` |
| `src/config.ts` | 读取并校验 backend 自己的配置键，从环境变量取凭据 | `parseConfig(raw, env = process.env)`、类型 `QqConfig` |
| `src/platform.ts` | 与 QQ 开放平台打交道的全部知识：接口地址、intent 掩码、平台错误码、凭据预检、延迟导入并构造 SDK 客户端 | `API_BASE`、`INTENTS`、`ANCHOR_REJECTED_CODES`、`MARKDOWN_REJECTED_CODE`、`verifyCredentials`、`createQqBot`、`bizCodeOf`、类型 `QqBot` / `QqTarget` |
| `src/inbound.ts` | 入站的纯函数：把一条 SDK 消息判定为“忽略 / 命令 / 输入”，并完成引用拼装 | `parseInbound(msg, allowedUsers)`、类型 `QqMessage`、`Chat`、`Parsed` |
| `src/runtime.ts` | 有状态的部分：SDK 事件订阅、去重、固定窗口、被动回复锚点、`send`、固定回执、`stop` | `createRuntime({ config, logger, input, createBot, restartDelayMs })`；`restartDelayMs` 缺省 10 秒，测试可以调短 |

依赖方向：`index → config / platform / runtime`，`runtime → inbound / platform`，`inbound` 不依赖其它文件。
只有 `platform.ts` 的 `createQqBot` 引用 SDK，而且是在函数体内 `await import(...)`；编译后的 `src/*.js`
没有任何对 SDK 的静态 import，所以没装 SDK 也能加载模块（简报的硬性约束）。

`QqBot` 是 runtime 需要的最小能力，不使用 SDK 的类型，这样测试替身不用模仿 SDK 的完整接口：

```ts
type QqTarget = { scope: 'c2c' | 'group'; targetId: string; msgId?: string }  // 有 msgId 即被动回复
interface QqBot {
  on(event: 'ready' | 'resumed' | 'disconnected' | 'error' | 'message', handler: (...args: never[]) => void): unknown
  start(signal?: AbortSignal): Promise<void>
  stop(): void
  sendText(target: QqTarget, content: string): Promise<unknown>
  sendMarkdown(target: QqTarget, content: string): Promise<unknown>
}
```

真实的 `QQBot` 实例在结构上满足 `QqBot`；`createQqBot` 负责把 SDK 的选项写对（§3.1）。
`QqMessage` 是 `parseInbound` 读取的那几个字段（§3.2）。

`login/` 目录：**不需要**（§6）。

实现时删除旧文件：`src/*.mjs`、`tests/*.mjs`、`login/check.mjs`，并按 README §7 重写 `backends/qq/README.md`
（现有三处结论已过时：群聊被动窗口、Markdown 权限、“QQ 没有扫码登录”）。

## 3. 入站数据流

### 3.1 连接：官方 SDK，延迟导入，纠正默认值

`createQqBot(appId, appSecret, logger, loadSdk = () => import('@tencent-connect/qqbot-nodejs'))` 在函数体内
延迟导入 SDK 并构造客户端；`loadSdk` 只是为了让测试能检查传给 SDK 的选项：

```ts
new QQBot({
  appId, appSecret,
  intents: 1 << 25,            // 只订阅 GROUP_AND_C2C_EVENT
  transport: 'websocket',
  tokenPrefetch: 'sync',       // 先取 token 再连网关
  markdownSupport: false,      // 发不发 Markdown 由本 backend 按配置决定，逐条选择 sendText / sendMarkdown
  baseUrl: API_BASE,           // 'https://api.bot.qq.com'
  tokenBaseUrl: API_BASE,
  logger: sdkLogger,           // 丢弃 info / debug，warn / error 转给 logger.warn
})
```

选择 SDK 而不是自己实现的理由：

- token 缓存与刷新、WebSocket 心跳、RESUME、断线重连、REST 超时和错误解析都已包含；自己实现等于在
  backend 里维护一套协议栈（参考实现 `deepseek-harness` 为此写了 token / ws / api / errors 多个文件 [S1]–[S5]）。
- SDK 的行为满足合同需要：REST 请求 30 秒超时并以 `ApiError` 拒绝（已核实（SDK）），所以 `send` 天然有限时；
  断线后无限重连（已核实（SDK））；错误码同时读 `code` 和 `err_code`（已核实（SDK））。
- 旧实现的问题出在它自己的结构（串行链、靠 `is_you` 和 ready 事件猜机器人 id 等），不在 SDK。

必须显式纠正的三个默认值（都是已核实（SDK）的事实）：

1. **intent**：SDK 默认 `FULL_INTENTS`，包含频道类 intent；官方说明除三类基础事件外其它事件需要申请，
   传了无权限的 intent 会被断开 [S38]。本 backend 只需要 `GROUP_AND_C2C_EVENT (1 << 25)`，显式只传它。
2. **域名**：SDK 1.1.0 的默认 REST 域名是 `https://api.sgroup.qq.com`，默认 token 域名是 `https://bots.qq.com`，
   都是旧域名。官方自 2026-08-10 起统一为 `api.bot.qq.com` [S43]，token 接口也在这个域名下 [S28][S29]。
   本 backend 两个地址都显式设为 `https://api.bot.qq.com`，集中在 `platform.ts` 的 `API_BASE` 一处。
3. **日志**：SDK 对每个 REST 响应都调用 `logger.info`（已核实（SDK））。适配器只把 `warn` / `error`
   转给 `context.logger.warn`（核心的 logger 只有 `info` 和 `warn`），其余丢弃；连接状态由本 backend 自己的
   事件处理来记录。

网关的启动与看护（`runtime.start()`）：

```ts
bot = await createBot(appId, appSecret, logger)        // createQqBot；SDK 未安装时在这里抛错
订阅 ready / resumed / disconnected / error / message
void runGateway()                                       // 不等待

async function runGateway() {
  while (!stopped) {
    try { await bot.start(signal); return }             // 正常结束只发生在 stop 之后
    catch (error) {
      if (stopped) return
      logger.warn(`网关启动失败，10 秒后重试：${reason(error)}`)
      await sleep(restartDelayMs)                      // 缺省 10 秒，测试可调短；可被 stop 打断
    }
  }
}
```

`bot.start()` 只在启动失败或致命关闭码（4914 / 4915）时拒绝；WebSocket 掉线由 SDK 内部重连，不会走到这里。
所以这个循环只处理 SDK 自己放弃的情况（例如启动时取不到网关地址），不是自建的重连机制。致命关闭码
（机器人下架、被封禁）需要人工处理，循环会每 10 秒报一次错，不做特殊分支。

`index.ts` 里的启动顺序：

```ts
export async function imi_backend_start(config, context) {
  if (!context?.logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof context?.input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime || starting) throw new Error('dsh-imi qq: backend already started')   // 正在启动或已经启动
  const cfg = parseConfig(config)
  await verifyCredentials(cfg.appId, cfg.appSecret, context.logger)     // 凭据无效 → 抛；网络问题 → warn 后继续
  const next = createRuntime({ config: cfg, logger: context.logger, input: context.input, createBot: createQqBot })
  try { await next.start(); runtime = next }                            // SDK 未安装 → start 抛
  catch (error) { await next.stop(); throw error }
}
```

`start` 正在进行或已经完成时再次调用，都抛 `backend already started`；`context.logger` 缺少 `info` 或 `warn` 方法时
按缺失处理。

`verifyCredentials` 向 `{API_BASE}/app/getAppAccessToken` 发一次请求，超时 10 秒（与 SDK 取 token 的超时一致，
已核实（SDK））：

- 响应里有 `access_token` → 通过；
- 响应是 JSON 且带平台错误码（`code` 或 `err_code`），或者 HTTP 状态是 4xx（429 除外）→ 抛错，
  错误信息含错误码或状态码；
- 其它情况（网络错误、超时、非 JSON 响应、HTTP 429 或 5xx）→ 记 warn 后继续启动。

`start()` 不等待 `READY`：旧实现的 `connectTimeoutMs` 随之删除。连接是否成功通过日志确认
（`ready` 时记 `[dsh-imi:backend:qq] gateway ready`）。

### 3.2 事件形态

只订阅 SDK 的 `message` 事件，处理函数签名 `(ctx, msg) => handle(msg)`。本 backend 只读 `msg` 的这些字段
（SDK 从平台事件归一化而来，已核实（SDK）；平台原始字段见 [S33][S35]）：

| 字段 | 用途 |
|---|---|
| `kind` | `c2c` 或 `group`；其它值忽略 |
| `rawEventType` | `C2C_MESSAGE_CREATE`、`GROUP_AT_MESSAGE_CREATE`、`GROUP_MESSAGE_CREATE` |
| `author.id` | 发送者 openid（单聊是 `user_openid`，群聊是 `member_openid`）；白名单按它匹配 |
| `author.isBot` | 为 `true` 时忽略 |
| `messageId` | 平台消息 id：去重键，也是被动回复用的 `msg_id` |
| `groupOpenid` | 群聊的聊天 id |
| `content` | 正文 |
| `refMsgIdx`、`msgElements[].message_type`、`msgElements[].content` | 引用回复（§3.5） |

SDK 在 WebSocket 的 `message` 回调里同步调用我们的处理函数（已核实（SDK）），`handle` 从入口到
`input()` 之间没有任何 `await`，所以两条消息调用 `input()` 的先后就是它们到达的先后。

### 3.3 处理步骤

`runtime.handle(msg)`：

1. `stopped` 为真 → 返回。
2. 去重：`msg.messageId` 已经见过 → 返回（§3.6）。去重先于解析和记日志，同一条消息无论第一次的结论是什么，
   重复推送都直接丢弃，不会再记一条日志。
3. `parsed = parseInbound(msg, config.allowedUsers)`（§3.4、§3.5）。结果是“忽略”时按原因决定是否记日志并返回：
   `full-mode` 记一次 warn，`not-allowed` 记 info 并带上发送者 openid，`missing-fields` 记 info（说明消息缺少发送者、
   聊天 id 或消息 id，属于异常）；`unsupported`、`bot`、`empty` 是正常现象，不记日志。
4. 结果是命令（`/set-window-here`）→ 固定窗口、发回执、返回（§3.7），**不调用 `input`**。
5. 窗口过滤：窗口已固定且不是本聊天 → 静默返回；窗口未固定 → 把本聊天固定为窗口（bootstrap，无回执）。
6. 记录被动回复锚点：`anchor = { chat, msgId }`。
7. `input(parsed.text)`。调用本身包在 `try/catch` 里，它返回的 promise 也挂上 `.catch`，两种情况都只记 warn
   （合同说 `input` 永不抛、永不 reject，这里只是防御，避免意外的拒绝变成未处理的拒绝）。

### 3.4 `@bot` 判定与正文

`parseInbound` 是纯函数，按顺序判定：

| 步骤 | 条件 | 结果 |
|---|---|---|
| 1 | `kind === 'c2c'` 且 `rawEventType === 'C2C_MESSAGE_CREATE'` | 单聊，已寻址 |
| 1 | `kind === 'group'` 且 `rawEventType === 'GROUP_AT_MESSAGE_CREATE'` | 群聊，已寻址 |
| 1 | `kind === 'group'` 且 `rawEventType === 'GROUP_MESSAGE_CREATE'` | 忽略，原因 `full-mode`（见下） |
| 1 | 其它 | 忽略 |
| 2 | `author.isBot === true` | 忽略 |
| 3 | `author.id`、`messageId`、聊天 id（单聊即 `author.id`，群聊即 `groupOpenid`）任一缺失 | 忽略 |
| 4 | `allowedUsers` 非空且不包含 `author.id` | 忽略，原因 `not-allowed` |
| 5 | `content.trim()` 为空 | 忽略 |
| 6 | `content.trim() === '/set-window-here'` | 命令 |
| 7 | 其它 | 输入：`text = 引用块 + content.trim()` |

说明：

- **@ 判定以事件类型为准。** 平台只在有人 @机器人 时才推送 `GROUP_AT_MESSAGE_CREATE` [S33]，
  单聊消息一律视为发给机器人的。正文里出现“@机器人”字样不作为依据；`mentions[]` 和 `is_you`
  字段不使用（它们何时为真未确认，调研 §6.1）。
- **@机器人 的剔除由平台完成。** `GROUP_AT_MESSAGE_CREATE` 的 `content` 已去掉 @机器人 的前缀
  （官方示例是 `" /今日天气 "` [S33]），本 backend 只做 `trim()`，不再自己删 `<@…>` 标记，
  其他用户的 @ 标记原样保留。如果平台在某些情况下没有删干净，标记会作为正文进入核心，这是已知的
  局限（合同 §5 要求剔除 bot 的 mention，这里依赖平台完成，见 §10）。
- **“接收所有消息”模式不支持。** 机器人一旦在管理端被设为接收全部群消息，所有群消息（包括 @机器人 的）
  都改为 `GROUP_MESSAGE_CREATE` 推送，正文里保留 `<@openid>` 标记 [S34][S7]。识别它需要另外调用
  `GET /users/@me` 读取机器人自己的 openid，本 backend 不做。收到这种事件时记一条 warn
  （每个进程只记一次），提示把“机器人可获取的群聊消息范围”改回“仅 @机器人 消息”。
- `not-allowed` 的日志里带上发送者的 openid，方便用户把它填进 `allowedUsers`。

### 3.5 引用拼装

`msg.refMsgIdx` 有值表示这条消息引用了另一条消息；被引用的正文在 `msg_elements` 里
（`message_type: 103` 的元素 [S35][S7]）。`parseInbound` 取 `msgElements` 里第一个 `message_type` 为
`103` 的元素的 `content` 作为引用文本；没有这样的元素时取第一个元素（与官方实现的解码一致 [S7]）。
取不到非空的文本就省略引用块，只送正文（合同 §6）。

格式（合同 §6）：引用文本按行拆开，每行前加 `> `（空行也写成 `> `，保证每行都以 `> ` 开头，
核心据此识别引用块），然后换行接正文：

```text
> 每天坚持阅读半小时
> 一个月后你会发现自己的变化
这个建议很有帮助，谢谢你！
```

- 先得到剔除 @机器人 后的正文，再拼引用；引用内容里的 @ 不处理。
- 引用文本超过 2000 个 UTF-16 code unit 时截断并加 `…`，截断不拆开代理对。
- 用户在正文里手打的 `> ` 开头的行属于正文，不剥离。

### 3.6 去重

平台可能把同一个 `msg_id` 推送多次 [S30][S33][S35]。runtime 用一个 `Map` 记录已处理的 `messageId`，
超过 1000 条时删最早的一条。去重键只用消息 `id`（与 `deepseek-harness` 的做法一致 [S7]）；官方对
“结合 `msg_seq` 还是 `msg_idx`”说法不一（调研 §2.4），但本 backend 既不拆分也不合并气泡，
同一条消息的重复推送必然带着同一个 `id`，用 `id` 足够。

### 3.7 `/set-window-here` 与窗口

窗口（即输出点）是一个聊天：`Chat = { scope: 'c2c' | 'group'; targetId }`，单聊按发送者 openid，
群聊按 `group_openid`，比较 scope 和 targetId 是否都相同。

识别（README §4）：第 3.4 节第 5 步得到的正文（已剔除 @机器人、尚未拼引用）恰好等于
`/set-window-here`。带参数、多余文字、换行或大小写不同都不算命令，按普通输入处理；引用着另一条消息、
正文恰好是命令的也算命令。

放行与固定：

- 命令的截获在 `allowedUsers` 过滤之后（第 3.4 节第 4 步先于第 6 步）。
- 任何聊天里的命令都执行：`pinWindow(chat)`。固定窗口的同时把被动回复锚点清空——旧锚点属于旧窗口，
  而命令消息按合同 §9 只能作为固定回执自己的回复对象，不作为后续核心输出的锚点。
- 窗口未固定时，第一条会调用 `input` 的有效消息自动固定窗口，不发回执。
- 窗口固定后，其它聊天的消息静默忽略：不调用 `input`、不回复、不更新锚点。
- 输出点只在内存里，进程重启后为空。

回执：固定后向命令所在的聊天发送 `[窗口] 已固定在此处。`（这段文本在本 backend 里复制一份，不建共享常量）。
回执以命令消息的 `msg_id` 被动回复，经 §4.2 的 `deliver` 发送，超时口径与 `send` 相同；回执固定以纯文本
发送，不随 `markdown` 配置变化。它由入站处理
直接触发，不经过核心，也不与在途的 `send` 串行；失败或超时只记 warn，不重试，不回滚固定；
`stop` 时放弃仍在发送中的回执。

## 4. 出站数据流

### 4.1 `imi_backend_send(text)`

核心保证串行调用（合同 §1），所以 `send` 写成朴素的顺序函数，不建队列：

```ts
async send(text) {
  if (stopped || !pinned) return false                 // 没有输出点，或已停止
  if (typeof text !== 'string') return false
  if (text.trim() === '') return true                  // 没有要发的内容：空串与纯空白同样处理，不调用 SDK
  const target = { ...pinned }                          // 开始执行时读取输出点；之后重新固定不影响这一次发送
  for (const chunk of segmentText(text, MAX_CHUNK_UNITS)) {
    if (stopped) return false
    const a = anchor && sameChat(anchor.chat, target) ? anchor : null
    if (!(await deliver(target, a, chunk, config.markdown && !markdownRejected))) return false
  }
  return true
}
```

- 空串和纯空白的文本返回 `true`，不调用 SDK：SDK 的主动发送会拒绝空内容，这样处理才与空串一致。
- 一次调用是一条逻辑消息。用共享模块 `segmentText(text, 4000)` 拆成多条物理消息（§7.1），
  footer 所在的最后一行由分段模块保证落在最后一段。
- 分段按调用顺序逐条发送；任何一条最终失败，这条逻辑消息返回 `false`，后面的分段不再发送。
- `send` 的调用栈内不会调用 `input`。

### 4.2 单条物理消息：`deliver(target, anchor, text, markdown)`

QQ 发消息有两种额度（调研 §4）：带 `msg_id` 的被动回复不占主动额度，但每条入站消息可回复的次数和
时间窗有限；不带的主动消息受频率和每日上限约束，而且用户可以关闭。所以**能被动就被动**。

```ts
async function deliver(target, anchor, text, markdown) {
  // ① 目标：有锚点先被动；被平台以“锚点不可用”拒绝，则作废锚点并改发主动消息
  let used = target
  let result
  if (anchor) {
    used = { ...target, msgId: anchor.msgId }
    result = await post(used, text, markdown)
    if (!result.ok && ANCHOR_REJECTED_CODES.has(result.code)) {
      clearAnchor()                                     // 之后的消息直接发主动消息
      logger.warn(`被动回复被平台拒绝（code ${result.code}），改发主动消息`)
      used = target
      result = await post(used, text, markdown)
    }
  } else {
    result = await post(target, text, markdown)
  }
  // ② 格式：Markdown 被拒则这一条改发纯文本，之后不再尝试 Markdown
  if (!result.ok && markdown && result.code === MARKDOWN_REJECTED_CODE) {
    markdownRejected = true
    logger.warn('Markdown 消息被平台拒绝（code 40034090），已改用纯文本；建议把 markdown 设为 false')
    result = await post(used, text, false)
  }
  return result.ok
}
```

- **锚点**（`anchor`）是固定窗口里最近一条进入了 `input` 的消息（§3.3 第 6 步）。它只在聊天的
  scope 和 targetId 都与发送目标相同时使用。
- **不在本地记账。** 本 backend 不保存“每条消息还能回复几次”“窗口还剩多久”，也不需要时钟。
  被动回复被平台拒绝、且错误码属于 `ANCHOR_REJECTED_CODES = { 40034128, 40034005, 304103 }`
  （被动回复时间或次数超限、`msg_id` 已过期，都是官方错误码表里的码 [S31][S32]）时，说明这个锚点
  不能再用：作废它，这条气泡改发主动消息。代价是每个锚点最多多一次被拒绝的请求。
- **主动消息**：`msgId` 省略即为主动消息。它可能因为频率、每日上限或用户关闭了主动消息而失败
  （`40034100`、`40034105` 等），此时这条逻辑消息返回 `false`，没有别的回退。
- **Markdown 回退**只在平台明确回答 `40034090` 时发生（§7.3）。被拒绝一次后，本次进程内不再发
  Markdown。
- 每条物理消息最多发三次请求（被动 Markdown → 主动 Markdown → 主动纯文本），路径是直线，没有循环。

### 4.3 一次请求：`post(target, text, markdown)`

```ts
async function post(target, text, markdown) {
  const call = markdown ? bot.sendMarkdown(target, text) : bot.sendText(target, text)   // 同步发起
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('send timeout')), sendTimeoutMs) })
  try {
    await Promise.race([call, timeout, stoppedPromise])   // 超时 reject；stop 时 stoppedPromise resolve
    return { ok: !stopped }
  } catch (error) {
    const code = bizCodeOf(error)                        // 读 ApiError.bizCode；SDK 已兼容 code / err_code
    logger.warn(`发送失败：${reason(error)}${code === undefined ? '' : `（code ${code}）`}`)
    return { ok: false, code }
  } finally { clearTimeout(timer) }
}
```

- `bot.sendText` / `bot.sendMarkdown` 的 `target.msgId` 有值就是被动回复（SDK 会填 `msg_id` 和一个
  随机 `msg_seq`，已核实（SDK）），没有就是主动消息。
- 每个请求最多等 `sendTimeoutMs`（默认 30 秒）。SDK 自己的 REST 超时也是 30 秒，这里的计时是兜底：
  保证换掉 SDK 或 SDK 异常时 `send` 仍然有限时，也是测试里模拟“平台不响应”的抓手。
- `stop()` 会 resolve `stoppedPromise`，在途的请求立刻以 `false` 结束（合同：在途 `send` 有限时间内
  以 `false` settle）。请求本身可能仍会在平台上完成，本 backend 不等待它。
- 失败一律返回 `{ ok: false }`，不抛异常；日志里带平台的业务错误码，便于对照 README 的错误码表。

### 4.4 `stop()`

`runtime.stop()`：把 `stopped` 置真 → resolve `stoppedPromise` → `abort` 传给 `bot.start` 的 signal →
`bot.stop()`。之后事件处理函数一律直接返回，`send` 一律返回 `false`。`imi_backend_stop` 先把模块级的
runtime 引用置空，再调用 `stop()`，所以停止之后到达的 `send` 立即返回 `false`。

## 5. 配置

backend 只读下表的键，其余键忽略。其中 `markdown` 是**核心的配置键**（核心已校验它，并在启动时把完整的
扁平配置传给 backend），另外四个是 QQ backend 独有的键。配置值不合法时 `start` 抛错，错误信息写明键名和期望的格式。

| 键 | 默认值 | 含义 |
|---|---|---|
| `appIdEnv` | `DSH_IMI_QQ_APP_ID` | 存放 AppID 的环境变量名 |
| `appSecretEnv` | `DSH_IMI_QQ_APP_SECRET` | 存放 AppSecret 的环境变量名 |
| `allowedUsers` | `[]` | 发送者 openid 白名单（单聊按 `user_openid`，群聊按 `member_openid`），私聊和群聊都生效；空数组表示不限制 |
| `sendTimeoutMs` | `30000` | 一条物理消息（以及固定回执）等待平台响应的上限，毫秒，正整数 |
| `markdown` | `false`（核心的默认值） | 核心配置键。backend 只读它是否为 `true`，决定是否以 Markdown 消息（`msg_type: 2`）发送；设为 `true` 同时改变核心输出的形状和 QQ 的渲染方式，见 §7.3 |

凭据只从环境变量读取，不写进 YAML：`process.env[appIdEnv]` 和 `process.env[appSecretEnv]`，
去首尾空白后不能为空，否则 `start` 抛错。AppSecret 不写日志、不写偏好、不写窗口状态。

用户 README 的配置表要把 `markdown` 列为核心键（与 `outputIntervalSec` 等核心键放在一起说明），
不能写成 QQ 独有的键。

删除的旧键：`connectTimeoutMs`（不再等待连接就绪）、`outboundQuote`（旧实现里是占位，两种取值行为相同）。

## 6. 登录

QQ 机器人的“登录”就是一对长期有效的凭据：在 [QQ 开放平台](https://q.qq.com/) 创建机器人后得到
AppID 和 AppSecret [S27]。用户要做的：

1. 用 QQ 账号登录开放平台并创建机器人 [S40]；个人主体的机器人只能由创建者拉进自己是群主或管理员的群，
   私聊前要在管理端“开发设置”里添加体验用户 [S44]。
2. 确认机器人具有群聊 @ 消息和单聊消息的事件权限（`GROUP_AND_C2C_EVENT`）。官方没有说明它是否对
   新建的机器人默认开放（调研 §3.1）；缺少时表现为日志里反复出现网关断开的告警（关闭码 4013 / 4014）。
3. 群聊还需要群主在手机 QQ 的群成员列表里设置机器人的“允许主动在群聊内发言”和
   “可获取的群聊消息范围”（保持“仅 @机器人 消息”，见 §3.4）[S40][S44]。
4. 把 AppID 和 AppSecret 写进环境变量（§5），然后启动 dsh。

不需要扫码：平台确实提供扫码绑定（调研 §3.3），但它依赖没有公开文档的接口或许可为 UNLICENSED 的
连接器包 [S19][S46]，本 backend 不接入。

`login/` 目录不需要脚本。旧实现的 `login/check.mjs` 只是取一次 access token 来验证凭据，这件事现在由
`imi_backend_start` 的凭据预检完成（§8），结果直接体现在插件能否加载上，不需要一个单独的脚本。

## 7. 平台限制的应对

### 7.1 单条消息长度上限

官方没有公布上限数字，只知道有对应的错误码 `40054007`、`40054018`（调研 §2.5）。取 **4000 个 UTF-16
code unit** 作为分段上限，用共享模块 `segmentText(text, 4000)`，不再写一份分段。这个值比 dsh-im 的
4500 和 SDK 注释里的“约 5000 字符”都保守。如果平台实际上限比它更低，发送会以 `40054007` / `40054018`
失败：这条逻辑消息返回 `false`，核心显示 `[发送失败] 消息未送达。`，日志里有错误码。
分段不识别 Markdown 语法，很长的代码块或表格可能被切到两条消息里。

### 7.2 回复预算

平台的规则（调研 §4）：带 `msg_id` 的被动回复，单聊每条消息 4 次、群聊 5 次（机器人开发者的 QQ 号是
该群群主或管理员时 50 次），有效期 60 分钟；主动消息按机器人、按聊天限频，每个用户或群每天 1000 条，用户可以
关闭主动消息。其中群聊的窗口和次数，代码与官方文档的说法互相冲突（调研 §4.1）。

本 backend 的做法：

- **节奏**：不主动限速。核心串行调用 `send`，每条物理消息一次请求，请求之间没有额外的等待。
- **额度**：被动优先，不本地记账，平台说锚点不可用就改发主动消息（§4.2）。按官方的数字，用户发来
  一条消息之后，本回合的第 5 条（单聊）或第 6 条（群聊）物理消息会先被平台拒绝一次，然后改发主动消息；
  开发者的 QQ 号是该群群主或管理员时可以到第 51 条。
- **超出后**：主动消息也被拒绝时，这条逻辑消息返回 `false`，核心显示 `[发送失败] 消息未送达。`，
  日志里有错误码（`40034100` 频率超限、`40034105` 无主动消息权限等）。本 backend 不重试、不排队、
  不缓存到以后再发。
- **用户文档要写的建议**：一个回合的气泡数越少越不容易撞额度。dsh-imi 默认 `outputIntervalSec = 0`，
  多工具回合可能产生 5–10 条逻辑消息；建议用 `/output-interval <秒>` 聚合输出，或用 `/show-tools ^$ 0`
  隐藏工具卡（`/show-tools` 要带参数才有效）；并提醒用户不要在 QQ 里关闭机器人的主动消息。

### 7.3 Markdown

- 平台用 `msg_type: 2` 渲染 Markdown [S31][S36]。官方的“能力更新说明”写明 2026-04-23 起单聊和群聊的
  自定义 Markdown 对所有机器人开放，无需申请 [S36][S44]；但 `deepseek-harness` 的文档和 SDK 的使用
  指南仍说需要审核权限 [S19][S47]。未认证或个人主体的机器人是否真的可以直接发，**未确认**。
- 因此它缺省为 `false`（核心的默认值）：所有消息以纯文本（`msg_type: 0`）发送，Markdown 标记原样显示。
- `markdown` 是核心配置键，backend 只读它是否为 `true` 来决定是否用 `msg_type: 2` 发送；设为 `true`
  同时改变核心输出的形状（块之间改用分隔线、标记用加粗等）和 QQ 的渲染方式。为 `true` 时每条物理消息
  用 SDK 的 `sendMarkdown` 发送。
- 开启后被拒绝时的处理：平台回答 `40034090`（SDK 使用指南和 dsh-im 都把它当作 Markdown 被拒的信号
  [S47][S24]，但它不在官方错误码表里，含义未确认）→ 这一条改发纯文本，记一条 warn，之后不再发
  Markdown。如果平台用的是别的错误码，表现为每条消息都发送失败（核心显示发送失败，日志有错误码），
  用户把 `markdown` 改回 `false` 即可。
- 已知限制：官方列出的语法不包括表格、行内代码和围栏代码块 [S36]，代码块在 QQ 上的实际显示效果未确认。

## 8. 错误处理

尺度是“让用户知道有异常即可”：记日志、返回 `false`、让插件加载失败，不做重试框架或恢复机制。

| 失败路径 | 行为 |
|---|---|
| `context.logger` 或 `context.input` 缺失 | `start` 抛错，插件加载失败 |
| 配置键的值不合法；环境变量里没有 AppID / AppSecret | `start` 抛错（信息含键名或变量名），插件加载失败 |
| 同一进程第二次 `start` | 抛错 `backend already started` |
| 凭据预检：平台返回业务错误码（如 `100016` AppID 或 AppSecret 不正确、`100007` 机器人状态异常 [S28]） | `start` 抛错，信息含错误码和平台的说明；插件加载失败 |
| 凭据预检：HTTP 4xx（429 除外） | `start` 抛错，信息含状态码；插件加载失败 |
| 凭据预检：网络错误、10 秒超时、非 JSON 响应、HTTP 429 或 5xx | 记 warn“暂时无法连接 QQ 开放平台，将在后台继续尝试”，继续启动 |
| SDK 未安装（延迟导入失败） | `start` 抛错，提示安装依赖；插件加载失败 |
| 网关启动被 SDK 拒绝 | 记 warn，10 秒后重新 `bot.start()`（§3.1）；机器人下架或被封禁（4914 / 4915）同样每 10 秒报一次 |
| 网关断开 | 记 warn，带关闭码；SDK 自动重连。关闭码 4013 / 4014 反复出现说明缺少事件权限（§6 第 2 步） |
| 收到 `GROUP_MESSAGE_CREATE` | 记一次 warn，提示关闭“接收所有消息”（§3.4） |
| 收到的消息缺少发送者、聊天 id 或消息 id | 记 info；消息丢弃 |
| 发送者不在白名单 | 记 info，带发送者 openid；消息丢弃 |
| 发送：平台拒绝、超时、网络错误 | 这条逻辑消息返回 `false`；warn 日志带错误码；核心显示 `[发送失败] 消息未送达。` |
| 发送：被动回复被判定锚点不可用 | 记 warn，改发主动消息（§4.2） |
| 发送：Markdown 被拒 | 记 warn，改发纯文本，之后不再发 Markdown（§7.3） |
| 发送：`stop` 时仍在途 | 立即返回 `false`，不记错误 |
| 固定回执失败或超时 | 记 warn；固定不回滚 |
| `input()` 抛错 | 记 warn（防御性处理） |
| SDK 内部报错（`error` 事件、SDK 日志的 warn / error） | 转记为 warn |

所有日志经 `context.logger`，前缀 `[dsh-imi:backend:qq]`（与其它 backend 一致），不输出 AppSecret 和 access token。

## 9. 测试计划

测试写在 `backends/qq/tests/*.test.ts`，用 `node:test` 与 `node:assert/strict`，不访问真实平台
（README §3）。替身有两个：

- **假机器人**（`tests/helpers.ts`）：实现 §2 的 `QqBot` 接口。`on` 记下处理函数，测试直接调用它们来
  模拟平台事件；`start()` 返回一个直到 signal 被 abort 才结束的 promise（与真实 SDK 一致）；
  `sendText` / `sendMarkdown` 把每次调用的参数记进数组，并按测试的设置返回成功、抛出带 `bizCode` 的
  错误，或永不返回。
- **假 `fetch`**：传给 `verifyCredentials`，模拟 token 接口的各种响应。

runtime 里有两处计时：网关重启延迟（缺省 10 秒）和单次请求的超时（缺省 30 秒）。测试不使用假时钟，
而是把两者调短：`createRuntime` 的 `restartDelayMs` 设为几毫秒，配置里的 `sendTimeoutMs` 设为几十毫秒。
对应 README §6 的每一条：

| README §6 的要求 | 测法 |
|---|---|
| 入站过滤：私聊 | `runtime.test`：发一条 `C2C_MESSAGE_CREATE` → `input` 被调用一次，文本正确 |
| 入站过滤：群里真正 @bot | 发一条 `GROUP_AT_MESSAGE_CREATE` → `input` 被调用；正文是去掉首尾空白后的 `content`，其他用户的 @ 标记保留 |
| 入站过滤：bot 自己的消息 | `author.isBot: true` → 不调用 `input` |
| 入站过滤：非白名单用户 | `allowedUsers: ['u1']`，发送者 `u2` → 不调用 `input`，日志含 `u2` |
| 入站过滤：没有正文的消息；剔除 @bot 后为空 | `content: ''`、`content: '   '`（只有附件或只 @ 了机器人）→ 不调用 `input` |
| 入站过滤：非目标事件 | `kind: 'guild'`、`GROUP_MESSAGE_CREATE` → 不调用 `input`；后者记一条 warn |
| 一次气泡一次 `input`、保持到达顺序 | 连续发三条消息（其中一条带引用和多行正文）→ `input` 被调用三次，顺序与到达一致 |
| 引用拼装 | `inbound.test`：带 `refMsgIdx` 和 `msgElements` 的消息 → 文本以 `> ` 行开头，后接正文；`msgElements` 里有多个元素时取 `message_type` 为 `103` 的那个，没有 103 元素时取第一个；引用里的 @ 不被剔除；引用缺失时只有正文；超长引用被截断且不拆开代理对 |
| 窗口固定：首条有效消息自动固定 | 未固定时发一条消息 → `send` 发往该聊天，且没有回执 |
| 窗口固定：其它聊天的消息不调用 `input` | 固定后再发另一聊天的消息 → `input` 不被调用，也没有任何发送 |
| `/set-window-here` 在任何聊天都能重新固定并发回执 | 固定后在另一聊天发命令 → `sendText` 被调用，目标是命令所在的聊天且带命令的 `msg_id`，文本是 `[窗口] 已固定在此处。`；`input` 不被调用；随后的 `send` 发往新聊天 |
| `/set-window-here` 带参数时不是命令 | 正文 `/set-window-here now`、多行、大写 → 调用 `input`，没有回执 |
| 非白名单用户发 `/set-window-here` | `allowedUsers: ['u1']`，`u2` 发命令 → 没有回执、不调用 `input`，窗口仍未固定（随后 `u1` 的第一条有效消息触发自动固定） |
| 重新固定后被动回复的锚点被清空 | 固定并发过一条有效消息后，再发 `/set-window-here` → 随后的 `send` 不带 `msgId`；新窗口里来了下一条有效输入后，`send` 重新带上它的 `msgId` |
| 回执：发送失败只记日志，不影响固定 | 假机器人的第一次 `sendText` 抛错 → 记 warn；随后的 `send` 仍发往新聊天 |
| 回执：`stop` 时放弃在途的回执 | 回执的 `sendText` 永不返回时调用 `stop()` → `stop()` 立即返回，不记错误 |
| 发送：按调用顺序逐条发送 | 连续两次 `send` → 假机器人记录的调用顺序与内容一致 |
| 发送：超长消息分段后顺序不变、拼接无损 | `send` 一条超过 4000 的多行文本 → 多次 `sendText`，拼接后等于原文，footer 所在的最后一行完整地位于最后一段；`send('')` 和 `send('   ')` 都返回 `true` 且不调用 `sendText` |
| 发送：没有输出点、未 start、已 stop | `index.test`：`send` 在 `start` 之前和 `stop` 之后返回 `false`；`runtime.test`：未固定窗口时返回 `false` |
| 发送：平台失败或超时返回 `false` 且不抛异常 | `sendText` 抛错 → `send` 返回 `false`；`sendText` 永不返回且 `sendTimeoutMs` 很短 → 有限时间内返回 `false` |
| `stop` 之后不再调用 `input`；在途的 `send` 以 `false` 结束 | `sendText` 永不返回时调用 `stop()` → `send` 立即返回 `false`；`stop` 后再发消息 → `input` 不被调用 |
| `send` 的调用栈内不调用 `input` | 用一个会记录“是否正在 `send` 中”的 `input` 替身，`send` 期间没有被调用 |

另外覆盖本设计新增的行为：

- `config.test`：默认值（含 `markdown` 缺省为 `false`，`markdown: true` 解析为 `true`）、缺凭据、非法值
  （报错信息含键名）、未知键被忽略。
- `platform.test`：用假的 `fetch` 测凭据预检——有 `access_token` → 通过；`code` / `err_code` 字段的
  业务错误、HTTP 404 → 抛错且信息含错误码或状态码；网络错误、超时、非 JSON、HTTP 429 / 503 → 不抛；
  错误信息和日志里不出现 AppSecret。超时用例用一个只在请求被中止时才返回的慢速 `fetch`，并通过
  `verifyCredentials` 的 `timeoutMs` 参数把 10 秒的超时调短。
  用假的 `loadSdk` 测 `createQqBot` 传给 SDK 的选项里有 `intents: 1 << 25`、`baseUrl` 和 `tokenBaseUrl`
  都是 `https://api.bot.qq.com`。
- `runtime.test`：`bot.start()` 拒绝后再次被调用（`restartDelayMs` 设为几毫秒）；被动回复带 `msgId`，平台以 `40034128` / `40034005` /
  `304103` 拒绝后同一条改发不带 `msgId` 的主动消息，之后的消息不再带 `msgId`；其它错误码不触发这个
  回退；`markdown: true` 时用 `sendMarkdown`，被以 `40034090` 拒绝后改用 `sendText`，且之后不再调用
  `sendMarkdown`。
- `index.test`：只导出合同的三个函数；缺 `logger` / `input` 的报错信息；读取编译后的 `src/*.js`，
  断言没有对 `@tencent-connect/qqbot-nodejs` 的静态 `import`。

真机验证（手动，不进自动化）：私聊、群聊 @、引用回复、`/set-window-here`、审批的回答；另外发一条
@机器人 出现在正文中间的消息（例如 `你好 @机器人 再见`），确认平台是否剔除所有出现——合同要求剔除
所有出现，官方只示例了前缀 [S33]；如果只剔除了前缀，需要给 backend 补上自己剔除的逻辑。

## 10. 与 README 或合同不一致的地方

没有违反合同的地方。下面三点是机制上的取舍，写明以便审阅：

1. **群聊里 bot 的 mention 由平台剔除**（合同 §5 要求 backend 剔除）。`GROUP_AT_MESSAGE_CREATE` 的
   `content` 已不含 @机器人，本 backend 不再识别和删除 `<@…>` 标记，因为 `mentions[]` 不含机器人
   自身、`is_you` 何时为真也未确认，自己识别并不可靠。代价见 §3.4。
2. **固定回执不与在途的 `send` 串行**。这与 README §4 一致，与旧实现（两者共用一条串行链）不同。
3. **`send` 对空串和纯空白的文本返回 `true`**。没有要发的物理消息，也就没有失败；纯空白如果交给 SDK，
   主动发送会因内容为空而失败，返回 `true` 才能与空串一致。合同没有规定这种情况，核心也不会这样调用
   （空块不进发送链）。

合同 §9 说 `/set-window-here` 的命令消息只能作为固定回执自己的回复对象。本 backend 遵守这一点：
命令消息的 `msg_id` 只用于回执，固定窗口时锚点被清空，之后的核心输出在下一条有效输入到达之前
都以主动消息发送（§3.7、§4.2）。

## 11. 调研中未确认或互相冲突的事项：取舍

| 事项 | 取舍 | 出错时用户如何知道 |
|---|---|---|
| 群聊被动回复的窗口（代码 5 分钟，官方 60 分钟）和次数（5 或 50）[S1][S43] | 不采用任何一个数字，不本地记账；被动优先，平台拒绝即改发主动（§4.2） | 改发主动时记一条 warn，带平台错误码；主动也被拒时核心显示发送失败 |
| 接口域名（官方 `api.bot.qq.com`，代码多用旧域名）[S43][S1] | REST 和 token 都用 `https://api.bot.qq.com`，集中在 `API_BASE` 一处；不提供配置项（官方文档明确，旧域名才是可能停用的那一个） | 该域名不可用时，凭据预检记 warn 并继续，随后网关启动反复失败，每 10 秒一条 warn，信息里带失败原因 |
| 错误码字段名（`err_code` 或 `code`）[S29][S28] | 发送走 SDK，它两个字段都读（已核实（SDK））；凭据预检自己也两个字段都读 | 不受字段名影响；日志里的错误码可能为空，此时仍有平台返回的说明文字 |
| 单条消息长度上限（未公布） | 4000 个 UTF-16 code unit | 超限时平台回答 `40054007` / `40054018`，`send` 返回 `false`，日志带错误码 |
| Markdown 是否需要权限 [S36][S19][S47] | `markdown`（核心键）缺省为 `false`；设为 `true` 时 backend 用 `msg_type: 2` 发送 | 被拒绝（`40034090`）时自动改发纯文本并记 warn；若平台用别的错误码，则每条消息发送失败，日志带错误码 |
| `40034090` 的含义 [S47][S24] | 只把它当作 Markdown 被拒的信号，不当作确定事实 | 同上 |
| `GROUP_AND_C2C_EVENT` 是否默认开放 [S38] | 只订阅这一个 intent | 缺少权限时日志反复出现网关断开的 warn，关闭码 4013 / 4014；README 说明原因 |
| `mentions[]` 与 `is_you` 的含义 [S33] | 不使用；@ 判定只看事件类型 | 不依赖它们，没有对应的出错路径 |
| 去重键是 `msg_id + msg_seq` 还是 `msg_idx` [S33][S35] | 只用消息 `id` 去重 | 本 backend 不拆分或合并气泡，同一条消息的重复推送必然同 `id` |
| `X-Union-Appid` 请求头是否必需 [S4][S29] | 不发送（SDK 不发） | 如果平台要求，所有请求都会失败，日志里有平台错误；届时在 `createQqBot` 之后补一个请求头即可 |
| 平台是否返回 `Retry-After` [S4][S29] | 不读取；HTTP 429 按普通失败处理 | `send` 返回 `false`，日志带 HTTP 状态 |
| 沙箱环境是否可用 [S44] | 不使用 | 无 |
| `user_openid` 与 `member_openid` 是否相同 | 不假设相同；白名单按消息里实际出现的发送者 openid 匹配 | 不匹配的消息被拒绝时，日志里带发送者的 openid |
| 扫码绑定 [S19][S40] | 不支持，凭据从环境变量读取 | 无 |

调研文档原有两处与已安装的 SDK 不符，已按下面两条修订（已核实（SDK））：

- 调研 §2.2 说 SDK 的默认域名是 `api.bot.qq.com` [S47]；已安装的 1.1.0 代码里，默认 REST 域名是
  `https://api.sgroup.qq.com`（`dist/protocol/api/api-client.js`），默认 token 域名是 `https://bots.qq.com`
  （`dist/protocol/api/token.js`），它的使用指南也写的是这两个旧域名。
- 调研没有提到 SDK 默认订阅全部 intent（`FULL_INTENTS`，含频道类事件，见 `dist/protocol/gateway/constants.js`），
  而官方说明未申请的 intent 会导致连接被断开 [S38]，所以必须显式限定为 `1 << 25`。
