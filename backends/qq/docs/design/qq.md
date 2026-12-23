# QQ backend 设计（`backends/qq`）

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 按 [§12](#12-媒体与引用设计2026-12-20-追加) 逐部件发送（文字分段、图片 / 文件上传后各成一条消息、失败原位换成占位文字）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法；真实媒体收发的设计见 §12（2026-12-20 追加，同日实现，偏离见 §12.11），§0～§11 的文字收发路径不变。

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
- 引用回复：被引用消息的文本拼成 `> ` 引用块；被引用消息的图片 / 文件一并下载（§12.5）；
- 固定窗口与 `/set-window-here`（按 README §4）；
- 发送纯文本；可选发送 Markdown（§7.3）；
- 超长消息无损分段；按发送者 openid 的白名单；
- 图片 / 文件的收发（§12）：入站图片整读、文件经核心 `stage` 暂存；出站每个图片 / 文件上传后各成一条消息。

不支持（入口处直接忽略，不报错）：

- 话题 / 线程：QQ 官方机器人没有这个概念 [S8][S9]；
- 语音 / 视频的下载与专用收发：各留一行占位文字（§12.3）；卡片、聊天记录转发：入站只取文字，`ark_data` 与嵌套 `msg_elements` 不展开；
- 频道（guild）消息、按钮等交互事件、机器人被加群 / 删好友等生命周期事件；
- 群聊的“接收所有消息”模式（`GROUP_MESSAGE_CREATE`，见 §3.4）；
- 消息编辑、撤回、单聊流式消息、出站视觉引用（`message_reference`）；
- 扫码绑定（§6）；一个进程多个机器人。

## 2. 模块划分

源码全部是 TypeScript，由根 `tsconfig.build.json` 编译到 `dist/backends/qq/`（README §2）。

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
（媒体接入后 `handle` 变为 async、由到达序链驱动，同步段仍是全部过滤，见 §12.4 / §12.11-3。）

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
7. `input(bubble, quote)`（两参必填、`[]` 为空；媒体接入后为气泡，见 §12.4）。调用本身包在 `try/catch` 里，它返回的 promise 也挂上 `.catch`，两种情况都只记 warn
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
| 5 | `content.trim()` 为空，没有附件，引用也没有内容 | 忽略 |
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

### 4.1 `imi_backend_send(bubble)`
（媒体接入后入参是气泡、逐部件发送；本节描述文字部件的分段与发送，见 §12.6。）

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

- 空数组返回 `true`，不调用 SDK（媒体接入后 `send` 只对 `[]` 返回 `true`，不再特判纯空白，见 §12.11-7）：SDK 的主动发送会拒绝空内容，这样处理才与空串一致。
- 一次调用是一条逻辑消息。用共享模块 `segmentText(text, 4000)` 拆成多条物理消息（§7.1），
  footer 所在的最后一行由分段模块保证落在最后一段。
- 分段按调用顺序逐条发送；任何一条最终失败，这条逻辑消息返回 `false`，后面的分段不再发送。
- `send` 的调用栈内不会调用 `input`。

### 4.2 单条物理消息：`deliverText` + `deliverPassive`
（媒体接入后 `deliver` 拆为 `deliverText(target, replyTo, text, allowMarkdown)` 与 `deliverPassive(target, replyTo, call)`，见 §12.11-1。）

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
| 入站过滤：没有正文的消息；剔除 @bot 后为空 | `content: ''`、`content: '   '`（只有附件或只 @ 了机器人）且没有引用 → 不调用 `input`；只 @ 了机器人但带引用 → `input([], quote)` |
| 入站过滤：非目标事件 | `kind: 'guild'`、`GROUP_MESSAGE_CREATE` → 不调用 `input`；后者记一条 warn |
| 一次气泡一次 `input`、保持到达顺序 | 连续发三条消息（其中一条带引用和多行正文）→ `input` 被调用三次，顺序与到达一致 |
| 引用拼装 | `inbound.test`：带 `refMsgIdx` 和 `msgElements` 的消息 → 文本以 `> ` 行开头，后接正文，只 @ 了机器人时 `input([], quote)`；`msgElements` 里有多个元素时取 `message_type` 为 `103` 的那个，没有 103 元素时取第一个；引用里的 @ 不被剔除；引用缺失时只有正文；超长引用被截断且不拆开代理对 |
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
3. **`send` 对空数组返回 `true`**（媒体接入前也对纯空白返回 `true`，见 §12.11-7）。没有要发的物理消息，也就没有失败；纯空白如果交给 SDK，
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

## 12. 媒体与引用设计（2026-12-20 追加）

> 状态：已实现（2026-12-20）。lead 已定的 6 条列在 §12.1，§12.10 是对语音 / 视频、上传路径与时间预算的最终拍板；
> 实现与本节的差异只在 §12.11 列出的几处。事实依据是
> [研究 §9](../research/qq.md#9-媒体与引用开放平台事实与参考2026-12-20-补查)（下文沿用 `[S50]`–`[S58]` 的编号；
> `SDK` 指已安装的 `@tencent-connect/qqbot-nodejs@1.1.0` 的 `src/`，行号见研究 [S56]）。合同条款：
> [backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；总设计
> [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。组织方式与
> [feishu §13](../../feishu/docs/design/feishu.md#13-媒体与引用设计2026-12-20-追加)、
> [telegram §11](../../telegram/docs/design/telegram.md#11-媒体与引用设计2026-12-20-追加) 对齐，便于对照；
> 本节只写 QQ 特有的部分；§0～§11 描述的文字收发行为不变，结构变化（链、`deliver` 拆分、`send(bubble)`）见 §12.4 / §12.6 / §12.11。

### 12.1 已定（lead 拍板）

1. **一条消息一次 `input`，不合并**；入站 `attachments[]` 按出现顺序映射：`content_type` 以 `image/` 开头 →
   `{ type:'image', data }`（下载 URL 整读；mime 取 `content_type`）；`voice` → 不下载，`asr_refer_text` 非空则一行
   `[语音转写] <转写>`、否则一行 `[语音]`；`video/*` → 不下载，一行 `[视频]`（拍板见 §12.10）；其它 → 下载流 →
   `context.stage(name, stream)` → `{ type:'file', path, name: filename }`。附件 URL 不可下载 → 占位 `[图片: 平台不支持下载]` /
   `[文件 <name>: 平台不支持下载]`。
2. **引用**：沿用现有取被引用内容的方式（`refMsgIdx` + `msg_elements` 里 `message_type: 103` 的元素）；被引用元素的
   `attachments` 同样下载进 quote 气泡（只展开直接被引用的一条）。
3. **出站**：image / file 走 QQ 富媒体（上传拿 `file_info`，再发 `msg_type: 7`）；文字照常；**无 caption 合并**；
   失败原位占位继续、返回 `true`。
4. **整读例外**：平台的二进制直传只接受整体载荷（JSON `file_data`，base64），官方上限 **5 MB**；≥ 5 MB 走分片上传
   （每片 ≤ `block_size`，默认 5 MB，在内存里），整文件不进内存。backends/README §5.2 允许「平台 API 只接受整体载荷时整读，
   须在该 backend 文档注明上限」——本节注明的上限是 **5 MB**（研究 §9.7）。
5. **过滤**（`allowedUsers`、窗口、`/set-window-here` 识别）全部通过后再下载。
6. **不做**：语音 / 视频的下载与专用收发、合并转发展开、卡片、重试、断点、清理。

### 12.2 模块与类型

| 文件 | 改动 |
|---|---|
| `src/inbound.ts` | `QqMessage` 补 `attachments?` 与 `msgElements[].attachments?`；新增 `QqAttachment`、`MediaRef`、`Quote`、`mediaRefs()`；`quotedText()` 改为 `quoteOf()`（返回文字 + 附件引用）；`Parsed` 的 input 分支新增 `attachments: MediaRef[]`，`quote: string` 改为 `quote: Quote \| null`；丢弃条件从 `body === ''` 改为 `body === '' && attachments.length === 0` |
| `src/platform.ts` | `QqBot` 新增 `uploadMedia` / `sendMedia`；`createQqBot` 改为返回包了一层的适配对象（§12.6）；新增 `UPLOAD_MAX_BYTES` |
| `src/runtime.ts` | `Runtime.send(text)` → `send(bubble)`；`createRuntime` 多 `stage` 与 `fetch` 两个注入，以及 `downloadTimeoutMs?` / `uploadTimeoutMs?` 两个测试缝（§12.11）；`handle` 改为 async 并由到达序 Promise 链驱动（§12.4）；`post(target, text, markdown)` 泛化为 `post(call)`，与 `upload` 共用 `bounded(call, ms, what)`；`deliver` 拆成 `deliverPassive` / `deliverText` / `deliverMedia`；新增 `bubbleOf` / `pushText` / `download` / `sendMedia` / `upload`；`stop()` 中止在途下载 |
| `src/index.ts` | `createRuntime({ …, stage })`（`stage` 从 context 取出，缺失已在 start 抛错）；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`，删掉 `bubbleToText` 的 import |
| `backends/shared/src/bubble.ts` | 不变（`mediaPlaceholder(part)` 已导出，`bubble.ts:15-17`） |
| `src/config.ts` | 不变 |

类型（`inbound.ts`）：

```ts
/** 事件 `attachments[]` 的一项（研究 [S54][S56]）。 */
export interface QqAttachment { url?: string; content_type?: string; filename?: string; size?: number; asr_refer_text?: string }
export interface QqMsgElement { message_type?: number; content?: string; attachments?: QqAttachment[] | null }
export interface QqMessage {
  // …现有字段…
  attachments?: QqAttachment[] | null
  msgElements?: QqMsgElement[] | null
}
/** 一条消息里的一个媒体项。`url === null`：image / file 表示平台没给下载地址，按下载失败处理；voice / video 从不下载，只留一行文字（§12.10 拍板 1）。 */
export interface MediaRef { kind: 'image' | 'file' | 'voice' | 'video'; url: string | null; name?: string; mediaType?: string; text?: string /* 仅 voice：平台转写 asr_refer_text，非空时才有 */ }
/** 被引用消息：文字在前（可截断、可为空串），附件引用在后；两者都没有时为 null。 */
export interface Quote { text: string; attachments: MediaRef[] }
export type Parsed =
  | { action: 'ignore'; reason: IgnoreReason; sender?: string }
  | { action: 'command'; chat: Chat; msgId: string }
  | { action: 'input'; chat: Chat; msgId: string; sender: string; text: string; attachments: MediaRef[]; quote: Quote | null }
/** 附件 → 媒体引用：image/* → image；voice → voice；video/* → video；其它 → file。顺序照 attachments[]。 */
export function mediaRefs(attachments: readonly QqAttachment[] | null | undefined): MediaRef[]
/** 被引用元素 → Quote；元素选取规则与今天的 quotedText 相同（§3.5）。 */
export function quoteOf(msg: QqMessage): Quote | null
```

类型（`platform.ts`）：

```ts
/** 所有类型的硬上限（研究 [S50]）；`stat` 超过即占位，不发请求。 */
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024
export interface QqBot {
 // …on / start / stop / sendText / sendMarkdown 不变…
 /** 上传一个本地文件，返回 file_info。SDK 按 5 MB 自动路由：整读 base64 或分片。target 只用 scope / targetId。 */
 uploadMedia(target: QqTarget, fileType: 1 | 4, localPath: string, fileName?: string, onProgress?: () => void): Promise<{ fileInfo: string; ttl: number }>
 /** 发 msg_type: 7 的媒体消息；target.msgId 有值即被动回复。 */
 sendMedia(target: QqTarget, fileInfo: string): Promise<unknown>
}
```

`createRuntime` 的参数多两个注入（`import type { StageFn } from '../../../src/backends.js'`）：`stage: StageFn`、
`fetch?: (url: string, init?: RequestInit) => Promise<Response>`（缺省 `globalThis.fetch`，只用于入站下载）；
另有 `downloadTimeoutMs?` / `uploadTimeoutMs?` 两个可选的测试缝，缺省即下表的常量（不进配置）。

新增常量（`runtime.ts`，与 §7.1 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 单个入站附件「响应头 + 正文流」的总上界（与 telegram / feishu 一致；拍板点 3） |
| `UPLOAD_TIMEOUT_MS` | 300 000 | 单个出站媒体部件**上传**的上界，包住 SDK 的 `uploadMedia`（SDK 自身：二进制直传 120 s、分片 PUT 300 s、`upload_part_finish` 持久重试最长 10 min，研究 §9.6；拍板点 3）；媒体消息本身走 `sendTimeoutMs` |
| `UPLOAD_MAX_BYTES` | 200 MiB | 平台硬上限（图片软限制 20 MB，超过由平台降级为文件卡片，不占位） |

### 12.3 入站：消息形状 → 气泡

`parseInbound` 的第 1～4 步不变（§3.4）；之后改为：

```ts
const body = (typeof msg.content === 'string' ? msg.content : '').trim()
const attachments = mediaRefs(msg.attachments)
const quote = quoteOf(msg)                                                                    // 载荷自带，判空之前先算
if (body === '' && attachments.length === 0 && quote === null) return { action: 'ignore', reason: 'empty' } // 纯卡片提示、只 @ 了机器人且没有引用等
const chat: Chat = { scope, targetId }
if (body === SET_WINDOW_HERE) return { action: 'command', chat, msgId }                     // 带附件也不下载
return { action: 'input', chat, msgId, sender, text: body, attachments, quote }
```

`mediaRefs(attachments)` 逐项、按顺序：

| `content_type` | `url` | → `MediaRef` |
|---|---|---|
| 以 `image/` 开头 | 字符串 | `{ kind:'image', url, mediaType: content_type, name?: filename }` |
| `voice` | — | `{ kind:'voice', url: null, text?: asr_refer_text }`——不下载；气泡里留一行 `[语音转写] <text>`，没有转写则 `[语音]`（§12.10 拍板 1） |
| 以 `video/` 开头 | — | `{ kind:'video', url: null }`——不下载，气泡里留一行 `[视频]`（§12.10 拍板 1） |
| 其它（`file`、缺失、未知） | 字符串 | `{ kind:'file', url, name: filename ?? 'file' }` |
| image / file | 缺失 / 空串 | 同上两种之一但 `url: null`——留给下载阶段按失败占位 |

QQ 把正文放 `content`、附件放 `attachments[]`，**没有交错信息**，所以气泡固定为「文字在前、附件按 `attachments[]` 顺序在后」。
文字在前与 telegram §11.3 的理由相同：`bubble[0]` 是 text 才能让 `/pending add 看看这个` + 图走 `/pending` 的投递路径，
`/status` + 图得到 `[错误] 命令不接受附件。`。

| 消息形状 | `text` | `attachments` | `input` 的气泡 | 备注 |
|---|---|---|---|---|
| 纯文本 | `content` | `[]` | `[text]` | 与今天相同 |
| 私聊纯图片 | `''` | `[image]` | `[image]` | 纯图片是有效输入（合同 §5） |
| 字 + 图 | 字 | `[image]` | `[text, image]` | 文字在前（见上） |
| 纯文件（`content_type: 'file'`） | `''` | `[file]` | `[file]`（`path` 来自 `stage`，`name` 来自 `filename`） | |
| 图 + 文件 | `''` | `[image, file]` | `[image, file]` | 按 `attachments[]` 顺序；各自下载，一个失败只占位该个 |
| 视频（`video/mp4`） | `''` | `[video]` | `[text('[视频]')]` | 不下载，只留占位（§12.10 拍板 1）；也是一次有效输入 |
| 语音 + 字 | 字 | `[voice]` | `[text('字\n[语音]')]` | 语音不下载，只留占位（§12.10 拍板 1） |
| 语音带转写 + 字 | 字 | `[voice(text)]` | `[text('字\n[语音转写] 今天天气不错')]` | 平台给了 `asr_refer_text` 时模型直接看到转写，前缀说明来源 |
| 纯语音 | `''` | `[voice]` | `[text('[语音]')]` / `[text('[语音转写] …')]` | 一次有效输入，模型知道用户发了语音（§12.10 拍板 1） |
| 群里 `@bot` + 图 | 已去 `@` 的 `content` | `[image]` | `[image]` | 事件类型即已寻址，同今天 |
| 附件 `url` 为空 | `''` | `[ref(url:null)]` | `[text('[图片: 平台不支持下载]')]` | 走下载失败同一条路径 |
| 下载失败 / `stage` reject | 字 | `[image]` | `[text('看这个\n[图片: 平台不支持下载]')]` | 占位与相邻文字合并（`pushText`）；原因只进日志 |
| 文字恰为 `/set-window-here`（可带图） | `/set-window-here` | — | 不调 `input` | §3.7 截获，附件不下载 |
| 卡片（`message_type: 3`）/ 聊天记录（102）/ 并行消息（101） | `content` 里的提示文字 | 按上表（有的话） | 与今天相同：只有文字 | `ark_data`、嵌套 `msg_elements` 不展开 |
| 引用一张图 +「这是什么」 | 字 | `[]` | `input([text], [image])` | §12.5 |

### 12.4 入站：到达序链与下载

**到达序 Promise 链。** 今天 `handle` 从入口到 `input()` 之间没有 `await`（§3.2）。下载是异步的，合同 §2 要求「异步处理仍按
到达序调用 `input`」，所以改为 telegram / feishu 同款的链；SDK 的 `emit` 会 `await` 我们的 handler（研究 §9.6），
所以 handler 只入队、立即返回：

```ts
let inboundTail: Promise<void> = Promise.resolve()       // createRuntime 体内建一次
const stopController = new AbortController()              // stop() 时 abort
…
bot.on('message', (...args) => {
  if (stopped) return
  const msg = args[1] as QqMessage
  inboundTail = inboundTail
    .then(() => handle(msg))
    .catch((error) => log.warn(`inbound message failed: ${reasonOf(error)}`))
})
```

链保证一条处理完（含下载、`stage`、`input`）才处理下一条。代价是 media.md §2.1 已接受的：一个大文件的下载会推迟同一 backend
之后的输入（含 `/set-window-here` 与它的回执）。

**`handle`（async）**，第 1～6 步与 §3.3 完全相同且保持同步（在第一个 `await` 之前完成，所以去重、过滤顺序、窗口固定与锚点都不变）：

```ts
async function handle(msg: QqMessage): Promise<void> {
  if (stopped) return
  // 1. 去重  2. parseInbound + logIgnored  3. 命令 → pinWindow + sendReply，return
  // 4. 窗口过滤 / bootstrap  5. anchor = { chat, msgId }                          —— 与 §3.3 相同
  // 6. 全部过滤通过后才下载（合同 §16）；每个附件各自的超时在 download 里建
  const quote = parsed.quote === null ? [] : await bubbleOf(parsed.quote.text, parsed.quote.attachments)
  const bubble = await bubbleOf(parsed.text, parsed.attachments)
  if (stopped) return                                      // stop 之后不再 input；正文或引用至少一个非空由 parseInbound 保证
  callInput(bubble, quote)
}
```

**段 → 气泡**：

```ts
/** 文字（非空时）在前、媒体按序在后；任一媒体失败只让它变成一行占位文字，与前面的文字合并。 */
async function bubbleOf(text: string, refs: readonly MediaRef[]): Promise<Bubble> {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const ref of refs) {
    if (stopped) break
    if (ref.kind === 'voice' || ref.kind === 'video') { pushText(parts, noticeOf(ref)); continue }   // 不下载（§12.10 拍板 1）
    try { parts.push(await download(ref)) }
    catch (error) {
      if (stopped) break                                           // stop 打断的下载不记 warn
      log.warn(`inbound ${ref.kind} download failed (${reasonOf(error)})`)   // 原因只进日志
      pushText(parts, downloadPlaceholder(ref))
    }
  }
  return parts
}
function pushText(parts: BubblePart[], text: string): void {    // 不出现连续 text（合同 §16）
  const last = parts.at(-1)
  if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
  else parts.push({ type: 'text', text })
}
function downloadPlaceholder(ref: MediaRef): string {
  return ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? '未命名'}: 平台不支持下载]`
}
/** 从不下载的附件留下的那一行：语音有平台转写就写转写（前缀说明来源），否则 `[语音]`；视频是 `[视频]`。 */
function noticeOf(ref: MediaRef): string {
  if (ref.kind === 'voice') return ref.text === undefined ? '[语音]' : `[语音转写] ${ref.text}`
  return '[视频]'
}
```

**下载 → 部件**（直接用 `fetch`，不带任何鉴权头——研究 §9.2：两处参考实现都直接 GET）：

```ts
async function download(ref: MediaRef): Promise<BubblePart> {
  if (ref.url === null) throw new Error(`${ref.kind} attachment has no download URL`)
  const url = ref.url.startsWith('//') ? `https:${ref.url}` : ref.url          // dsh-im 的协议相对修补（研究 [S57]）
  const signal = AbortSignal.any([stopController.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)])   // 每个附件各自计时
  const response = await fetch(url, { method: 'GET', signal, redirect: 'follow' })
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`download failed with HTTP ${response.status}`) }
  if (ref.kind === 'image') {
    // 图片整读：字节进内存可接受（media.md §4.1）；不设本地上限，受 DSH 单图上限约束（与 feishu 拍板点 2 同）
    const data = new Uint8Array(await response.arrayBuffer())
    return { type: 'image', data, ...(ref.mediaType === undefined ? {} : { mediaType: ref.mediaType }), ...(ref.name === undefined ? {} : { name: ref.name }) }
  }
  const path = await stage(ref.name ?? 'file', response.body)                  // Web ReadableStream 即 AsyncIterable<Uint8Array>，原样交核心落盘
  return { type: 'file', path, ...(ref.name === undefined ? {} : { name: ref.name }) }
}
```

- **超时覆盖整个正文**：`download` 里把 `AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)` 与 `stopController.signal` 合成后交给 `fetch`；
  超时或 `stop()` 让 `arrayBuffer()` 抛错、或让 `response.body` 流报错 → `stage` 以流错误 reject（合同 §16：核心不留半写文件）
  → `download` 抛 → 占位。每次 `download` 各自建计时器，所以上限是「每个附件 60 s」，不是整条消息。
- `stage` reject（磁盘满、核心已关闭）与平台下载失败同一条路径：占位。
- `stop()`：`stopped = true` → `signalStop()` → `stopController.abort()` → `abort?.abort()` → `bot.stop()`。在途下载随之中止，
  已 `stage` 的文件由核心在 shutdown 时随进程目录删除。`handle` 在 `input` 前再查一次 `stopped`。
- 不按 `size` 预判、不做 host 白名单、不做 Range 分片、不重试。

### 12.5 入站：引用带图

- `quoteOf(msg)`：`refMsgIdx` 为空或 `msgElements` 不是数组 → `null`；取 `message_type === 103` 的元素，没有则取第一个
  （与今天的 `quotedText` 相同，§3.5、研究 [S7]）；`text` = 元素 `content` 经同样的 2000 code unit 截断与换行归一；
  `attachments` = `mediaRefs(element.attachments)`（与正文同一套映射：image / file 下载，voice / video 留一行文字）；
  `text === '' && attachments.length === 0` → `null`。
- quote 气泡 = `bubbleOf(quote.text, quote.attachments)`：引用纯文字 → `[text]`（与今天一致）；引用一张图 → `[image]`；
  引用「字 + 图」→ `[text, image]`；引用文件 → `[file]`；引用里的媒体下载失败 → 一行占位（模型看到 `> [图片: 平台不支持下载]`）。
- 元素没有 `attachments`（被引用消息是纯文字，或平台没给 URL——真机上是否总带，**未确认**，研究 §9.3）→ 只有文字，与今天相同。
- 被引用消息没有可按 id 回读的接口（研究 §9.3），所以被引用内容只来自事件体；不展开嵌套 `msg_elements`、不取 `ark_data`。
- 引用里的媒体是**被引用消息**的内容，不与本条消息的媒体合并；两者各自下载、各占气泡里的部件。先下载 quote 再下载正文。

### 12.6 出站：`send(bubble)` 逐部件

签名改为 `send(bubble: Bubble): Promise<boolean>`；形状检查 `!Array.isArray(bubble)` → `false`，`bubble.length === 0` → `true`
（对应今天的空字符串）。输出点快照与 §4.1 相同。QQ 的 `send` 今天没有总截止时间，只有每次 `post` 的 `sendTimeoutMs`；
媒体沿用同样的「每步有界」：每个文字段 ≤ `sendTimeoutMs`，每个媒体部件 ≤ `UPLOAD_TIMEOUT_MS`（上传）+ `sendTimeoutMs`（媒体消息），总时长自然有界，不另设计时器。

```ts
async send(bubble) {
  if (stopped || !pinned) return false
  if (!Array.isArray(bubble)) return false
  if (bubble.length === 0) return true
  const target: QqTarget = { ...pinned }                              // 开始执行时读取输出点
  for (const part of bubble) {
    if (stopped) return false
    if (part.type === 'text') {
      for (const chunk of segmentText(part.text, MAX_CHUNK_UNITS)) {
        if (stopped) return false
        if (!(await deliverText(target, chunk))) return false       // 被动优先 / Markdown 回退与 §4.2 相同
      }
      continue
    }
    const outcome = await sendMedia(part, target)                   // 'sent' | 'placeholder' | 'gave-up'
    if (outcome === 'gave-up') return false
    if (outcome === 'placeholder' && !(await deliverText(target, mediaPlaceholder(part)))) return false
  }
  return true
}
```

- **不合并**：`msg_type: 7` 的官方请求体没有文字字段（`content` 只对 `msg_type: 0` 有定义，研究 §9.5），所以每个媒体部件各成一条
  物理消息，前后的 text 部件各自按 §7.1 分段发送；`[text, image, text, file]` → `text`、`image`、`text`、`file` 四条，顺序不变。
  气泡以媒体结尾时 footer 是最后一个 text 部件，照常单独发（media.md §5.3）。
- **`post` 泛化与 `bounded`**：`bounded(call, ms, what)` = `race([call, timeout(ms), stoppedPromise])`——到点 reject、`stop()` 时以 `undefined`
  胜出、调用先同步发起所以迟到的失败不会成为未处理拒绝；`post(call)` 与 `upload()` 共用它，`post` 另把失败归一成 `{ ok: false, code }`。
  `deliverPassive(target, replyTo, call)` = §4.2 的 ①（有锚点先被动；`ANCHOR_REJECTED_CODES` 拒绝 → 作废锚点、改发主动），返回
  `{ result, used }`，`used` 是最后一次尝试的路由；`deliverText(target, replyTo, text, allowMarkdown = true)` = `deliverPassive(…, used =>
  markdown ? bot.sendMarkdown(used, text) : bot.sendText(used, text))` + ② Markdown 回退沿 `used` 重发（与 §4.2 的 `post(used, text, false)` 一致）；
  `deliverMedia(target, replyTo, fileInfo)` = `deliverPassive(…, used => bot.sendMedia(used, fileInfo))`，没有 Markdown 分支。固定回执调
  `deliverText(…, allowMarkdown = false)`。
- **媒体消息走同一个发送接口**，所以被动回复的额度（单聊 4 条 / 群 5 或 50 条 / 60 分钟，§7.2）对它同样适用：每个媒体部件占一个
  物理消息名额；上传本身（`/files`）不是发消息，不计入。本 backend 不用 `srv_send_msg: true`（它会占用主动消息频次，研究 §9.4）。

**`sendMedia`**：

```ts
type MediaPart = Extract<BubblePart, { path: string }>                  // 出站的 image / file 部件只有 path 变体
async function sendMedia(part: MediaPart, target: QqTarget): Promise<'sent' | 'placeholder' | 'gave-up'> {
  const replyTo = anchorFor(target)                                    // 锚点属于目标聊天才有；否则主动
  try {
    const { size } = await stat(part.path)                             // node:fs/promises；ENOENT 等直接抛 → 占位，不发请求
    if (size === 0) throw new Error('file is empty')
    if (size > UPLOAD_MAX_BYTES) throw new Error(`file is ${size} bytes, QQ accepts at most ${UPLOAD_MAX_BYTES}`)
    const fileInfo = await upload(part, target)                        // ≤ UPLOAD_TIMEOUT_MS；stop 时抛 'stopped' → 下面的 gave-up
    if (await deliverMedia(target, replyTo, fileInfo)) return 'sent'
    return stopped ? 'gave-up' : 'placeholder'                         // 媒体消息发不出去也占位（backends/README §5.2）；stop 打断的不发占位
  } catch (error) {
    if (stopped) return 'gave-up'                                      // 只有 stop → 整体 false
    log.warn(`send ${part.type} ${part.path} failed (${reasonOf(error)}); sending a placeholder instead`)
    return 'placeholder'
  }
}

/** 上传一次：SDK 按 5 MB 自动路由，不自己写分片协议（§12.10 拍板 2）。 */
async function upload(part: MediaPart, target: QqTarget): Promise<string> {
  const fileType = part.type === 'image' ? 1 : 4
  const name = part.name ?? basename(part.path)
  const uploaded = await bounded(bot.uploadMedia({ scope: target.scope, targetId: target.targetId }, fileType, part.path, name, () => {
    if (stopped) throw new Error('stopped')                             // onProgress 在每片之后被调用：stop 后不再传下一片（研究 §9.6）
  }), UPLOAD_TIMEOUT_MS, 'upload')                                      // 超时 reject；stop 时以 undefined 胜出，SDK 的上传在后台继续
  if (stopped) throw new Error('stopped')
  const fileInfo = uploaded?.fileInfo ?? ''
  if (fileInfo === '') throw new Error('upload returned no file_info')
  return fileInfo
}
```

- **整读上限（backends/README §5.2 整读例外）**：`bot.uploadMedia({ localPath })` 对 `< 5 MB` 的文件整读成 base64 放进 JSON `file_data`
  （二进制直传，官方上限 5 MB [S51]，内存 ≈ 文件 ×4/3）；`≥ 5 MB` 走分片：流式算 md5 / sha1 / md5_10m（读一遍），再逐片读
  `block_size`（默认 5 MB）PUT 到预签名 URL，整文件不进内存（研究 §9.4 / §9.6）。本 backend 不设「整读上限」配置，
  5 MB 由 SDK 的 `LARGE_FILE_THRESHOLD` 决定。
- **大小预检**：`stat.size > UPLOAD_MAX_BYTES`（200 MiB，平台硬上限）或 0 字节 → 占位，不发请求。图片超过软限制 20 MB 时
  平台自己降级为文件卡片（研究 §9.4），本 backend 不拦。
- **文件名**：`part.name ?? basename(path)`；SDK 对 `file_type: 4` 做 `sanitizeFileName`，图片不发 `file_name`（研究 §9.6）。
  不按扩展名改判类型：`image.path` 一律 `file_type: 1`，`.svg` 之类由平台 `850019` 拒绝 → 占位；`file.path` 一律 `file_type: 4`
  （不把图片扩展名的文件升级成图片，media.md §5.2）。
- **超时**：`race(call, UPLOAD_TIMEOUT_MS)` 与 §4.3 的 `post` 同一机制——到点 reject → 占位继续；`stop()` → `stoppedPromise` 胜出 →
  `'gave-up'`。SDK 内置的重试（`POST /files` 3 次、`upload_part_finish` 持久重试最长 10 min、COS PUT 每片 3 次，研究 §9.6）
  不会被取消：超时后它在后台继续，直到完成或自己的超时；`onProgress` 抛错只能截停分片路径（二进制直传没有钩子）。
  这是接受 SDK 的代价（拍板点 2）。
- **上传缓存**：SDK 自带按内容 hash + 聊天的内存缓存（研究 §9.6），同一文件重复发时直接返回旧 `file_info`；本 backend 不感知。
- **`send` 的调用栈内不调用 `input`**：入站只从 `message` 事件 → 链进入（§12.4）。固定回执 `sendReply` 改调 `deliverText`，其余不变。

**`createQqBot` 的适配对象**（§2 说「真实的 `QQBot` 实例在结构上满足 `QqBot`」，新增两个方法后不再成立）：

```ts
const bot = new sdk.QQBot({ …§3.1 的选项不变… })
return {
  on: (event, handler) => bot.on(event, handler),
  start: (signal) => bot.start(signal),
  stop: () => bot.stop(),
  sendText: (target, content) => bot.sendText(target, content),
  sendMarkdown: (target, content) => bot.sendMarkdown(target, content),
  uploadMedia: async (target, fileType, localPath, fileName, onProgress) => {
    const { file_info, ttl } = await bot.uploadMedia({ target: { scope: target.scope, targetId: target.targetId }, fileType, localPath, fileName, srvSendMsg: false, onProgress })
    return { fileInfo: file_info, ttl }
  },
  sendMedia: (target, fileInfo) => bot.mediaApi.sendMediaMessage(target.scope, target.targetId, fileInfo, bot.getCredentials(), { msgId: target.msgId }),
}
```

`mediaApi` 是 SDK 的 public 字段（研究 §9.6）；不传 `content`（无 caption）。SDK 侧只用到的几个方法（`on` / `start` / `stop` /
`sendText` / `sendMarkdown` / `uploadMedia` / `mediaApi.sendMediaMessage` / `getCredentials`）在 `platform.ts` 里写成一个本地的 `SdkBot`
接口，真实的 `QQBot` 在结构上满足它；测试替身不必模仿整个 SDK 类。

### 12.7 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | 附件 `url` 为空 | 不下载，该附件占位 | 模型看到 `[图片: 平台不支持下载]` / `[文件 <name>: 平台不支持下载]` |
| 入站 | 下载非 2xx、网络错误、超过 60 s（响应头或正文） | 占位 + warn（含 HTTP 状态或原因） | 同上 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | 语音（`voice`） | 不下载；平台带 `asr_refer_text` 则气泡里一行 `[语音转写] <转写>`，否则一行 `[语音]`（§12.10 拍板 1） | 模型看到转写或 `[语音]`；纯语音也是一次输入 |
| 入站 | 视频（`video/*`） | 不下载，气泡里一行 `[视频]`（§12.10 拍板 1） | 模型看到 `[视频]`；纯视频也是一次输入 |
| 入站 | 引用的附件下载失败 | quote 里一行占位 | 模型看到 `> [图片: 平台不支持下载]` |
| 入站 | 引用元素没有 `attachments` / 被引用消息已撤回 | quote 只有文字 / `quote` 为 `[]`，不记日志 | 与今天相同 |
| 入站 | `stop` 时在途下载 | abort，不再 `input`，不记 warn | 无 |
| 出站 | `stat` 读不到、0 字节、> 200 MiB | 占位，不发请求 | `[图片 未发送]` / `[文件 <name> 未发送]`；warn |
| 出站 | 上传被平台拒绝（`850019` 格式、`850031` 大小、`850018` 禁言、`40093002` 日额度） | warn（带 code），占位继续，`send` 返回 `true` | 同上 |
| 出站 | 上传超时（300 s）、网络错误、SDK 内部重试耗尽 | 同上 | 同上 |
| 出站 | 上传成功但媒体消息发不出去（`304080` 文件信息无效、`40034004` 转存失败、锚点被拒且主动也被拒） | 占位继续 | 同上 |
| 出站 | 占位文字自身发送失败、任何文字段失败 | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | 被动回复额度用尽 | 媒体消息与文字一样：锚点码 → 改发主动（§4.2） | 同今天 |
| 出站 | `stop` 时在途上传 | `send` 立即 `false`；SDK 的上传在后台继续 | 无 |
| 出站 | `stop` 时在途媒体消息 | `send` 立即 `false`，**不再发占位**（`sendMedia` 返回 `gave-up`） | 无 |

### 12.8 测试清单

**`tests/helpers.ts` 的扩展**（fake 不碰网络；出站用例只读本文件，`stat` 预检用例写 `os.tmpdir()` 临时文件）：

- `SendCall.api` 扩为 `'text' | 'markdown' | 'upload' | 'media'`，新增字段 `fileType?`、`fileName?`、`fileInfo?`、`onProgress?`（`upload` 调用记下
  runtime 传入的片间钩子，供「stop 后钩子抛 `stopped`」用例）。`FakeBot` 新增 `uploadMedia(target, fileType, localPath, fileName?, onProgress?)`
  （记录 `{ scope, targetId }`——断言不带 `msgId`；默认返回 `{ fileInfo: 'file_fake', ttl: 300 }`）与 `sendMedia(target, fileInfo)`（记录 target 与
  `fileInfo`，默认 `{ id: 'sent' }`）；两者都经 `respond` 脚本化（可抛 `apiError(code)` 或永不返回），`apiError(code)` 同形。
- `startRuntime` 多 `stage?: StageFn`、`fetch?: FetchLike`、`downloadTimeoutMs?`、`uploadTimeoutMs?` 注入：默认 fake `stage` 收集
  `{ name, chunks: Uint8Array[] }` 进 `stageCalls`，返回 `/fake/inbound/<n>-<name>`；默认 fake `fetch` 按 `downloads: Record<url, Uint8Array | Response | Error>`
  返回 `Response`（把字节切成两个 chunk，用来证明流式透传），记录每次请求的 URL 与 `signal` 进 `fetchCalls` 供「stop 中止 / 超时」用例断言 `aborted`。
  `Started` 新增 `bubbles: Bubble[]` / `quoteBubbles: Array<Bubble | undefined>` 记录原始气泡（现有 `core` / `quotes` 的文本形式保留，由它们经
  `bubbleToText` 派生）、`nextInput()`（`input` 被调用时 resolve）。
- 下载链多了几层 `await`：`emitMessage` 改为 async（emit 后等一个 `setImmediate`，让链上的 microtask 跑完），现有用例全部改成 `await emitMessage(...)`、
  `send(textBubble(...))`；带计时器的用例（超时、挂起的 fetch）用 `emit` + `waitFor` / `nextInput()`。出站上传用例的文件用 `helpers.ts` 自身路径
  （`stat` 真实、不写磁盘）；0 字节与「超过 200 MiB」用 `os.tmpdir()` 里的文件（空文件 / `truncate` 到 201 MiB 的稀疏文件，测试结束即删）。

| 文件 | 用例 |
|---|---|
| `inbound.test.ts` | §12.3 表逐行：`image/jpeg` + filename → `[{ kind:'image', url, mediaType:'image/jpeg', name }]`；`image/png` 无 filename → 无 `name`；`file` / 缺 `content_type` / 未知类型 → `[{ kind:'file', url, name: filename ?? 'file' }]`；`video/mp4` / `video/quicktime` → `[{ kind:'video', url: null }]`；`voice` → `[{ kind:'voice', url: null }]`，带非空 `asr_refer_text` → 多一个 `text`（trim 过），空白转写不算；`url` 为空 → `{ kind, url: null }`；顺序 = `attachments[]` 顺序；`body === ''` 且有附件（含 voice）→ `'input'`，`attachments` 为空数组 / `null` 且无正文、无引用 → `'empty'`，只 @ 了机器人但带引用 → `'input'` 且 `text: ''`；`/set-window-here` + 图 → `'command'`（不解析附件）；`quoteOf`：103 元素带 attachments → `{ text, attachments }`（image / file / voice 同正文映射），无 103 取第一个，只有文字 → `attachments: []`，都没有 → `null`，2000 截断保留 |
| `runtime.test.ts`（入站） | 私聊图片 → `bubbles[0]` 为 `[{ type:'image', data, mediaType:'image/jpeg', name }]`，`data` 等于 fake 两个 chunk 拼接，`fetchCalls` 记录 URL；私聊文件 → `stageCalls[0]` 有 2 个 chunk、`name` 为 filename、`bubbles[0]` 为 `[{ type:'file', path:'/fake/inbound/1-x.pdf', name }]`，`input` 在 `stage` resolve 之后才调用；字 + 图 → `[text, image]`；字 + 图 + 文件 → `[text, image, file]`；语音 + 字 → `[text('字\n[语音]')]`，纯语音 → `[text('[语音]')]`，带转写 → `[text('字\n[语音转写] 今天天气不错')]` / `[text('[语音转写] 嗯嗯')]`，视频 → `[text('[视频]')]`，都不发请求；`url: null` / 空 `url` → 占位且不请求；图下载 HTTP 500 / fetch 抛错 / `stage` reject / 文件 HTTP 404 → `[text('看这个\n[图片: 平台不支持下载]')]` 且 warn 含原因；纯图下载失败 → `[text('[图片: 平台不支持下载]')]`（仍调用 input）；两张图第二张失败 → `[image, text('[图片: 平台不支持下载]')]`；下载挂起超过 `downloadTimeoutMs`（设短）→ 占位且 signal `aborted`；引用图片 → `quoteBubbles[0]` 为 `[image]`；引用「字 + 文件」→ `[text, file]`；引用图下载失败 → `[text('引用\n[图片: 平台不支持下载]')]`；引用里的语音 → `[text('[语音转写] 好的')]`；引用元素无 attachments → `[text]`；空引用 quote 为 `[]`；到达序：第一条带文件且 fake fetch deferred、第二条纯文本 → `core` 顺序仍是到达序；handler 本身不同步调 `input`；非白名单 / bot 自己 / 其它窗口 / `/set-window-here` + 图 → `fetchCalls` 与 `stageCalls` 为空；`stop` 时在途下载 → `fetchCalls[0].signal.aborted`、不再 `input`、不记 warn |
| `runtime.test.ts`（出站） | `[text, image, text, file]` → 六次调用：`text`、`upload(fileType 1, fileName = basename)`、`media(file_info)`、`text`、`upload(fileType 4, fileName = name)`、`media`，顺序不变；`upload` 的 target 不带 `msgId`，`media` 的 target 带锚点的 `msgId`；`uploadMedia` 抛 `apiError(850031)` → 下一条 `text('[图片 未发送]')` 且 `send` 为 `true`；`sendMedia` 抛 `apiError(304080)` → 占位且 `true`；`sendMedia` 抛 `apiError(40034128)` → 同一条改发不带 `msgId` 的 `media`；`stat` ENOENT → 占位且无 `upload`；0 字节 → 占位；稀疏文件 201 MiB → 占位且无 `upload`；`uploadMedia` 永不返回且 `uploadTimeoutMs` 很短 → 占位继续、`send` 为 `true`；占位文字自身发送失败 → `false`；`markdown: true` 时 `media` 消息不经 `sendMarkdown`；`stop` 中止在途上传 → `send` 立即 `false`、不记 warn，之后 `onProgress()` 被调用时抛 `stopped`；`stop` 中止在途媒体消息 → `send` 立即 `false` 且不发占位；气泡以媒体结尾时 footer 文本单独一条；`send([])` → `true`，`send('x')` / `send(7)` → `false`；现有文字用例全部保留（`await emitMessage` / `textBubble`） |
| `platform.test.ts` | 假 `loadSdk` 返回一个假的 `QQBot` 类（含 `mediaApi.sendMediaMessage` 与 `getCredentials`）：适配对象的 `uploadMedia` 调 `sdk.uploadMedia({ target: { scope, targetId }, fileType, localPath, fileName, srvSendMsg: false, onProgress })` 并把 `file_info` / `ttl` 映射成 `fileInfo` / `ttl`；`sendMedia` 调 `mediaApi.sendMediaMessage(scope, targetId, fileInfo, creds, { msgId })`，不带 `msgId` 时为 `{ msgId: undefined }` |
| `index.test.ts` | 缺 `stage` 抛错（已有）。不直接断言「`createRuntime` 收到 `stage`」：`index.ts` 直接 import `createRuntime`，不 mock 模块观测不到，缺 `stage` 抛错 + 类型已强制（§12.11）；非数组气泡 → `false` 在 `runtime.test.ts` 测 |

真机验证（不入 `node --test`）：私聊发图片 / GIF / PDF / 10 MB 文件 / 100 MB 文件（走分片，顺带验证分片索引约定，研究 §9.4）；
回复一张图问「这是什么」；回复一个文件；群里 `@bot` + 图；发一条语音；模型输出 `![](/tmp/x.png)` 与 `present` 一个 30 MB 文件；
慢链路上传 100 MB 不被超时截断。

### 12.9 不做什么

- 语音 / 视频的下载与专用收发（`file_type` 2 / 3、SILK 转码）、本地语音转写（只透传平台给的 `asr_refer_text`）。
- `srv_send_msg: true`（占主动额度）、URL 上传（需在后台登记域名）、素材管理（Markdown 内嵌图 `qqbot-media://`，调研 §6.4）。
- caption（`msg_type: 7` + `content`，官方未定义）、图文合并。
- 自己实现分片协议（哈希 / PUT / `upload_part_finish` / 合并）、断点续传、进度、重试（SDK 内置的除外）、关闭或定制 SDK 的
  上传缓存与重试策略。
- 入站 host 白名单、按 `size` 预判、Range 分片下载、图片格式 / 尺寸校验（交给核心 / DSH）。
- 合并转发 / 卡片 / 嵌套 `msg_elements` 展开；按 `ref_msg_idx` 回读（平台没有接口）。

### 12.10 拍板结果（lead，2026-12-20）

1. **语音 / 视频附件**：语音（`content_type: 'voice'`）不下载——平台带非空 `asr_refer_text` 则正文里一行 `[语音转写] <转写>`（前缀让模型知道
   这是转写），否则一行 `[语音]`；纯语音也是一次输入。视频（`video/*`）不下载，留一行 `[视频]`（不按文件下载）。
2. **上传路径**：用 SDK 的 `uploadMedia({ localPath })` 自动路由（< 5 MB 整读、≥ 5 MB 分片），接受 SDK 内置重试（最坏分钟级）与
   「超时后后台上传继续」；本 backend 只用 `bounded`（`Promise.race`）包住它。不自己实现分片协议。
3. **媒体的时间预算**：`UPLOAD_TIMEOUT_MS = 300 s` / 媒体部件的上传（媒体消息另计 `sendTimeoutMs`）、`DOWNLOAD_TIMEOUT_MS = 60 s` / 入站附件；
   QQ 的 `send` 没有总截止时间，不设 `MEDIA_BUDGET_MS`。
4. 对齐时追加（实现前）：均匀到达序链（`input` 不再在 SDK handler 内同步调用）；`deliverMedia` 因 `stop` 返回 false 时 `sendMedia`
   返回 `gave-up` 而不是 `placeholder`；抽 `bounded(call, ms, what)`；`MediaRef` 扩 `'video'` 与 voice 的 `text?`；超时常量作为
   `createRuntime` 的测试缝；删「`createRuntime` 收到 `stage`」断言。

### 12.11 实现偏离

与 §12.1～§12.8 的差异，都是实现时为了更简单或更稳而定的：

1. **`post` / `bounded` / `deliverPassive` 的形状**（§12.6 伪码写的是 `post(target, call)` 与两份内联 `race`）：`bounded(call, ms, what)`
   一个函数盖住 `post` 与 `upload`；`post(call)` 不知道 target；`deliverPassive` 返回 `{ result, used }`，让 Markdown 回退沿最后一次
   尝试的路由重发（锚点被拒后直接主动，不再多一次被拒的被动请求——与 §4.2 原 `deliver` 的 `post(used, text, false)` 一致）。
   `deliverText` 多一个 `allowMarkdown = true`，固定回执传 `false`（§3.7「回执固定以纯文本发送」）。
2. **`sendMedia` 在 `stop` 之后不发占位**：`deliverMedia` 返回 false 且 `stopped` → `'gave-up'`。否则 `send` 会接着 `deliverText(占位)`，
   而 `post` 是先发起 `bot.sendText` 再 race，stop 后可能真发出一条 `[图片 未发送]`。
3. **到达序链对纯文本消息也生效**：`input` 晚几个 microtask、不再在 SDK 的 `message` handler 内同步调用；去重、过滤、窗口固定、锚点
   仍在 `handle` 的第一个 `await` 之前完成，顺序不变。测试侧 `emitMessage` 改为 async（emit 后等一个 `setImmediate`），现有用例改成
   `await emitMessage(...)` 与 `send(textBubble(...))`。
4. **`MediaRef`**：`kind` 多一个 `'video'`，voice 多一个 `text?`（§12.10 拍板 1）；`noticeOf` 把 `[语音转写] …` / `[语音]` / `[视频]` 三种
   文字放在一处。
5. **`createRuntime` 多 `downloadTimeoutMs?` / `uploadTimeoutMs?` 两个可选测试缝**，缺省即 §12.2 的常量，不进配置。
6. **`MediaPart = Extract<BubblePart, { path: string }>`**：§12.6 写的 `Exclude<BubblePart, { type: 'text' }>` 会把入站的 `image.data` 变体
   也算进来，`part.path` 过不了类型检查。
7. **不再特判「纯空白 text」**：§4.1 的 `text.trim() === ''` → `true` 只对应 `bubble.length === 0` → `true`（循环自然为空）；
   核心不会产出纯空白 text 部件（空块不进发送链），不为它加分支。
8. **测试替身**：`SendCall` 多记 `fileName` / `onProgress`；默认假 `fetch` 把字节切成两个 chunk 并把每次请求的 `signal` 记进 `fetchCalls`；
   0 字节与 201 MiB 的 `stat` 预检用 `os.tmpdir()` 里的真实文件（空文件 / 稀疏文件，测试结束即删）——这是测试唯一的磁盘写入，运行时仍然零写盘。
9. **`index.test` 不直接断言「`createRuntime` 收到 `stage`」**（§12.8）：`index.ts` 直接 import `createRuntime`，不 mock 模块观测不到；
   缺 `stage` 抛错已有用例，类型也强制传。

测试数字：`node --import tsx/esm --test backends/qq/tests/*.test.ts` → 92 通过（`inbound` 14、`platform` 10、`runtime` 58、`index` 5、`config` 5）。
