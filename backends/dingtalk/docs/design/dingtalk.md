# dingtalk backend 设计

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 逐部件发送（文字走 sessionWebhook，图片 / 文件走服务端 API）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法；图片 / 文件收发与引用带图的实现见 [§13](#13-媒体与引用设计2026-12-20-追加)（已实现，与伪码的出入记在 §13.11），事实依据在[研究 §9](../research/dingtalk.md#9-媒体与引用开放平台事实与参考2026-12-20-补查)。

> 状态：设计稿第 2 版，已按审核意见修订（删除 `botName` 配置键、统一 Webhook 缺失的处理、连接循环挂 catch、
> 补全 SDK 的 console 输出、补子域用例、压缩篇幅）；实现与测试另起。凭据环境变量改名与群聊里剔除 @机器人 的变更见
> [`dingtalk-env-credentials.md`](dingtalk-env-credentials.md)，本文的相关章节已按它同步。依据：[backend 合同](../../../../docs/design/backend-contract.md)、
> [backends/README.md](../../../README.md)、[平台调研](../research/dingtalk.md)（引用记号 `[S n]` 沿用调研文档）。
> 文中标「SDK 源码」的事实来自本仓库已安装的 `dingtalk-stream@2.1.4`（`node_modules/dingtalk-stream/dist/client.mjs`、
> `constants.mjs`）；标「Python SDK」的事实来自官方
> [`chatbot.py`](https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-python/main/dingtalk_stream/chatbot.py)
> （2026-12-17 读取）。平台事实以调研文档为准。

## 0. 关键取舍

用官方 SDK 建立连接、重连自己写（§2）；出站只走 `sessionWebhook`，不带 access token（§5.2）；发送不限速、
不重试（§5.3）；`markdown: true` 时按钉钉的 Markdown 类型发送，正文不改写（§8.3）；`start` 不等待连接（§4.1）。
理由都写在对应的章节里。
## 1. 目标与范围

支持：

- **私聊**（`conversationType` 为 `1`）：用户发给机器人的全部文本消息。
- **群聊**（`conversationType` 为 `2`）：只有平台字段 `isInAtList === true` 的消息（§4.3）。
- **引用 / 回复**：回调里带有被引用消息的内容时，拼成 `> ` 引用块；字段是钉钉未公开的运行时字段，不存在时只送正文（§4.4）。
- **`/set-window-here`**：任何聊天里发来的命令都能固定或重新固定窗口，并发回执；但群聊消息必须 @机器人，
  而剔除 `@机器人` 文本依赖可选的环境变量 `DSH_IMI_DINGTALK_USER_NAME`（§4.3）：设置了它，群里的 `@机器人 /set-window-here`
  会被识别成命令；未设置时，命令能否在群聊里被识别取决于平台是否把名称留在正文里，用户 README 推荐在私聊里发送。
- **Markdown**：核心配置 `markdown: true` 时按 Markdown 类型发送（§8.3）。

不支持（写进用户 README 的「限制」）：

- 入站的视频（忽略，不调用 `input`）；语音只取钉钉的识别文本（`[语音转写] …`），不下载语音本身；图片 / 富文本 / 文件进入输入（§13）。
- 互动卡片、卡片回调、流式更新、消息编辑与撤回、表情回应。
- 出站时 @ 用户、「出站引用」（回复最后一条输入）。
- 话题：钉钉的机器人回调里没有话题维度。
- 命令联想 / 补全、多账号。
- 持久化：固定窗口与去重集合只在内存里，进程重启即丢。

## 2. 接入：官方 SDK，延迟导入

**选择**：用 `new DWClient(...)` 建立 Stream 连接、接收机器人回调，不用内置 `WebSocket` 自己实现协议。

理由：

- 自己实现要写网关地址发现、`SYSTEM` 帧的 `ping` 应答、回调 ACK 帧、连接保活与重连，这些帧格式只在 SDK 源码里
  [S33]；而重连照样要自己写（见下表），自己实现并不省事，还要独自承担协议写错的风险。
- SDK 已是仓库依赖，不需要新增任何包；它只做连接这一件事，backend 要绕开的只有下表几处，每处一两行代码。

从 SDK 源码（2.1.4）确认、设计依赖的行为：

| SDK 行为 | backend 的应对 |
|---|---|
| `connect()` 在构造出 WebSocket 后立刻 resolve，早于 socket 打开；`connected` 只在 `open` 事件里置为 `true` | 以轮询 `client.connected === true` 为准 |
| `autoReconnect` 默认开启：socket 关闭后 1 秒重连，但重连的 `connect()` 失败时没有 `catch`（未处理的 rejection 会让进程退出），失败后也不再重试；服务端发来 `SYSTEM` 帧的 `disconnect` 时只把 `connected` 置为 `false`，socket 不关闭，不会触发重连 | 传 `autoReconnect: false`，重连由 §4.1 的循环负责 |
| `getEndpoint()` 用的 axios 请求没有超时，`connect()` 无法取消 | 每次尝试都限时；超时就丢弃这个 client，下一次尝试用新的 client（§4.1） |
| `debug: true` 时 `getEndpoint()` 会把含 `clientSecret` 的配置打印到控制台 | 固定传 `debug: false` |
| 收到 `CALLBACK` 帧只触发监听器，不自动 ACK；`socketCallBackResponse(messageId, result)` 才发送 ACK | 回调里先 ACK，再处理（§4.1） |
| `registerCallbackListener(topic, cb)` 把订阅写进配置，随 `connect()` 一次性上报 | 先注册监听器，再 `connect()` |
| 自己用 `console` 打印日志，没有可注入的 logger：连接成功时 `connect success`（info）、断开时 `Disconnecting.`（info）、socket 出错时 `ERROR <错误>`（warn）、心跳超时时 `TERMINATE SOCKET …`（error） | 不处理；用户 README 把这几种列全。`debug: false` 时它们不含凭据 |

模块顶层不出现对 SDK 的静态 import。`runtime.ts` 不认识 SDK，只接收一个满足下述形状的对象，测试传入 fake：

```ts
interface StreamClient {
  connected: boolean
  registerCallbackListener(topic: string, listener: (message: unknown) => void): unknown
  connect(): Promise<void>
  disconnect(): void
  socketCallBackResponse(messageId: string, result: unknown): void
}
interface StreamSdk { DWClient: new (options: StreamClientOptions) => StreamClient; TOPIC_ROBOT: string }
```

## 3. 模块划分

```text
backends/dingtalk/
├─ src/
│  ├─ index.ts      合同导出：三个函数；校验 context、解析配置、延迟导入 SDK、持有唯一的 runtime
│  ├─ config.ts     配置解析：校验 backend 键、从环境变量读凭据与机器人名称
│  ├─ inbound.ts    纯函数：回调载荷的过滤与加工（会话类型、@ 判定、剔除 @名字、引用块）
│  ├─ outbound.ts   纯函数：出站请求体、分段上限、Webhook 地址校验、发送结果的分类
│  ├─ api.ts        钉钉服务端 API 的纯 HTTP 层：token 缓存、下载地址、下载、multipart 上传、接口方式发送（§13）
│  ├─ util.ts       共用的小工具：非空字符串、对象判断、错误原因
│  └─ runtime.ts    有状态部分：连接循环、回调处理、白名单、去重、固定窗口、入站媒体下载、逐部件发送、回执、停止
├─ login/
│  └─ check.ts      凭据检查脚本（编译为 check.js）
└─ tests/
   ├─ helpers.ts    fake SDK、fake fetch、回调载荷构造器
   ├─ inbound.test.ts / outbound.test.ts / api.test.ts / config.test.ts / login-check.test.ts
   ├─ runtime.test.ts / runtime-media.test.ts
   └─ index.test.ts
```

| 文件 | 职责 | 导出 |
|---|---|---|
| `index.ts` | `imi_backend_start`：校验 `context.logger` / `context.input` / `context.stage`（缺则抛错）→ 拒绝二次启动 → `parseConfig` → `await import('dingtalk-stream')`（失败则抛出带安装提示的错误）→ `createRuntime(...)` → `runtime.start()`；任何一步失败都不留下 runtime。`imi_backend_stop`：清空实例并调用 `stop()`。`imi_backend_send`：没有实例时返回 `false`，否则原样转给 `runtime.send(bubble)` | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send`（仅此三个） |
| `config.ts` | 读取 §6 的全部键与环境变量；非法值抛出带键名或变量名的错误，错误信息不含凭据的值 | `parseConfig(raw, env)`、`DEFAULT_CLIENT_ID_ENV`、`DEFAULT_CLIENT_SECRET_ENV`、`USER_NAME_ENV`、`type BackendConfig` |
| `inbound.ts` | `parseInbound(message, botName)`：按平台规则过滤回调载荷并产出一条入站消息（正文 + 媒体引用 + 引用快照，§13.3 / §13.5），设置了机器人名称（`botName` 非 `null`）时先剔除群聊正文里的 `@名字`；`stripBotMention(text, botName)`：剔除规则本身；`parseContent` / `downloadCodeOf` / `mediaOf` / `quoteOf`：消息形状 → `MediaRef[]` / `Quote` | `parseInbound`、`stripBotMention`、`parseContent`、`downloadCodeOf`、`mediaOf`、`quoteOf`、`QUOTE_MAX`、`VOICE_TRANSCRIPT_PREFIX`、`type Inbound`、`type MediaRef`、`type Quote` |
| `outbound.ts` | `messageBody(chunk, markdown)`：生成 `msgtype` 与正文；`normalizeWebhook(url)`：校验并规范化 Webhook 地址（缺失也在这里拒绝）；`classifyResponse(status, body)`：把平台响应归为成功或带原因的失败；`CHUNK_MAX`；媒体相关（§13.6）：`robotMessageBody`、`classifyRobotSend`、`imageContentType`、`fileTypeOf` 与常量 `API_TIMEOUT_MS` / `DOWNLOAD_TIMEOUT_MS` / `MEDIA_BUDGET_MS` / `IMAGE_MAX_BYTES` / `FILE_MAX_BYTES` | 同左 |
| `util.ts` | 各模块共用的小工具与平台常量 | `isRecord`、`nonEmpty`、`numOf`、`prop`、`reasonOf`、`TOPIC_ROBOT` |
| `runtime.ts` | `createRuntime({ config, logger, input, stage, sdk, fetchImpl })` → `{ start, stop, send }`。连接循环、白名单过滤、可被 `stop` 中断的等待、入站媒体在到达序链上的下载、逐部件发送都在这里。不导入 SDK，也不直接使用全局 `fetch`；磁盘只读（出站上传的 `stat` / `createReadStream`） | `createRuntime`、`type Runtime`、`type Input`、`type Logger`、SDK 的结构类型 |
| `api.ts` | 钉钉服务端 API 的纯 HTTP 层（§13.2）：access token（唯一的状态：一个内存缓存）、下载地址、下载 GET、multipart 流式上传、接口方式发送；`timedSignal` 是可被假时钟推进的超时信号。无日志、无磁盘；错误一律抛 `ApiError` | `createApi`、`ApiError`、`timedSignal`、`type DingtalkApi` |

不建的抽象：没有事件系统或状态机，连接、入站、发送都是顺序代码；`runtime.ts` 直接构造 SDK 的 client，
sessionWebhook 直接调 `fetch`，服务端 API 的五个端点集中在 `api.ts`（§13 追加，token 缓存放在那里）。
旧版的 `src/*.mjs` 在实现阶段整体替换。

## 4. 入站数据流

### 4.1 连接与回调

`runtime.start()` 只做同步的事：标记为运行中，然后以 `void` 启动 `connectionLoop()`，不等待它：

```ts
async function connectionLoop(): Promise<void> {
  let failures = 0
  while (!stopped) {
    let client: StreamClient | undefined
    try {
      client = new sdk.DWClient({ clientId, clientSecret, autoReconnect: false, keepAlive: true, debug: false })
      current = client
      client.registerCallbackListener(sdk.TOPIC_ROBOT, (message) => onCallback(client, message))
      let failure: unknown = undefined                                 // connect() 的 rejection
      const deadline = now() + connectTimeoutMs
      client.connect().then(
        () => { if (client !== current) client.disconnect() },          // 被放弃的尝试迟到的 socket：关掉
        (error) => { failure = error },
      )
      await waitUntil(deadline, () => client.connected || failure !== undefined)   // 每 POLL_MS 轮询一次
      if (failure !== undefined) throw failure
      failures = 0
      logger.info(`${TAG} 钉钉 Stream 已连接`)
      await waitUntil(Infinity, () => !client.connected)                // 断线、服务端要求断开、stop 都在这里结束
      if (!stopped) logger.warn(`${TAG} 钉钉 Stream 连接断开，1 秒后重连`)
    } catch (error) {
      if (!stopped) logger.warn(`${TAG} 钉钉 Stream 连接失败：${connectReason(error)}；${delayOf(failures)} 毫秒后重试`)
    }
    if (client !== undefined && current === client) current = null
    client?.disconnect()                                               // 清理本次的 socket（可能还不存在）
    if (stopped) break
    await sleep(delayOf(failures))                                     // 可被 stop 中断
    failures += 1
  }
}
```

- 循环以 `void connectionLoop().catch((error) => logger.warn(...))` 启动：`try` 之外的 `disconnect()`、`sleep()`
  一旦抛出，也只记一条 warn，不会成为让进程退出的未处理 rejection。
- 构造 client、注册监听器、调用 `connect()` 都在 `try` 里：这一段的异常按连接失败处理，记日志后重试。
- `waitUntil(deadline, predicate)` 每 `POLL_MS`（500 毫秒）检查一次；超过 deadline 抛超时错误，`stop` 时抛停止错误。
  它只读 SDK 公开的 `connected` 字段，不碰 SDK 内部的 socket。
- **每次尝试用一个新的 client**。SDK 的 `connect()` 取消不了：超时的那次以后才拿到 socket 时，我们只看 `current`，
  不会把它当成有效连接；它的监听器在 `onCallback` 里被忽略，socket 由上面挂的 `disconnect()` 关闭。这样不需要跟踪
  「在途的 connect」。
- 重试间隔 `RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]`，之后固定 30 秒；连接成功过一次就从头开始。
  连接失败**一律重试**，不区分是不是凭据错误：网关对错误凭据返回什么形态没有来源，凭据只能在启动时由环境变量给出，
  进程内改不了，用户修正后本来就要重启 dsh；持续出现的 `连接失败：HTTP 401` 日志足以让人发现问题。
- `keepAlive: true`：SDK 每 8 秒发一次 WebSocket ping，收不到 pong 就断开 socket，半开的连接因此会被发现（SDK 源码）。
- `connectReason(error)` 只取 HTTP 状态码或错误对象的 `code` / `name`（限安全字符），不读 `message`：
  SDK 的连接错误来自 axios，不把原始错误对象写进日志。
- `sleep` 与 `waitUntil` 在 `stop` 时立即结束，循环随之退出。

`onCallback(client, message)` 在 SDK 的事件监听器里同步执行，整段包在 `try/catch` 里，任何异常只记一条 warn：

1. `stopped` 或 `client !== current`：直接返回（被放弃的 client 迟到的回调）。
2. ACK：`client.socketCallBackResponse(message.headers.messageId, { success: true })`，与参考实现相同 [S9]。
   SDK 注释说明服务端收不到响应会重推（约 60 秒，未经官方文档确认），所以 ACK 在最前面。
3. `data` 是 JSON 字符串就 `JSON.parse`，是对象就直接用；其它情况返回。解析失败也返回（ACK 已发）。
4. `data.errorMessage` 是非空字符串：记一条 warn「钉钉返回错误信息：…」并返回。用量超限时回调没有正文、只带这个
   字段 [S20][S26]，记下来管理员才知道原因。
5. `data.msgId` 存在且已经见过：返回。去重集合只在内存里，保留最近 1000 个 `msgId`（`Set` + 超出时删最旧的），
   用来兜住 ACK 丢失后的重推；进程重启后集合为空，那时窗口也未固定，重推的消息成为第一条输入，可以接受。
6. `inbound = parseInbound(data, config.botName)`；为 `null` 就返回。群聊正文里的 `@名字` 在这一步剔除（§4.3）。
7. `allowedUsers` 非空且不包含 `inbound.senderId`（消息没有发送者 id 时同样算）：记一条 info 并带上发送者 id，然后返回。
   `senderStaffId` 没有别的途径可以查到，管理员靠这条日志填写名单。
8. `webhook = normalizeWebhook(inbound.webhook)`；`sessionWebhook` 缺失或不是可信地址时它返回 `null`，记一条 warn 并返回。
   缺失与不可信只在这一处处理。
9. `dispatch(inbound, webhook)`。

整个过程没有 `await`：从收到回调到调用 `input` 是同步的，SDK 按帧的顺序触发监听器，所以 `input` 的调用顺序就是消息
到达顺序，`stop()` 也不可能插在两者之间。

### 4.2 过滤与加工（`parseInbound`，纯函数）

按顺序，任一不满足即返回 `null`：

1. `message` 是对象；`conversationType` 转成字符串后是 `1` 或 `2`（取值可能是字符串或数字）。
2. 群聊要求 `isInAtList === true`（§4.3）。
3. `msgtype` ∈ {`text`, `picture`, `richText`, `file`, `audio`}（§13.3）；`text` 时 `text.content` 须是字符串。
4. 发送者 id = `senderStaffId`，缺失时用 `senderId`（都是去首尾空白后的非空字符串）。`senderId` 等于 `chatbotUserId`
   的消息是机器人自己发的，丢弃。
5. 群聊且设置了机器人名称（`botName` 非 `null`）时，先从正文里剔除所有命中的 `@名字`（§4.3）；然后去掉首尾空白，
   结果为空、没有媒体且引用也没有内容就丢弃（只 @ 不说话、只发表情）；引用有内容时正文为空照常交给核心。
6. `conversationId` 是非空字符串：它是窗口的身份，没有它就无法归属窗口。

产出 `Inbound = { conversationId, senderId, body, quote, webhook, expiresAt }`。`senderId` 是第 4 步得到的发送者 id，
两个 id 都没有时为 `null`，白名单检查在 `onCallback` 里做（§4.1）。`webhook` 是回调里的 `sessionWebhook` 原值（可能是
空串），由 `normalizeWebhook` 校验。`expiresAt` 取自 `sessionWebhookExpiredTime`（毫秒时间戳），是数字或数字字符串就
转成数字，否则为 `null`（未知）。`body` 是按第 5 步处理后的正文，`quote` 是引用块（没有引用时为空串），交给核心的
文本是 `quote + body`。

不在入站检查 Webhook 是否已过期：本机时钟偏差可能造成误判，过期检查放在发送前（§5.1），结果只是 `send` 返回 `false`。

### 4.3 群聊里 @机器人 的判定与剔除

**判定**：`conversationType` 为 `2` 且 `isInAtList === true`。这是官方字段 [S19][S20]，也是参考实现用的字段 [S11]。
不扫描正文里的 `@` 字样，也不使用 `atUsers`（它在 Stream 模式下是否带 `staffId` 未确认，而且它说明的是「被 @ 的人」，
不是「是否 @ 了机器人」）。`@所有人` 时 `isInAtList` 的取值没有来源；如果平台把它置为 `true`，机器人会响应。

**剔除**：回调的字段里没有机器人自己的名字 [S19][S20]，所以名称由可选的环境变量 `DSH_IMI_DINGTALK_USER_NAME` 给出
（§6），它没有对应的配置键。设置了名称时，只在群聊里执行，规则如下（变更设计见
[`dingtalk-env-credentials.md`](dingtalk-env-credentials.md) §3）：按字面匹配 `@名字`，大小写敏感；`@名字` 的前面不能
紧跟字母、数字、汉字或下划线，后面必须是文本结尾或空白字符；删除所有命中的片段，保留其他人的 @，再去掉正文首尾的
空白；剔除后正文为空、没有媒体且没有引用的消息丢弃（§4.2 第 5 步）。未设置、留空或名称与实际不一致时不剔除任何 `@` 文本，只去掉首尾空白：
名称没有任何途径可以校验，写错只是不剔除，启动和运行不受影响。引用块里的内容不做剔除。参考实现不剔除 [S11]。
群聊 @机器人 时 `text.content` 的实际形态没有来源（官方样例在抓取时被截断）：如果平台把 `@机器人名称` 留在正文里而
名称没有设置或不一致，它会进入模型看到的文本，紧跟在 @ 后面的 `/set-window-here` 也不会被识别成命令。
§11 的真机验证第 1 项用来确认这一点。

### 4.4 引用拼装

官方文档的回调字段表里没有引用相关字段。参考实现依赖两个运行时字段：`text.isReplyMsg === true` 表示引用回复，
`text.repliedMsg` 是被引用消息的快照 [S11]。本设计按这两个字段处理，**字段不存在就当没有引用**：

- `text.isReplyMsg === true` 且 `text.repliedMsg.content` 存在时才尝试；`content` 可能是对象、JSON 字符串或普通字符串
  （参考实现的测试夹具显示：私聊是对象，群聊是 JSON 字符串），先归一化成对象或普通字符串。
- 取文本的顺序：`content.text`（字符串）→ `content.richText` 数组里每个条目的 `text` 或 `text.content` 字符串 →
  都没有就没有引用块。不下载附件，不调用任何接口去读取被引用的消息。
- `quoteBlock`：换行统一为 `\n`，超过 2000 个 UTF-16 单元截断（不拆开代理对）并加 `…`，去掉末尾空行，每行前面加
  `> `，末尾补一个换行。
- 交给核心的文本是 `quote + body`；引用块里的内容不做任何处理；用户手打的 `> ` 开头的行属于正文。

### 4.5 窗口固定与 `/set-window-here`（`dispatch`，同步）

窗口身份就是 `conversationId`（私聊和群聊都是）。每个窗口带一个回复目标 `{ webhook, expiresAt }`，来自该窗口里
最新一条被接受的消息。

```ts
function dispatch(inbound: Inbound, webhook: string): void {
  if (stopped) return
  const target = { webhook, expiresAt: inbound.expiresAt }
  if (inbound.body === '/set-window-here') {              // 剔除 @名字（仅设置了名称时）并去掉首尾空白之后、拼引用之前的正文
    pin = { conversationId: inbound.conversationId, target }
    void sendReceipt(target)
    return                                                // 不调用 input
  }
  if (pin !== null && pin.conversationId !== inbound.conversationId) return   // 其它聊天：静默忽略
  if (pin === null) pin = { conversationId: inbound.conversationId, target }  // 首条有效输入自动固定，不发回执
  pin.target = target                                     // 每条被接受的消息都刷新回复目标
  void input(inbound.quote + inbound.body)
}
```

- 命令在 `allowedUsers` 过滤之后识别，不在白名单的用户发的命令同样被忽略；群里的命令也需要 @机器人（否则在
  `parseInbound` 就被过滤）。`parseInbound` 先剔除 `@机器人` 文本（仅当设置了名称，§4.3），`dispatch` 再识别命令，
  所以设置了名称时群里的 `@机器人 /set-window-here` 会被识别；未设置时只有正文本身恰好是命令才被识别。
- 带参数、多余文字、换行的都不是命令，原样交给 `input`；引用另一条消息、正文恰好是命令的也算命令。
- 普通输入从不移动固定窗口；只有自动固定和命令两处写入 `pin`。固定之后，其它聊天的消息不调用 `input`、不回复、
  不刷新回复目标。
- `input` 返回的 Promise 挂一个 `catch`（合同保证它不 reject，这只是以防万一）。

## 5. 出站数据流

### 5.1 `send` 的主干

```ts
async function send(text: string): Promise<boolean> {
  if (stopped || pin === null) return false               // 未 start、已 stop、没有输出点
  if (typeof text !== 'string') return false
  const target = pin.target                               // 只在开始时读取一次
  const deadline = now() + sendTimeoutMs                  // 一条逻辑消息的总预算
  for (const chunk of segmentText(text, CHUNK_MAX)) {
    if (stopped) return false
    if (target.expiresAt !== null && target.expiresAt <= now()) {
      logger.warn(`${TAG} 会话 Webhook 已过期，消息未发送；在窗口里发一条新消息即可恢复`)
      return false
    }
    const result = await post(target.webhook, messageBody(chunk, markdown), deadline)
    if (result !== 'ok') { logger.warn(`${TAG} 发送失败：${result}`); return false }
  }
  return true
}
```

- 输出点在 `send` 开始时同步读取：重新固定之后，在途的 `send` 仍发往旧窗口，之后的 `send` 发往新窗口。
- 分段用共享模块 `backends/shared/src/segment.ts` 的 `segmentText(text, CHUNK_MAX)`，按 UTF-16 单元计（§8.1）。
- 空字符串分段后是空数组，一条都不发，返回 `true`。核心在 `send` 返回 `false` 时会补发 `[发送失败] 消息未送达。`，
  把「没东西可发」报成失败会误导用户。
- `send` 的调用栈内不调用 `input`：入站只从 `onCallback` 这一条路径进入。

### 5.2 回复途径：`sessionWebhook`

两条途径里选择入站回调带的 `sessionWebhook`，不使用主动发送接口：

| | `sessionWebhook`（选择） | 主动发送接口 |
|---|---|---|
| 凭据与请求 | 地址里的 `session` 参数就是凭据；私聊与群聊是同一个 POST | 需要 access token；`robotCode`、群聊的 `openConversationId`、单聊的 `userId` 是否能直接从回调拿到都未确认 [S29]；私聊与群聊是两个接口 |
| 权限 | 无 | 需要申请「企业内机器人发消息权限」[S29] |
| 时效 | 会过期 | 不过期 |

参考实现在 Webhook 被拒后降级到主动发送 [S11]，本设计不做：那样要把两条途径的全部假设都带上，而它只在 Webhook
过期这一种情况下有用。

**凭据与时效的处理**：

- Client ID / Client Secret 只用于 Stream 连接（§4.1），运行中不会过期。被网关拒绝时按连接失败重试并记日志；
  修正凭据后需要重启 dsh。
- 回复地址随窗口里每一条被接受的消息（包括 `/set-window-here` 本身）换成新的。`sessionWebhookExpiredTime` 与
  `createAt` 的差在官方样例里约 90 分钟 [S19]，实现以字段值为准。
- 发送前发现地址已过期：不发请求，`send` 返回 `false`，记一条 warn（§5.1）。
- 平台拒绝（地址实际已失效、回复条数达到限制等）：`send` 返回 `false`，warn 里带状态码或错误码。地址过期后的错误
  形态、每个地址能回复多少条，都没有来源，所以不针对具体的码做分支。
- 不获取、不缓存 access token。

**不带 access token 的依据**：官方 Python SDK 的 `reply_text` / `reply_markdown` 向 `sessionWebhook` 发送时只带
`Content-Type` 和 `Accept`（Python SDK）。参考实现额外带了 `x-acs-dingtalk-access-token` [S10]，两种做法不一致，
是否必需**未确认**。本设计跟随官方 SDK 不带；如果真机上每条回复都以 HTTP 401 / 403 失败，日志会直接显示出来，
届时再加上 token 的获取与缓存。这是 §11 的第二项真机验证。

**请求**（与 Python SDK 相同）：

```http
POST <sessionWebhook>
Content-Type: application/json

纯文本：{"msgtype":"text","text":{"content":"..."}}
Markdown：{"msgtype":"markdown","markdown":{"title":"DSH","text":"..."}}
```

- `normalizeWebhook(url)`：缺失、不是 `https:`、主机名不是 `dingtalk.com` 也不以 `.dingtalk.com` 结尾、带用户名密码、
  端口不是 443 的地址都返回 `null`；通过时去掉 hash、保留查询串。主机名按「等于或以 `.dingtalk.com` 结尾」判断，
  `evil-dingtalk.com`、`dingtalk.com.evil.example` 都不通过。地址来自平台的回调，这道检查只是不让消息内容被发往别处；
  不校验路径（样例与参考实现夹具的路径并不相同 [S19][S18]）。
- `fetch(url, { method: 'POST', redirect: 'error', signal })`：`signal` 来自一个 `AbortController`，剩余预算用完
  （由一个 `setTimeout` 定时器触发，不用 `AbortSignal.timeout`，这样测试可以用假计时器推进）或 `stop()` 时中止。
  `redirect: 'error'` 避免请求被转发到别处。超时、网络错误、`stop` 都让这次请求结束。
- 不发送 `at` 字段。

**`classifyResponse(status, body)`**：

| 情况 | 结果 |
|---|---|
| 2xx，响应体为空或不是 JSON | `ok` |
| 2xx，JSON 里 `errcode` 或 `code` 存在且不等于 0 | `rejected:<code>` |
| 非 2xx | `http:<status>` |
| 请求抛出异常 | `TimeoutError` → `timeout`；`stop` 引起的中止 → `stopped`；其它 → `network:<错误名>` |

限流与内容过长都落在 `rejected:<code>` 或 `http:<status>` 里：日志中有平台的码，`send` 返回 `false`。

### 5.3 发送节奏与回复预算

- **不做本地限速。** 平台只给出了 `send.too.fast`、`send.byToken.tooFast`、`too.many.group` / `too.many.people` 这类
  限流错误码，没有数字 [S28][S29]；参考实现通过 Webhook 发送文字时也没有限速 [S10]。自定义机器人的「每分钟 20 条」
  不能套用到企业内部机器人 [S30]。
- **遇到限流错误码**：与其它平台拒绝一样处理——warn 里记下错误码，`send` 返回 `false`，不等待、不重试。
  平台没有给出要等多久，等待和重试都只是猜测，还会占用 `send` 的有限时间。核心随后补发的 `[发送失败]` 也可能被限流，
  同样只记日志。
- 用户 README 的「回复预算」一节写明：额度没有公开数字；日志出现限流错误码时，用 `/output-interval` 等核心命令减少
  气泡数量；用量超限（错误码 `20001`）需要联系组织管理员 [S20][S26]。
- 一条逻辑消息的多个分段逐条发送，上一条成功后才发下一条。固定回执与在途的 `send` 可能同时调用平台 API（§5.5）。

### 5.4 `stop`

`stop()` 同步做三件事：标记 `stopped`、中止停止信号（在途的 fetch、`sleep`、`waitUntil` 立即结束）、
对当前 client 调用 `disconnect()`（同步关闭 socket，循环在下一次检查时退出）。

- 之后 `onCallback` 直接返回，`dispatch` 开头检查 `stopped`，所以不再调用 `input`。
- 在途的 `send`：`post` 以 `stopped` 结束，`send` 返回 `false`，不记日志。被放弃的请求可能在平台一侧完成，可以接受。
- 在途的固定回执：同样立即结束，不记日志。没有排队中的回执。
- `stop` 不等待连接循环：它停在 `sleep` / `waitUntil` 里，两者都已立即结束。被放弃的 `connect()` 迟到 settle 时，
  §4.1 挂上的处理会关掉它的 socket；它的 rejection 已被处理，不会成为未处理的 rejection。
- 已知局限：`stop` 时如果 SDK 的 `connect()` 还在请求网关地址，这个请求没有超时，本 backend 无法取消它；
  进程要等它结束才会退出（网络正常时很快，网络不通时要等到系统的网络超时）。
- 不触碰固定窗口和核心状态；重复调用没有效果。

### 5.5 固定回执

`sendReceipt(target)` 在 `dispatch` 里以 `void` 调用，不等待：

- 文本固定为 `[窗口] 已固定在此处。`（本 backend 自己复制一份，不建共享常量）。没有 footer，不经过核心。
- 发到命令所在聊天的 Webhook（命令消息自带的地址），按纯文本发送，与 `markdown` 配置无关。
- 发送走与 `send` 相同的 `post`，预算为 `sendTimeoutMs`，**只发送一次**：失败、超时、被限流都只记一条 warn
  「固定回执未能送达；窗口已固定」，不重试、不回滚固定。`backends/README.md` §4 允许在限流时按平台给出的等待时间
  再发一次，但平台没有给出等待时间，所以不重试。
- 回执不与在途的 `send` 串行，两者同时发送时的先后顺序不做保证。

## 6. 配置

backend 从核心传来的扁平配置对象里读下面的键。凭据只从环境变量读，不进 YAML、日志或任何文件。

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `clientIdEnv` | 可选 | `DSH_IMI_DINGTALK_ID` | 存放 Client ID 的环境变量名 |
| `clientSecretEnv` | 可选 | `DSH_IMI_DINGTALK_SECRET` | 存放 Client Secret 的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许使用的发送者 id 列表，按 `senderStaffId` 匹配，缺失时按 `senderId`；空表示不限制。为空时任何能联系到机器人的人都可以用 `/set-window-here` 抢走窗口，生产环境建议配置 |
| `connectTimeoutMs` | 可选 | `15000` | 一次连接尝试（换取网关地址到 socket 打开）的上限 |
| `sendTimeoutMs` | 可选 | `30000` | 一条逻辑消息（含全部分段）的总预算；固定回执用同一口径 |
| `markdown` | 可选 | `false` | 核心配置键，核心负责校验；backend 只判断 `=== true` 来决定发送格式 |

校验规则：两个 `*Env` 必须是非空字符串；指定的环境变量缺失或为空时 `start` 抛出带变量名的错误；`allowedUsers`
必须是字符串数组（去首尾空白、去重、空项报错）；两个超时键必须是不超过 2 147 483 647 的正整数（`setTimeout` 的上限，
超过后计时会溢出）。任一不满足时 `start` 抛出带键名的错误。其它键（核心键与未知键）忽略。

环境变量 `DSH_IMI_DINGTALK_USER_NAME`（可选，没有对应的配置键）：机器人在钉钉里的显示名，只用于从群聊正文里剔除
`@名字`（§4.3）。读取时去掉首尾空白，结果为空（包括未设置）时视为未设置；此外不做任何校验，任何取值都不会让
`start` 失败。旧的环境变量名 `DSH_IMI_DINGTALK_CLIENT_ID` / `DSH_IMI_DINGTALK_CLIENT_SECRET` 不再读取，也不做回退。

与旧版实现相比删掉的键：`apiBaseUrl`（不再获取 access token）、`outboundQuote`（不做出站引用）。

硬编码常量（不放配置）：`CHUNK_MAX = 4000`、`POLL_MS = 500`、`RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]`、
引用块上限 2000、去重集合上限 1000、Markdown 标题 `DSH`、日志前缀 `[dsh-imi:backend:dingtalk]`。

## 7. 登录

钉钉企业内部应用机器人没有「用户登录」，也不需要扫码：凭据就是应用的 Client ID / Client Secret，Stream 连接直接使用
这一对凭据 [S26]。用户要做的步骤（写进用户 README）：

1. 取得开发者权限：管理员在钉钉管理后台添加子管理员，或者成员提交申请、等待管理员审批 [S24]。
2. 在开发者后台创建企业内部应用 [S22]。
3. 添加「机器人」能力，消息接收模式选 **Stream 模式**，保存机器人 [S21]。
4. 发布应用版本，在待发布内容里勾选机器人、设置可见范围；未发布时企业内其他成员看不到这个机器人，回调里也拿不到
   `senderStaffId` [S23][S20]。
5. 在「凭证与基础信息」取得 Client ID 与 Client Secret，写入环境变量
   `DSH_IMI_DINGTALK_ID` / `DSH_IMI_DINGTALK_SECRET`。
6. 把机器人加进群，或者直接私聊 [S23]。

`login/` 下只有一个脚本 `check.ts`（编译为 `check.js`），**需要**，因为 `start` 按合同不在凭据错误时失败（§4.1：后台
重试并记日志），启动前或排障时需要一个直接的办法确认凭据。它做这些事：

- 用 Node 内置的 `fetch` 向 `https://api.dingtalk.com/v1.0/gateway/connections/open` 发送与 SDK 建连时相同的请求体
  （`clientId`、`clientSecret`、`ua`、`subscriptions`，形状来自 SDK 源码 [S33]）——这是 backend 建立连接的第一步，
  不打开 WebSocket。
- 响应里有 `endpoint` 和 `ticket` 就输出 `OK`（Client ID 脱敏显示）并退出码 0；否则输出 HTTP 状态码和响应里的
  `code` / `message` 字段，退出码 1。输出前把可能出现的 Client Secret 替换掉；不打印 `ticket` 与 `endpoint`。
- 凭据默认读与 backend 相同的两个环境变量，可用参数覆盖；不依赖 SDK，不写任何文件。
- 用户 README 的「启动与验证」里提到它：日志里持续出现连接失败时先运行它。

不做扫码创建应用：参考实现的 `/app/registration/*` 接口没有官方文档 [S14]，而创建应用、选择 Stream 模式、发布版本
这几步本来就要在后台完成。

## 8. 平台限制的应对

### 8.1 单条消息长度

官方只有「消息内容太长」的错误码，没有数字 [S28][S29]。每个物理消息的上限取 **4000 个 UTF-16 单元**，纯文本与
Markdown 共用：

- 4000 是唯一有实际使用依据的数字：参考实现通过同一个 Webhook 途径发送文字时就按它分段 [S10]。
- Markdown 没有可依据的数字（参考实现的 1000 字符用于主动发送接口 [S10]，途径不同），所以不另立第二个数字。
- 超出平台实际上限时，平台以内容过长拒绝，`send` 返回 `false`，日志里有错误码；届时只需调低 `CHUNK_MAX` 这一处。
- 分段由共享模块完成：拼接后与原文相同，不拆开代理对与 CRLF，优先在换行处切分，最后一行（footer）整体落在最后一段。
- `markdown: true` 时，分段边界可能落在代码块或表格中间，相邻两条消息各自渲染，边界处的格式会不完整。这是已知限制，
  只影响超过 4000 个单元的单条输出。

### 8.2 回复预算

见 §5.2、§5.3：回复地址随窗口里的新消息刷新；不做本地限速；限流错误码只记录、返回 `false`；固定回执不重试。
额度无法自行提升，官方给出的办法只有升级或购买增购包 [S20][S26]。

### 8.3 Markdown

核心配置 `markdown` 决定核心输出的形状：`false` 时输出纯文本，`true` 时输出 Markdown。backend 的对应关系：

| `markdown` | 消息类型 | 请求体 | 效果 |
|---|---|---|---|
| `false`（默认） | `text` | `{"msgtype":"text","text":{"content":<分段>}}` | 原样显示，不渲染 Markdown |
| `true` | `markdown` | `{"msgtype":"markdown","markdown":{"title":"DSH","text":<分段>}}` | 按钉钉支持的 Markdown 子集渲染 |

- `title` 与 `text` 嵌套在 `markdown` 对象下，这是官方 Python SDK `reply_markdown` 的写法（Python SDK）；官方文档的
  参数表没有标明嵌套层级 [S20]，以 SDK 为准。`title` 是会话列表里透出的预览文字 [S20]，这里固定为 `DSH`。
- 开启方法：在 profile 的配置里设 `markdown: true`。核心只从配置读取这个键（`src/window/display-prefs.ts`），没有运行时
  切换它的命令；修改后重启 dsh 生效。
- **未确认的部分**（调研 [S20]）：钉钉支持哪些 Markdown 元素，官方页面上的清单是图片，没能读取；只能确认换行的写法
  与标准 Markdown 不同——换行要写成「`\n` 前后各两个空格」，空格要写成 `&nbsp;` 等实体 [S31]。
- **保守的做法**：backend 把核心的输出原样放进 `text`，不做任何改写。核心输出的段落之间是空行，标题、列表、表格、
  代码块内的单个换行在钉钉里如何显示没有来源，所以不猜测、不转换；改写可能破坏代码块与表格。README 写明：
  显示不理想时把 `markdown` 设为 `false`，纯文本按原样显示。§11 把两种格式的显示效果列为真机验证项。
- `text` 类型不会渲染 Markdown；纯文本里的 `**`、`#` 等标记会原样显示，不做转义。

## 9. 错误处理

尺度：记日志、返回 `false`；只有配置错误和 SDK 加载失败才让插件加载失败。不自建重试框架，唯一的重试是 §4.1 的
连接循环。日志只用 `logger.info` / `logger.warn`（核心的 `BackendLogger` 只有这两级），前缀 `[dsh-imi:backend:dingtalk]`，
不打印凭据、Webhook 地址、`ticket` 和消息正文。

| 失败路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context.logger` 或 `context.input` 缺失 | `start` 抛错 | 插件加载失败 |
| 配置键非法、环境变量缺失 | `start` 抛错，信息含键名或变量名 | 插件加载失败 |
| `DSH_IMI_DINGTALK_USER_NAME` 未设置、留空或与实际名称不一致 | 不剔除 `@名字`，不记日志（§4.3） | 群聊正文里的 `@机器人名称` 留在模型看到的文本里，与未设置时相同 |
| `dingtalk-stream` 加载失败或没有 `DWClient` / `TOPIC_ROBOT` 导出 | `start` 抛错，提示在 dsh-imi 包目录执行 `npm install` | 插件加载失败 |
| 同一进程第二次 `start` | `start` 抛错 | 插件加载失败 |
| 连接迟迟建立不起来（网络不通、凭据错误、代理拦截 WebSocket） | `start` 照常返回；循环按 1 / 2 / 5 / 10 / 30 秒重试，每次记 warn（带 HTTP 状态或错误码）；凭据问题可运行 `login/check.js` 确认 | 日志；期间发消息没有回复 |
| 运行中断线 | 循环发现后 1 秒重连，记 warn；连上后记 info | 日志；断线期间发的消息没有回复 |
| 连接循环意外退出 | 记一条 warn | 日志 |
| 回调里带 `errorMessage`（用量超限等） | 记 warn 并带上该文字，不处理这条消息 | 日志 |
| 回调内容不是合法 JSON、缺少必需字段 | 丢弃，不记日志 | — |
| `sessionWebhook` 缺失或不是可信的钉钉地址 | 记 warn，丢弃这条消息 | 日志 |
| 发送者不在白名单 | 忽略，记 info 并带上发送者 id，方便管理员填写名单 | 日志 |
| Webhook 地址在发送前已过期 | 不发请求，`send` 返回 `false`，warn 提示在窗口里发一条新消息 | 日志 |
| 发送被平台拒绝（含限流、内容过长） | 记 warn（带状态码或错误码），`send` 返回 `false`，不重试 | 核心补发 `[发送失败]`；日志 |
| 发送遇到网络错误或超时 | 记 warn，`send` 返回 `false`，不重试 | 同上 |
| 固定回执发送失败、超时或被限流 | 记 warn，不重试、不回滚固定 | 日志；窗口已固定但没有回执 |
| ACK 发送失败 | 记 warn，照常处理这条消息（重推由去重兜住） | 日志 |
| 回调处理内部异常 | 记 warn，不向 SDK 抛出 | 日志 |
| `stop` 时在途的 `send` 或回执 | 立即以 `false` 结束或直接放弃，不记日志 | — |

## 10. 调研中「未确认」事项的取舍

| 未确认事项 | 取舍 | 出错时用户怎样知道 |
|---|---|---|
| `sessionWebhook` 是否必须带 access token | 跟随官方 Python SDK，不带（§5.2） | 若必须，每条回复都以 HTTP 401 / 403 失败，日志与 §11 的验证项会显示出来 |
| 每个 `sessionWebhook` 能回复多少条、过期后的错误形态 | 不针对具体的码做分支；被拒就返回 `false` | 日志里有状态码或错误码 |
| 单条消息长度上限 | 4000 个 UTF-16 单元（§8.1） | 内容过长时 `send` 返回 `false`，日志带错误码 |
| 限流的频率数字、限流后要等多久 | 不限速、不等待、不重试（§5.3） | 日志里的限流错误码；核心的 `[发送失败]` |
| 群聊正文是否包含 `@机器人名称` | 设置了 `DSH_IMI_DINGTALK_USER_NAME` 时按名称剔除；未设置时不剔除，只去掉首尾空白（§4.3） | 未设置或名称不一致时，若正文包含这个名字，模型看到的文本里会多出它；紧跟其后的命令不被识别 |
| `@所有人` 时 `isInAtList` 的取值 | 按字段值处理，为 `true` 就响应 | 机器人会响应 @所有人 |
| `atUsers` 里是否有 `staffId` | 不使用 `atUsers` | 无影响 |
| 引用字段 `isReplyMsg` / `repliedMsg` 是否总会出现 | 字段存在才拼引用块，否则只送正文（§4.4） | 引用内容不会进入模型，日志无异常 |
| 钉钉 Markdown 支持哪些元素、换行如何显示 | 原样发送，不改写（§8.3） | 显示不理想时把 `markdown` 设为 `false` |
| 网关对错误凭据返回什么 | 不区分认证错误，统一退避重试（§4.1） | 持续出现的连接失败日志；`login/check.js` |
| 回调 ACK 的重推间隔（SDK 注释里的 60 秒） | 收到回调立即 ACK，`msgId` 去重兜底 | 无影响 |
| 机器人 Stream 模式是否需要在后台「验证连接通道」 | backend 不涉及；README 提示收不到消息时到后台检查一次 | 收不到任何回复 |
| `robotCode` 是否等于 Client ID；用量超限的额度与价格 | 不使用主动发送接口；用量超限只把 `errorMessage` 记进日志 | 日志；需要联系管理员 |

## 11. 测试计划

全部测试用注入的 fake 平台替身，不访问真实钉钉；写成 `tests/*.test.ts`，用 `node:test` 与 `node:assert/strict`，
时间相关的行为（轮询、重试间隔、超时）用 `node:test` 的 `mock.timers` 推进。旧的 `.mjs` 测试随实现一并替换。

**fake SDK**（`tests/helpers.ts`）：`TOPIC_ROBOT` 为固定值；`DWClient` 是一个 fake 类，记录构造参数，`connected`
由测试设置，`connect()` 按脚本立即 resolve / reject / 挂起，`registerCallbackListener` 保存监听器，`disconnect` /
`socketCallBackResponse` 记录调用。`emit(payload)` 用保存的监听器投递一条回调（`{ headers: { messageId }, data }`，
`data` 可为字符串或对象）。另有一组载荷构造器：私聊文本、群里 @机器人、带引用、非文本类型等。
**fake fetch**：记录请求的 URL、请求体与 `signal`，按脚本返回响应或抛错。

对应 `backends/README.md` §6：

| 要求 | 测法 |
|---|---|
| 入站过滤：私聊、群里真正 @bot、bot 自己的消息、非白名单用户、没有正文的消息；正文为空 | 逐类 `emit`，断言 fake `input` 收到的调用列表。私聊文本进入；群聊 `isInAtList` 为 `true` 才进入，为 `false` 或缺失不进入；`senderId` 等于 `chatbotUserId`、不支持的 `msgtype`、没有媒体和引用的空白正文均为空；非白名单用户为空且记 info。未设置机器人名称时群聊正文里的 `@` 文本原样保留，只写 `@机器人` 的消息照常进入；设置了名称时命中的 `@名字` 被剔除、其他人的 `@` 保留，只 `@机器人` 不说话且没有引用的消息为空且不固定窗口 |
| 引用拼装 | `isReplyMsg: true` 且 `repliedMsg.content` 为对象、JSON 字符串、`richText` 数组时，`input` 收到 `> 引用\n正文`，只 `@机器人` 回复时 `input([], quote)`；字段缺失或 `isReplyMsg` 为 `false` 时只收到正文；引用块里的 `@` 原样保留（设置了名称时正文里的 `@名字` 被剔除）；超过 2000 单元截断且不拆开代理对 |
| 窗口固定 | 首条有效消息后，另一个 `conversationId` 的消息不再产生 `input`；`/set-window-here` 从私聊、群聊、另一个群发来时都重新固定并发一条回执；设置了名称时群里的 `@名字 /set-window-here` 也被识别为命令并发回执，名称不匹配时它按普通输入处理、启动不受影响；`/set-window-here foo`、`> /set-window-here`、多行文本都原样进入 `input`；非白名单用户的命令被忽略；引用另一条消息并发送该命令时识别为命令 |
| 回执 | 文本为 `[窗口] 已固定在此处。`，发到命令消息的 Webhook，请求体是 `text` 类型；fake 返回错误或挂起时只发送一次、只记 warn，窗口仍已固定，随后的 `send` 发往新窗口 |
| 发送 | 两次 `send` 的物理消息按调用顺序排列，上一条完成前不发起下一条；三倍上限的文本被切成三段，拼接后与原文相同，最后一行完整落在最后一段；没有输出点、未 `start`、已 `stop` 时返回 `false`；非 2xx、2xx 但 `errcode` 不为 0、网络错误、挂起超过 `sendTimeoutMs` 都返回 `false` 且不抛异常；发送前地址已过期时不调用平台并返回 `false`；空字符串返回 `true` 且不调用平台 |
| `stop` 之后 | `emit` 不再产生 `input`；在途的 `send`（fake fetch 挂起）在 `stop` 后立即以 `false` 结束；`disconnect` 被调用 |
| `send` 调用栈内不调用 `input` | 没有入站回调时调用 `send`，断言 fake `input` 未被调用；在 `send` 期间 `emit` 一条消息，断言 `input` 的调用发生在监听器里（用一个在 `send` 期间置位的标记） |

本设计特有的测试：

- **ACK 与顺序**：`emit` 后先记录到 `socketCallBackResponse`（参数是 `headers.messageId` 与 `{ success: true }`），然后才是
  `input`；`data` 不是合法 JSON 时也 ACK 且不调用 `input`；监听器内部抛错时被吞掉并记 warn。
- **去重**：同一个 `msgId` 投递两次只产生一次 `input`。
- **回复目标刷新**：窗口里第二条消息带新的 Webhook，随后的 `send` 发往新地址；其它聊天的消息不改变目标。
- **连接循环**：`start` 在 fake `connect()` 挂起时立即返回；监听器在 `connect()` 之前注册；`connect()` 前两次 reject、
  第三次 resolve 后 `connected` 置为 `true` 时，重试间隔为 1 秒、2 秒，连上后记 info；`connected` 变回 `false` 后
  1 秒内再次 `connect()`；`connect()` 挂起超过 `connectTimeoutMs` 时放弃这个 client 并新建一个，迟到的 resolve 触发
  对旧 client 的 `disconnect`，旧 client 的回调被忽略；构造参数里 `autoReconnect` 为 `false`、`debug` 为 `false`；
  循环外的 `disconnect()` 抛错时只记 warn，没有未处理的 rejection。
- **Webhook 校验**：`http://`、`evil-dingtalk.com`、`dingtalk.com.evil.example`、带用户名密码、端口 80 的地址被拒绝，
  缺失返回 `null`；`https://oapi.dingtalk.com/...` 通过并保留查询串、去掉 hash。
- **Markdown**：`markdown: true` 时请求体是 `msgtype: 'markdown'` 且 `markdown.text` 等于分段；`false` 时是
  `msgtype: 'text'`。
- **日志安全**：连接失败、发送失败的日志文本里不出现 Client Secret、Webhook 地址与 `ticket`。
- **配置**：每个键的默认值、默认的环境变量名、非法值报错、环境变量缺失报错、`allowedUsers` 去重、错误信息里不含凭据的值；
  `DSH_IMI_DINGTALK_USER_NAME` 去掉首尾空白、空白视为未设置、任何取值都不报错。
- **剔除 @机器人**（`stripBotMention` 与设置了名称的 `parseInbound`）：删除所有命中的 `@名字`；后面紧跟字母、数字、
  汉字、下划线或标点，以及前面紧跟字母、数字、汉字、下划线时都不算命中；全角空格、不间断空格、窄空格、换行都算作
  后面的空白；名字里的正则特殊字符按字面处理，大小写敏感；只在群聊执行。
- **凭据检查脚本**：fake fetch 返回带 `endpoint` / `ticket` 的响应时退出码 0；返回错误状态或不带这两个字段时退出码 1，
  输出里有状态码与 `code`；输出里不出现 Secret 与 `ticket`。
- **合同表面**（`index.test.ts`）：模块只有三个导出；缺 `context` 时抛错；缺凭据时抛错；未 `start` 时 `send` 返回 `false`、
  `stop` 无效果。另有一条源码级检查：`src/*.ts` 里没有对 `dingtalk-stream` 的静态 `import`，只允许 `import(...)`。
  「SDK 未安装」的报错分支需要伪装模块解析才能触发，不做自动化测试，由代码审阅覆盖。

真机验证（不进自动化）：

1. 群聊 @机器人 发一条文本，记录 `text.content` 的实际形态（是否含 `@机器人名称`，名称后面跟的是什么字符）；若含，
   设置 `DSH_IMI_DINGTALK_USER_NAME` 验证剔除效果，并补一条真实形态的测试夹具。
2. 不带 access token 的回复能否成功；失败时记下 HTTP 状态码与响应体。
3. `markdown` 两种格式下的显示效果：段落、列表、表格、代码块、单个换行。
4. 超过 4000 个单元的纯文本与 Markdown 是否被平台接受。
5. 私聊与群聊里的引用回复是否带有 `isReplyMsg` / `repliedMsg`。
6. 断网后恢复，日志出现连接失败、重连、已连接。
7. `/set-window-here` 的回执、在另一个聊天重新固定、其它聊天的消息被忽略。

## 12. 与公共约定不一致之处

- **剔除 @机器人（合同 §5）只在设置了 `DSH_IMI_DINGTALK_USER_NAME` 时实现**：回调不带机器人名称，未设置时正文按
  平台下发的原样处理，只去掉首尾空白（§4.3）。已写进用户 README 的「限制」。
- **固定回执不在限流时重试**：README §4 允许「按平台给出的等待时间再发一次」，平台没有给出等待时间。
- **SDK 自己向 `console` 打印日志**（§2 表格末行列出的四种）：合同 §11 要求 backend 不用 `console` 代替 logger；
  backend 自己的日志全部走 `context.logger`，SDK 的输出无法关闭，README 说明。

其余按合同与 README 实现：三个导出、`input` 的调用次数与顺序、`send` 的有限时间与返回值、`stop` 的行为、
`/set-window-here` 的识别 / 放行 / 回执规则；认证失败同样重试（合同 §4），只是不区分认证错误（§4.1）。

与旧版实现（`src/*.mjs`）的差异：回复不再获取 access token（删 `apiBaseUrl`）；Markdown 按 `markdown` 配置切换类型；
分段改用共享的 `segment.ts`；连接循环每次尝试新建 client，认证错误不再停止重试；不再剔除开头的 `@词`；回执可以与
在途的 `send` 同时发送；入站不再因为 Webhook 已过期而丢弃消息；空字符串的 `send` 返回 `true`；新增 `login/check.ts`。

## 13. 媒体与引用设计（2026-12-20 追加）

> 状态：**已实现（2026-12-20）**。lead 已定的条目在 §13.1；拍板结果在 §13.10；与下文伪码的出入记在 §13.11。
> 事实依据是 [研究 §9](../research/dingtalk.md#9-媒体与引用开放平台事实与参考2026-12-20-补查)
> （下文 `[S39]`–`[S50]` 沿用该文编号，`[S10]` / `[S20]` / `[S27]` / `[S31]` 是 §7 的旧编号；`SDK` 指已安装的 `dingtalk-stream@2.1.4`）。
> 合同条款：[backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；总设计
> [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。组织方式与
> [qq §12](../../qq/docs/design/qq.md#12-媒体与引用设计2026-12-20-追加)、
> [wecom §11](../../wecom/docs/design/wecom.md#11-媒体与引用设计2026-12-20-追加)、
> [telegram §11](../../telegram/docs/design/telegram.md#11-媒体与引用设计2026-12-20-追加) 对齐，便于对照；
> 本节只写钉钉特有的部分，§0～§12 描述的文字收发行为不变（§3 的 `Inbound` 形状、§4.1 第 9 步 `dispatch`、§5.1 的 `send` 签名按下文扩展）。
>
> **与 lead 第 3 条的一处出入**（研究 §9.6）：`sessionWebhook` 属于 Webhook 方式，官方消息类型表对图片 / 文件标 ❌；
> `sampleImageMsg` / `sampleFile` 只是接口方式（主动发送 API）的 `msgKey`。所以出站媒体**不能**经 sessionWebhook，必须新增
> access token 缓存并走 `/v1.0/robot/groupMessages/send`（群）/ `/v1.0/robot/oToMessages/batchSend`（单聊）——dsh-im 也是这样做的 [S10]。
> 这是拍板点 1。

### 13.1 已定（lead 拍板）

1. **一条消息一次 `input`，不合并**。按研究 §9.2 的消息形状映射：
   - `picture` 消息与 `richText` 里的图片条目（`downloadCode` / `pictureDownloadCode`）→ 经钉钉下载接口取字节 →
     `{ type:'image', data }`（整读——图片本就整读，media.md §4.1；不填 `mediaType`，核心按魔数嗅探）；
   - `file` 消息（`downloadCode`）→ 下载流原样 `context.stage(name, stream)` → `{ type:'file', path, name }`；
   - `richText` 的文字条目按序用 `\n` 连接成一个 text 部件；`text` 消息照常；
   - `audio`：平台给了语音识别文本 `recognition` 就取为正文（拍板点 2），没有则整条忽略；`video` 与其它类型不进输入。
2. **引用**：沿用现有来源（`text.isReplyMsg === true` + `text.repliedMsg` 快照，§4.4）；被引用消息的图片 / 文件
   **能取到下载码就下载进 quote 气泡**（真机已确认快照带 `downloadCode`，研究 §9.5），取不到就留一行占位；被引用的语音 / 视频不下载。
3. **出站**：image / file 先 `POST /media/upload`（multipart，拿 `media_id`）再经**接口方式**发 `msgKey: sampleImageMsg` /
   `sampleFile`（不是 sessionWebhook，见本节开头的出入）；文字照常走 sessionWebhook；**无 caption 合并**；失败原位占位继续、返回 `true`。
4. **上传形态**：`/media/upload` 是 multipart（研究 §9.7 / §9.8），**流式**——复用 telegram 的手工 multipart 并上提到
   `backends/shared/src/multipart.ts`（拍板点 3，迁移方案与影响面见 §13.2）；不走整读例外（backends/README §5.2），只做 `stat` 预检（0 字节 / > 20 MB → 占位）。
5. **过滤**（白名单 / 群 `isInAtList` / 窗口 / `/set-window-here` 识别）全部在同步段完成，通过后才下载 / `stage`。
6. **不做**：语音 / 视频的下载与收发、卡片、重试、断点、清理、下载码预取 / 去重、`media_id` 缓存复用、出站引用。

### 13.2 模块与类型

| 文件 | 改动 |
|---|---|
| `backends/shared/src/multipart.ts`（**新，从 telegram 上提**） | `multipartBody(fields, file)` 与 `UploadFile` 从 `backends/telegram/src/multipart.ts` **原样搬入**（约 75 行，不改逻辑；文件头注释改为「Hand-built multipart/form-data for platform uploads」并引用 telegram §11.6 / dingtalk §13.6）。**迁移影响面**：① telegram `src/api.ts:8-10` 的 `import { multipartBody, type UploadFile } from './multipart.js'` 改为 `from '../../shared/src/multipart.js'`，再导出不变；② telegram `src/multipart.ts` 删除；③ telegram `tests/multipart.test.ts:4` 改 import 路径后**搬到** `backends/shared/tests/multipart.test.ts`（`npm run test:backends` 的 glob `backends/*/tests/*.test.ts` 自动覆盖）；④ `backends/README.md` §2 的目录树与 §5 末尾加一句说明；⑤ telegram 设计 §11.6 / §11.11 与调研 §9.5 里「`src/multipart.ts`」的路径加注「已上提」。不改 telegram 的运行行为，`backends/shared/src/bubble.ts` 不变 |
| `src/inbound.ts` | `Inbound` 多 `media`、`robotCode`、`group`、`userId`，`quote: string` 改为 `quote: Quote \| null`；新增 `MediaRef`、`Quote`、`parseContent`、`downloadCodeOf`、`mediaOf`、`quoteOf`；`parseInbound` 第 3 步接受 `picture` / `richText` / `file` / `audio`；丢弃条件从 `body === ''` 改为 `body === '' && media.length === 0`；`richTextOf` 的条目类型多认 `msgType`（引用快照用 `msgType` / `content`） |
| `src/api.ts`（**新**） | 钉钉服务端 API 的纯 HTTP 层：无日志、无磁盘；`createApi({ clientId, clientSecret, fetchImpl })` → `{ accessToken, fileDownloadUrl, openDownload, uploadMedia, sendRobotMessage }`。token 缓存是它唯一的状态。错误一律抛 `ApiError`（`message` 不含 URL / token / secret） |
| `src/outbound.ts` | 新增 `IMAGE_MAX_BYTES` / `FILE_MAX_BYTES`（20 MiB）、`API_TIMEOUT_MS`、`imageContentType(name)`、`fileTypeOf(name)`、`robotMessageBody(target, msgKey, msgParam)`；现有导出不变 |
| `src/runtime.ts` | `Runtime.send(text)` → `send(bubble)`；`createRuntime` 多 `stage: StageFn` 与三个测试缝 `apiTimeoutMs?` / `downloadTimeoutMs?` / `mediaBudgetMs?`；`Target` 多 `robotCode` / `group` / `userId`；到达序 Promise 链（§13.4）；新增 `processInput` / `bubbleOf` / `pushText` / `downloadPlaceholder` / `download` / `uploadFile` / `sendMedia` / `deliverText`；`post` 仍只用于 sessionWebhook 文字；`stop()` 中止在途下载 / 上传 |
| `src/index.ts` | `createRuntime({ …, stage })`（`stage` 已在 start 校验）；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`，删掉 `bubbleToText` 的 import |
| `src/config.ts` | 不变 |

类型（`inbound.ts`）：

```ts
/** 一条消息里的一个媒体项。`downloadCode === null`：回调没给下载码，按下载失败占位。 */
export interface MediaRef { kind: 'image' | 'file'; downloadCode: string | null; name?: string /* 仅 file：content.fileName */ }
/** 被引用消息：text 已归一 / 截断（§4.4）；media 是它的图片 / 文件（语音 / 视频不算）。 */
export interface Quote { text: string; media: MediaRef[] }
export interface Inbound {
  readonly conversationId: string
  readonly senderId: string | null          // 白名单用：senderStaffId ?? senderId（不变）
  readonly body: string                     // 剔 @名字、trim 之后；纯媒体消息为空串
  readonly media: MediaRef[]                // 正文媒体，顺序见 §13.3
  readonly quote: Quote | null              // 没有可用引用时 null
  readonly webhook: string
  readonly expiresAt: number | null
  readonly group: boolean
  readonly userId: string | null            // senderStaffId 原值（不回退 senderId）；单聊出站媒体的目标
  readonly robotCode: string | null         // 回调的 robotCode；下载 / 上传后的发送都要它
}
/** content 可能是对象、JSON 字符串（原生 file 夹具）或缺失（研究 §9.2）。 */
function parseContent(value: unknown): Record<string, unknown> | null
/** `downloadCode ?? pictureDownloadCode`（研究 §9.2）。 */
function downloadCodeOf(value: unknown): string | null
/** msgtype + content → 媒体引用；对正文与引用快照都适用（§13.3 / §13.5）。 */
export function mediaOf(msgtype: string, content: Record<string, unknown> | null): MediaRef[]
/** 引用快照 → Quote；`isReplyMsg !== true` 或没有文字也没有媒体时 null。 */
export function quoteOf(message: unknown): Quote | null
```

类型（`api.ts`）：

```ts
export interface RobotTarget { robotCode: string; group: boolean; openConversationId?: string; userId?: string }  // 群：前者；单聊：后者
export interface DingtalkApi {
  /** 新版 token 接口 + 缓存（提前 60 秒刷新、并发合并）；每次请求 ≤ apiTimeoutMs。 */
  accessToken(): Promise<string>
  /** POST /v1.0/robot/messageFiles/download { downloadCode, robotCode } → downloadUrl（http 升级为 https）。 */
  fileDownloadUrl(token: string, downloadCode: string, robotCode: string): Promise<string>
  /** GET downloadUrl，redirect: follow；只检查状态，正文流交给调用方（signal 覆盖整个正文）。 */
  openDownload(url: string, signal: AbortSignal): Promise<Response>
  /** POST /media/upload?access_token=&type= ，multipart 流式（共享 multipartBody），→ media_id。 */
  uploadMedia(token: string, type: 'image' | 'file', file: UploadFile, signal: AbortSignal): Promise<string>
  /** 接口方式发送：群 groupMessages/send，单聊 oToMessages/batchSend；errcode / code 非 0 或 non-2xx 抛 ApiError。 */
  sendRobotMessage(token: string, target: RobotTarget, msgKey: string, msgParam: Record<string, unknown>, signal: AbortSignal): Promise<void>
}
```

`createRuntime` 的新注入（`import type { StageFn } from '../../../src/backends.js'`）：`stage: StageFn`；可选测试缝
`apiTimeoutMs?` / `downloadTimeoutMs?` / `mediaBudgetMs?`，缺省即下表常量（不进配置）。`fetchImpl` 现有的注入同时用于
sessionWebhook、服务端 API 与下载（测试一个 fake 覆盖全部）。

新增常量（`outbound.ts` / `runtime.ts`，与 §6 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `API_TIMEOUT_MS` | 15 000 | 三个小 JSON 请求（token、下载地址、接口方式发送）各自的上界；dsh-im 的默认值也是 15 s [S10] |
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 入站 GET `downloadUrl`「响应头 + 正文流」的总上界（与 telegram / feishu / qq / wecom 一致）；图片的 `arrayBuffer()` 与文件的 `stage` 都在它之内；每个媒体各自计时 |
| `MEDIA_BUDGET_MS` | 120 000 | 每个出站媒体部件给本次 `send` 追加的截止时间：`stat` + token + multipart 上传 + 接口方式发送（拍板点 4） |
| `IMAGE_MAX_BYTES` / `FILE_MAX_BYTES` | 20 MiB | 平台上限「20MB」（研究 §9.7）；按 1024² 解释（更宽），平台若按十进制卡，多出的 4.8% 由平台拒绝 → 占位兜底 |
| `UPLOAD_URL` | `https://oapi.dingtalk.com/media/upload` | 旧版 oapi 域（研究 §9.7） |
| `API_BASE` | `https://api.dingtalk.com/` | `v1.0/oauth2/accessToken`、`v1.0/robot/messageFiles/download`、`v1.0/robot/groupMessages/send`、`v1.0/robot/oToMessages/batchSend` |

### 13.3 入站：消息形状 → 气泡

`parseInbound` 的第 1、2、4、6 步不变（§4.2：对象 / 会话类型 / 群 `isInAtList`、机器人自己、`conversationId`）；第 3、5 步改为：

| 步骤 | 条件 | 结果 |
|---|---|---|
| 3 | `msgtype` ∉ {`text`, `picture`, `richText`, `file`, `audio`}（含 `video`） | 忽略 |
| 3 | `content = parseContent(message.content)`；`body`：`text` → `text.content`（非字符串按空）；`richText` → `richTextOf(content.richText) ?? ''`；`audio` → `nonEmpty(content.recognition) ?? ''`（拍板点 2）；`picture` / `file` → `''` | |
| 3 | `media = mediaOf(msgtype, content)`（下表） | |
| 5 | 群聊且设置了机器人名称时剔除 `@名字`，然后 `trim`；**`body === '' && media.length === 0 && quoteOf(message) === null`** 才丢弃 | 纯图片 / 纯文件 / 只有转写的语音 / 只 `@机器人` 回复一条消息都是有效输入（合同 §5） |

`mediaOf(msgtype, content)`（正文与引用快照共用）：

| msgtype | → `MediaRef[]` |
|---|---|
| `picture` | `[{ kind:'image', downloadCode: downloadCodeOf(content) }]`——缺码仍产出（`null`），留给下载阶段占位 |
| `richText` | `richText[]` 里 `type === 'picture'`（`type ?? msgType` 归一后）的条目各一个 `{ kind:'image', downloadCode: downloadCodeOf(entry) }`，顺序 = 数组顺序；文本条目已进 `body` |
| `file` | `[{ kind:'file', downloadCode: downloadCodeOf(content), name?: nonEmpty(content.fileName) }]` |
| 其它 | `[]` |

- **文字在前、媒体在后**：richText 虽然是有序数组，但「文字与图片交错」没有官方示例证实（官方示例只有「一段文字 + 一张图」[S20]），
  且 `bubble[0]` 是 text 才能让 `/status` + 图得到 `[错误] 命令不接受附件。`、让 `/pending add 看看这个` + 图走投递路径（media.md §4.5）——
  与 qq §12.3 / wecom §11.3 / telegram §11.3 同一取舍。
- 群里 @机器人 发**文件 / 语音 / 视频**，平台根本不会推给机器人（研究 §9.2 [S20][S39]），本 backend 不需要特判；真推来了按同一规则处理（私聊规则）。
- `/set-window-here` 的识别仍看 `body`（剔除 @名字、trim 之后），带图也算命令，媒体不下载（与 qq / wecom 一致）。

| 消息形状 | `body` | `media` | `input` 的气泡 | 备注 |
|---|---|---|---|---|
| 纯文本 | `content` | `[]` | `[text]` | 与今天相同 |
| 私聊纯图片（`picture`） | `''` | `[image]` | `[image]`（`data` 是下载字节，无 `mediaType` / `name`） | 有效输入，固定窗口 |
| 富文本：字 + 图 | 字 | `[image]` | `[text, image]` | 群里 @机器人 的 richText 同样处理（已剔除 `@名字`） |
| 富文本：图 + 字 + 图 | 两段字用 `\n` 连 | `[image, image]` | `[text, image, image]` | 文字合并在前，图按数组顺序 |
| 私聊纯文件（`file`） | `''` | `[file(name)]` | `[file]`（`path` 来自 `stage`，`name` 来自 `content.fileName`，缺省 `'file'`） | |
| 语音 + 转写（`audio.recognition`） | 转写 | `[]` | `[text(转写)]` | 今天是整条忽略（拍板点 2） |
| 语音无转写 | `''` | `[]` | 忽略 | |
| 视频 | — | — | 忽略 | 第 3 步 |
| 图片下载失败 / 缺下载码 / 回调无 `robotCode` | 字 | `[image]` | `[text('字\n[图片: 平台不支持下载]')]` | 占位与相邻文字合并（`pushText`）；原因只进日志 |
| 纯图下载失败 | `''` | `[image]` | `[text('[图片: 平台不支持下载]')]` | 仍调用 `input`、仍固定窗口（用户确实发了东西） |
| 文件下载失败 | `''` | `[file]` | `[text('[文件 x.pdf: 平台不支持下载]')]` | `name` 缺省 `file` |
| 正文恰为 `/set-window-here`（可带图） | 命令 | — | 不调 `input`，媒体不下载 | §4.5 同步段截获 |
| 引用一张图 +「这是什么」 | 字 | `[]` | `input([text], [image])` | §13.5：quote 气泡就是被引用的图 |
| 引用一段字 + 一个文件 +「对比下」 | 字 | `[]` | `input([text], [text(引用字), file])` | §13.5 |

### 13.4 入站：到达序链、token 与下载 / stage

**到达序 Promise 链。** 今天 `onCallback` 从入口到 `input()` 全程同步（§4.1）。下载是异步的，合同 §2 要求「异步处理仍按到达序
调用 `input`」，所以把「下载 → stage → input」放进一条链。`onCallback` 本身**仍同步**（SDK 在 WebSocket 帧回调里同步调它）：
ACK、去重、过滤、窗口固定、命令截获都留在这个同步段，只有已接受的消息才进链：

```ts
let inboundTail: Promise<void> = Promise.resolve()      // createRuntime 体内建一次
// stopSignal 已有（§5.4 的 stopController.signal）；stop() 时 abort 即可中止在途下载

function dispatch(inbound: Inbound, webhook: string): void {     // 同步，签名不变
  if (stopped) return
  const target: Target = { webhook, expiresAt: inbound.expiresAt, robotCode: inbound.robotCode, group: inbound.group, userId: inbound.userId }
  if (inbound.body === SET_WINDOW_HERE) {                        // 媒体不下载（§4.5）
    pin = { conversationId: inbound.conversationId, target }
    log('info', '窗口已由 /set-window-here 固定')
    sendReceipt(target)
    return
  }
  if (pin !== null && pin.conversationId !== inbound.conversationId) return   // 其它聊天：静默忽略
  if (pin === null) pin = { conversationId: inbound.conversationId, target }  // 首条有效输入自动固定
  pin.target = target
  inboundTail = inboundTail
    .then(() => processInput(inbound, target))                    // 全部过滤已通过，这里才下载（合同 §16）
    .catch((error) => log('warn', `处理入站消息失败：${reasonOf(error)}`))
}

async function processInput(inbound: Inbound, target: Target): Promise<void> {
  const quote = inbound.quote === null ? [] : await bubbleOf(inbound.quote.text, inbound.quote.media, inbound.robotCode)
  const bubble = await bubbleOf(inbound.body, inbound.media, inbound.robotCode)
  if (stopped || (bubble.length === 0 && quote.length === 0)) return // stop 之后不再 input；两个都空才不 input
  callCore(bubble, quote)
}
```

链保证一条处理完（含 token、下载、`stage`、`input`）才处理下一条；代价是 media.md §2.1 已接受的：一个大文件的下载会推迟同一 backend
之后的输入。`/set-window-here` 的截获与回执在同步段，不经链；正在下载的那条消息在到达时就已被接受（窗口判定用的是当时的 `pin`），照常进 `input`。

**段 → 气泡**（与 qq §12.4 同骨架）：

```ts
/** 文字（非空时）在前、媒体按序在后；任一媒体失败只让它变成一行占位文字，与前面的文字合并。 */
async function bubbleOf(text: string, refs: readonly MediaRef[], robotCode: string | null): Promise<Bubble> {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const ref of refs) {
    if (stopped) break
    try { parts.push(await download(ref, robotCode)) }
    catch (error) {
      if (stopped) break                                           // stop 打断的下载不记 warn
      log('warn', `下载入站${ref.kind === 'image' ? '图片' : '文件'}失败：${reasonOf(error)}`)   // 原因只进日志
      pushText(parts, downloadPlaceholder(ref))
    }
  }
  return parts
}
function pushText(parts: BubblePart[], text: string): void {      // 不出现连续 text（合同 §16）
  const last = parts.at(-1)
  if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
  else parts.push({ type: 'text', text })
}
function downloadPlaceholder(ref: MediaRef): string {
  return ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? 'file'}: 平台不支持下载]`
}
```

**下载 → 部件**（两步：POST 换地址，再 GET；研究 §9.3）：

```ts
async function download(ref: MediaRef, robotCode: string | null): Promise<BubblePart> {
  if (ref.downloadCode === null) throw new Error(`${ref.kind} has no downloadCode`)
  if (robotCode === null) throw new Error('callback carries no robotCode')      // 不猜它等于 clientId（研究 §9.3）
  const token = await api.accessToken()                                            // ≤ apiTimeoutMs
  const url = await api.fileDownloadUrl(token, ref.downloadCode, robotCode)       // ≤ apiTimeoutMs；http → https
  const signal = AbortSignal.any([stopSignal, AbortSignal.timeout(downloadTimeoutMs)])   // 每个媒体各自计时，覆盖整个正文
  const response = await api.openDownload(url, signal)                             // redirect: 'follow'
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`download failed with HTTP ${response.status}`) }
  if (response.body === null) throw new Error('download returned no body')
  if (ref.kind === 'image') {
    // 图片整读：字节进内存可接受（media.md §4.1）；不设本地上限，受 DSH 单图 50 MiB 约束
    return { type: 'image', data: new Uint8Array(await response.arrayBuffer()) }
  }
  const name = ref.name ?? 'file'                                                  // 官方：下载下来的名字是 *.file，扩展名要自己定
  const path = await stage(name, response.body)                                    // Web ReadableStream 即 AsyncIterable<Uint8Array>，原样交核心落盘
  return { type: 'file', path, name }
}
```

**token 缓存**（`api.ts`，dsh-im 同款 [S10]；研究 §9.4 说明为什么不用 SDK 的 `getAccessToken()`）：

```ts
let tokenCache: { token: string; expiresAt: number } | null = null
let tokenRequest: Promise<string> | null = null
async function accessToken(): Promise<string> {
  if (tokenCache !== null && tokenCache.expiresAt > Date.now()) return tokenCache.token
  if (tokenRequest === null) {
    tokenRequest = (async () => {
      const body = await postJson(new URL('v1.0/oauth2/accessToken', API_BASE), { appKey: clientId, appSecret: clientSecret }, apiTimeoutMs)
      const token = nonEmpty(body.accessToken)
      if (token === null) throw new ApiError('token response has no accessToken')
      const expireIn = numOf(body.expireIn) ?? 7200
      tokenCache = { token, expiresAt: Date.now() + Math.max(1_000, (expireIn - 60) * 1000) }   // 提前 60 秒刷新
      return token
    })().finally(() => { tokenRequest = null })
  }
  return tokenRequest
}
```

- **为什么缓存**：官方「不可频繁调用本接口获取凭证……防止被系统限流」[S41]；每次媒体请求都要 token（下载地址、上传、发送），不缓存就会一条消息打三次。
- token 请求失败（`invalidClientIdOrSecret`、网络、超时）→ 该媒体按失败占位；不重试、不记两次。Client Secret 只在请求体里，`ApiError.message`
  不含请求体；`fetch` 的网络错误（`TypeError: fetch failed`）也不含 URL。
- **超时覆盖整个正文**：`AbortSignal.timeout(downloadTimeoutMs)` 与 `stopSignal` 合成后交给 `fetch`；超时或 `stop()` 让 `arrayBuffer()` 抛错、
  或让 `response.body` 流报错 → `stage` 以流错误 reject（合同 §16：核心不留半写文件）→ `download` 抛 → 占位。三个小请求各自 ≤ `apiTimeoutMs`，
  所以上界是「15 + 15 + 60 s / 每个媒体」，不是整条消息。
- `stage` reject（磁盘满、核心已关闭）与平台下载失败同一条路径：占位。
- **`stop()`**：`stopped = true` → `stopController.abort()` → 在途下载随之中止；`stop` 不等链，靠 `processInput` 里的 `stopped` 守卫保证
  stop 后不再 `input`；已 `stage` 的文件由核心在 shutdown 时随进程目录删除。`stop` 的其余行为（§5.4）不变。
- 下载 URL 的 scheme：`api.fileDownloadUrl` 把 `http:`（端口空或 80）改写为 `https:`（dsh-im 做法，研究 §9.3；真机可用 [S48]）；
  不做 host 白名单（官方没给固定 host）、不做 Range 分片、不重试、不缓存 URL（拿到即 GET）。
- 不按大小预判（回调没有 `size`）、不校验图片格式（交给核心嗅探 / DSH）。

### 13.5 入站：引用带图

- `quoteOf(message)`（替代今天的 `quoteText`，规则与 §4.4 一致）：`text.isReplyMsg === true` 且 `text.repliedMsg` 是对象才尝试；
  `msgType = lower(repliedMsg.msgType ?? repliedMsg.msgtype)`；`content = normalizeRepliedContent(repliedMsg.content)`（对象 / JSON 字符串 / 普通字符串，§4.4 已有）。
  - `text`：`content.text`（字符串）→ `content.richText` 的文字条目（`richTextOf`，条目类型认 `type ?? msgType`——引用快照用 `msgType`，研究 §9.5）→
    `''`；换行归一、去尾空行、2000 截断（现有逻辑）。
  - `media`：`msgType ∈ {voice, audio, video, interactivecard, chatrecord}` → `[]`（不下载）；否则 `mediaOf(msgType, content)`——
    `picture` → 图；`file` → 文件（`name` = `content.fileName`）；`richText` → 图片条目各一个。
  - `text === '' && media.length === 0` → `null`（合同 §6：引用内容缺失时省略）。
- quote 气泡 = `bubbleOf(quote.text, quote.media, inbound.robotCode)`：引用纯文字 → `[text]`（与今天一致）；引用一张图 → `[image]`；
  引用「字 + 图」→ `[text, image]`；引用文件 → `[file]`；引用的媒体下载失败或缺下载码 → 一行占位（模型看到 `> [图片: 平台不支持下载]`）。
- 下载用的 `robotCode` 是**本条消息**回调的 `robotCode`（dsh-im `dingtalkReplyMessage` 同样把外层 `robotCode` 塞进伪消息，研究 §9.5）；
  下载码属于同一个机器人，官方错误码 `invalidParameter.robotCode.auth`「downloadCode 和 robotCode 不匹配」就是这么来的 [S39]。
- 被引用的语音 / 视频：dsh-im 当文件下载 [S50]；本 backend 按 lead 第 6 条不下载，只有 `content.text` 这类文字才进引用（通常没有 → 只有正文）。
- 不按 `repliedMsg.msgId` 回读（没有接口，研究 §9.5）；不展开 `chatrecord` / `interactivecard`；不与本条消息按下载码去重（dsh-im 的做法，AGENTS.md：不做）。
- 下载顺序：quote 媒体 → 正文媒体，串行，各自计时。下载码的时效官方未说明，链在回调被接受时就开始处理，不预取。
- 出站引用不做：接口方式与 Webhook 方式都没有「回复某条消息」字段（研究 §9.6）。

### 13.6 出站：`send(bubble)` 逐部件

签名改为 `send(bubble: Bubble): Promise<boolean>`；`!Array.isArray(bubble)` → `false`，`bubble.length === 0` → `true`（对应今天的空字符串）。
输出点快照与 §5.1 相同（`target = pin.target`，开始时读取一次）。截止时间在 `sendTimeoutMs` 之上按媒体数追加：

```ts
async function send(bubble: unknown): Promise<boolean> {
  if (!started || stopped || pin === null || !Array.isArray(bubble)) return false
  if (bubble.length === 0) return true
  const target = pin.target                                                        // 输出点，开始时读取
  const mediaCount = bubble.filter((part) => part.type !== 'text').length
  const deadline = Date.now() + config.sendTimeoutMs + mediaBudgetMs * mediaCount   // 拍板点 4
  for (const part of bubble) {
    if (stopped) return false
    if (part.type === 'text') { if (!(await deliverText(part.text, target, deadline))) return false; continue }
    const outcome = await sendMedia(part, target, deadline)                        // 'sent' | 'placeholder' | 'gave-up'
    if (outcome === 'gave-up') return false
    if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(part), target, deadline))) return false
  }
  return true
}

/** §5.1 的分段循环原样搬来：Webhook 过期检查 + segmentText + post；回执也用它。 */
async function deliverText(text: string, target: Target, deadline: number): Promise<boolean>
```

- **两条途径**：文字（含占位）→ sessionWebhook（§5.2 不变）；媒体 → 接口方式（拍板点 1）。两者都由 `send` 串行调用，物理消息的发出顺序 =
  部件顺序（合同 §1）；两条途径的投递延迟是否一致官方未说明，接受。
- **不合并**：`sampleImageMsg` / `sampleFile` 的 `msgParam` 没有文字字段（研究 §9.6）。`[text, image, text, file]` → `text`、`image`、`text`、
  `file` 四条物理消息，顺序不变；气泡以媒体结尾时 footer 是最后一个 text 部件，照常单独发（media.md §5.3）。
- **Webhook 时效只影响文字**：媒体经接口方式发送，不受 `sessionWebhookExpiredTime` 约束；`[image, text]` 在 Webhook 过期后 → 图片发出、
  文字 `deliverText` 返回 `false` → `send` 返回 `false`（核心补发 `[发送失败]`，补发的文字同样发不出）。与今天「过期后文字发不出」一致，
  README 的「在窗口里发一条新消息即可恢复」仍成立。
- **`sendMedia`**：

```ts
type MediaPart = Extract<BubblePart, { path: string }>                   // 出站的 image / file 部件只有 path 变体

async function sendMedia(part: MediaPart, target: Target, deadline: number): Promise<'sent' | 'placeholder' | 'gave-up'> {
  try {
    if (stopped || Date.now() >= deadline) return 'gave-up'
    if (target.robotCode === null) throw new Error('callback carries no robotCode')           // 下载 / 发送都要它
    if (!target.group && target.userId === null) throw new Error('private chat without senderStaffId (is the app published?)')
    const file = await uploadFile(part)                                   // stat：读不到 / 0 字节 / 超平台上限 → 抛 → 占位，不发请求
    const signal = remainingSignal(deadline)                              // AbortSignal.any([stopSignal, AbortSignal.timeout(deadline - now)])
    const token = await api.accessToken()
    const mediaId = await api.uploadMedia(token, part.type, file, signal)  // multipart 流式；≤ 剩余预算
    if (stopped || Date.now() >= deadline) return 'gave-up'
    const msgKey = part.type === 'image' ? 'sampleImageMsg' : 'sampleFile'
    const msgParam = part.type === 'image' ? { photoURL: mediaId } : { mediaId, fileName: file.name, fileType: fileTypeOf(file.name) }
    await api.sendRobotMessage(token, { robotCode: target.robotCode, group: target.group,
      ...(target.group ? { openConversationId: pin!.conversationId } : { userId: target.userId! }) }, msgKey, msgParam, signal)
    return 'sent'
  } catch (error) {
    if (stopped || Date.now() >= deadline) return 'gave-up'               // 只有 stop / 截止 → 整体 false
    log('warn', `发送 ${part.type} ${part.path} 失败：${reasonOf(error)}；改发占位`)
    return 'placeholder'
  }
}

const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.bmp': 'image/bmp' }
async function uploadFile(part: MediaPart): Promise<UploadFile> {
  const { size } = await stat(part.path)                                  // node:fs/promises；ENOENT 等直接抛
  if (size === 0) throw new Error('file is empty')
  const limit = part.type === 'image' ? IMAGE_MAX_BYTES : FILE_MAX_BYTES
  if (size > limit) throw new Error(`file is ${size} bytes, DingTalk accepts at most ${limit}`)
  const name = part.name ?? basename(part.path)
  return { name, size, contentType: part.type === 'image' ? (IMAGE_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream') : 'application/octet-stream',
           open: () => createReadStream(part.path) }
}
```

- **multipart 请求形状**（研究 §9.7）：`POST https://oapi.dingtalk.com/media/upload?access_token=<token>&type=image|file`，
  请求体 `multipartBody([], { field: 'media', name, contentType, size, open })`（钉钉没有文本字段），头 `content-type: multipart/form-data; boundary=…`、
  `content-length: String(length)`、`duplex: 'half'`、`redirect: 'error'`；响应 JSON `errcode !== 0` 或缺 `media_id` → `ApiError`。
  `type` 放查询参数（参数表的位置；官方 curl 示例放在表单里，C# 备注说 `40004` 时改放 URL——先按参数表）。
- **接口方式请求形状**（研究 §9.6）：群 `POST …/v1.0/robot/groupMessages/send`，体 `{ robotCode, msgKey, msgParam: JSON.stringify(msgParam), openConversationId }`；
  单聊 `POST …/v1.0/robot/oToMessages/batchSend`，体 `{ robotCode, msgKey, msgParam, userIds: [userId] }`；头 `x-acs-dingtalk-access-token`。
  响应按 `classifyResponse`（§5.2）同样的规则：`errcode` / `code` 非 0 → 拒绝；单聊响应的 `invalidStaffIdList` / `flowControlledStaffIdList` 非空也按拒绝
  （dsh-im `checkTextResponse` 的做法 [S10]）。
- **流式上传（backends/README §5.2 的正路，不是整读例外）**：字节来自 `createReadStream` 经共享 `multipartBody` 的 `ReadableStream`，首个 `pull` 才打开文件；
  `stat.size` 给出显式 `Content-Length`。文件在上传中被改写时 undici 抛长度不符 → 一次上传失败 → 占位（telegram §11.6 的实测同样适用）。
- **大小预检**：`stat.size > 20 MiB` 或 0 字节 → 占位，不发请求、不读文件。图片格式不在 jpg / gif / png / bmp（如 webp / svg）由平台拒绝 → 占位，
  不转码、不改按 file 重发；`file.path` 一律 `type: 'file'`（不把图片扩展名的文件升级成图片，media.md §5.2）。
- **文件名**：`part.name ?? basename(path)`；`sampleFile.fileType` = 扩展名小写（dsh-im `dingtalkFileType` [S10]），无扩展名时 `'file'`。
  官方只列了 xlsx / pdf / zip / rar / doc / docx 六种（研究 §9.7），其它扩展名是否被拒**未确认**——真机验证项；被拒 → 占位。
- **单聊目标**：`userIds: [senderStaffId]`（拍板点 1）。`senderStaffId` **应用发布后才返回** [S20]：未发布时 `userId === null` → 媒体占位、日志说明原因；
  不回退到加密的 `senderId`（dsh-im 回退了，但是否有效未确认，研究 §9.6）。错误码 `不允许主动发单聊` / `没有有效的机器人单聊会话` 同样 → 占位。
- **权限**：下载地址与接口方式发送都要 `qyapi_robot_sendmsg`（企业内机器人发消息权限），上传与 token 要 `qyapi_base`（研究 §9.3 / §9.4 / §9.7）；
  缺权限时平台 403 / `Forbidden` → 占位 + warn。README §3 要加这一步（dsh-im 的失败文案也提到 `qyapi_base` [S11]）。
- **`media_id` 不缓存复用**：官方说可复用（研究 §9.7），但核心串行发同一文件的情形少，AGENTS.md 不做缓存。
- **超时**：每个媒体部件的总上界 = `MEDIA_BUDGET_MS`（120 s，拍板点 4），包住 `stat` + token + 上传 + 发送；到点 → `'gave-up'`（deadline 已过）。
  `stop()` → `stopSignal` 中止 undici 请求 → `send` 立即 `false`、**不再发占位**；fd 随 undici 排空 body 后释放（telegram §11.6）。
- `send` 的调用栈内不调用 `input`：入站只从 `onCallback` → `dispatch` → 链进入。固定回执不变（仍是文字，经 sessionWebhook）。

### 13.7 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | `picture` / richText 图片 / `file` 缺 `downloadCode`，或回调无 `robotCode` | 不下载，占位 | `[图片: 平台不支持下载]` / `[文件 <name>: 平台不支持下载]` |
| 入站 | token 请求失败（凭据错、网络、超 15 s） | 占位 + warn（`ApiError` 的 message，不含 secret） | 同上 |
| 入站 | 下载地址被拒（`invalidParameter.robotCode.downloadCode` 下载码过期 / 不匹配） | 占位 + warn（含平台 code） | 同上 |
| 入站 | GET 非 2xx、网络错误、超过 60 s（响应头或正文）、空 body | 占位 + warn（含 HTTP 状态 / 原因） | 同上 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | 视频 / 其它未知 `msgtype` | 第 3 步忽略，不下载，不记日志 | 无 |
| 入站 | 语音无 `recognition` | 忽略（与视频同） | 无 |
| 入站 | 图片不是 PNG / JPEG / GIF / WEBP（核心嗅探不出） | 作 image 交给核心；核心占位 | `[图片 #k: 未入库]` + `[附件] N 个附件未入库…` |
| 入站 | 被引用消息已撤回 / 只剩系统提示（`repliedMsg` 无内容） | 没有文字也没有媒体 → `quote` 为 `[]`；不记日志 | 与没有引用相同 |
| 入站 | 被引用的图片 / 文件下载失败或缺码 | quote 气泡里留占位 | 模型看到 `> [图片: 平台不支持下载]` |
| 入站 | 被引用的是语音 / 视频 / 卡片 / 聊天记录 | 不下载；有 `content.text` 就作引用文字，否则 quote 为 `[]` | 与没有引用相同 |
| 入站 | `stop` 时在途下载 / token 请求 | abort，不再 `input`，不记 warn；已 `stage` 的文件由核心 shutdown 时随进程目录删除 | 无 |
| 出站 | `stat` 读不到、0 字节、> 20 MiB | 占位，不发请求 | `[图片 未发送]` / `[文件 <name> 未发送]`；warn |
| 出站 | 回调无 `robotCode`（理论上不会：企业内部机器人都有） | 占位 | 同上 |
| 出站 | 单聊且 `userId === null`（应用未发布） | 占位，不发请求；warn 说明要发布应用 | 同上 |
| 出站 | 上传被拒（`errcode` 非 0：格式不支持、缺 `qyapi_base`、超限） | warn（含 errcode），占位继续，`send` 返回 `true` | 同上 |
| 出站 | 上传超时 / 网络错误 / 上传中文件被改写（长度不符） | 同上 | 同上 |
| 出站 | 上传成功但接口方式发送被拒（`msgKey 无效`、`含有不合适的图片`、`不允许主动发单聊`、限流、缺 `qyapi_robot_sendmsg`） | `ApiError` → 占位继续、`true` | 同上 |
| 出站 | 占位文字自身发送失败、任何文字段失败（含 Webhook 过期） | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | 截止 / `stop` 时在途（含上传中） | `send` 立即 `false`，**不再发占位** | 无 |

### 13.8 测试清单

**`tests/helpers.ts` 的扩展**（fake 不碰网络；出站用例只读本文件，`stat` 预检用例写 `os.tmpdir()` 临时文件）：

- `createFakeFetch` 的 `FetchCall` 改记 `rawBody`（`string | ReadableStream | undefined`），`body` 只在 `content-type` 是 JSON 时解析；handler 可按 URL 路由：
  `oauth2/accessToken` → `{ accessToken, expireIn }`（可脚本化为 `{ code: 'invalidClientIdOrSecret' }` 或挂起）、
  `robot/messageFiles/download` → `{ downloadUrl: 'http://dl.test/x' }`、`media/upload` → `{ errcode: 0, media_id }`（断言 `content-type` /
  `content-length`，multipart 正文用 `new Response(rawBody, { headers: init.headers }).formData()` 解析出 `media` 的 `name` / `size` / 字节）、
  `groupMessages/send` / `oToMessages/batchSend` → `{ processQueryKey: 'p' }`（可脚本化拒绝）、`dl.test` → 二进制正文（把字节切成两个 chunk，证明流式透传）。
  `calls[i]` 新增 `url`（已 `URL` 化）、`auth` 头、`query`（`type` / `access_token`）。
- `startHarness` 多 `stage?`、`apiTimeoutMs?`、`downloadTimeoutMs?`、`mediaBudgetMs?` 注入：默认 fake `stage` 收集 `{ name, chunks: Uint8Array[] }` 进
  `stageCalls`，返回 `/fake/inbound/<n>-<name>`；`Harness` 新增 `bubbles: Bubble[]` / `quoteBubbles: Array<Bubble | undefined>`（原始气泡；现有
  `inputs` / `quotes` 的文本形式由它们经 `bubbleToText` 派生）、`stageCalls`、`nextInput()`（`input` 被调用时 resolve）。
- 载荷构造器新增 `picturePayload({ downloadCode })`、`richTextPayload(entries)`、`filePayload({ downloadCode, fileName })`、`audioPayload({ recognition })`；
  `payload()` 默认多带 `robotCode: 'dingtest1234'`（与 `clientId` 同值，便于断言「用的是回调的 robotCode」时另给不同值）。
- **现有用例要改**：`emit` 之后 `input` 不再同步发生——`runtime.test.ts:47`「ACKs first, then calls input synchronously」改为「ACKs first; input 在链上稍后发生」
  （加 `await nextInput()` 或 `flush()`）；其余 `emit` 后立即断言 `inputs` 的用例统一加 `await flush()`；`runtime.send('x')` → `runtime.send(textBubble('x'))`，
  `send('')` → `send([])`；`inbound.test.ts:32`「only text messages … are accepted」改为 picture / richText 现在接受、video 仍拒绝；
  `quote` 相关用例的 `quote` 从字符串改为 `Quote | null`。

| 文件 | 用例 |
|---|---|
| `inbound.test.ts` | `parseContent`：对象 / JSON 字符串 / 非法 JSON / 缺失。`downloadCodeOf`：`downloadCode` 优先，其次 `pictureDownloadCode`，空白 → `null`。`mediaOf`：`picture` → `[image]`；`richText` 只取 picture 条目、顺序 = 数组、`type` / `msgType` 都认；`file` → `[file(name)]`，`fileName` 缺失无 `name`；`text` / `audio` → `[]`；缺码仍产出 `downloadCode: null`。`parseInbound`：纯图 / 纯文件 / 只有转写的语音 → 非 `null`（`body === ''`）；语音无转写 → `null`；`video` → `null`；`/set-window-here` + 图 → 仍是 `body === '/set-window-here'`（runtime 侧不下载）；`userId` 只取 `senderStaffId`（缺失为 `null`，不回退 `senderId`）；`robotCode` / `group` 透传。`richTextOf`：`{ text }` / `{ text: { content } }` / `{ type: 'text', content }` / `{ msgType: 'text', content }` 四种都取，按序 `\n` 连接。`quoteOf`：`isReplyMsg` 为 `false` / 无 `repliedMsg` → `null`；引用 file（对象 / JSON 字符串）→ `{ text: '', media: [file(name)] }`；引用 picture → `[image]`；引用 richText（`msgType` 条目）→ 文字 + `[image…]`；引用 voice / video → `media: []`；卡片 / 聊天记录 → `null`；2000 截断保留；引用里的 `@名字` 不剔除（已有） |
| `runtime.test.ts`（入站） | 私聊图片 → `bubbles[0]` 为 `[{ type:'image', data }]`（无 `mediaType`），`data` 等于 fake 两个 chunk 拼接；请求顺序是 token → `messageFiles/download`（体 `{ downloadCode, robotCode: '回调值' }`，头 `x-acs-dingtalk-access-token`）→ GET `https://dl.test/x`（`http` 被升级）；第二次下载不再请求 token（缓存）。私聊文件 → `stageCalls[0]` 有 2 个 chunk、`name` 为 `fileName`、`bubbles[0]` 为 `[{ type:'file', path:'/fake/inbound/1-x.pdf', name:'x.pdf' }]`，`input` 在 `stage` resolve 之后才调用；`fileName` 缺失 → `name: 'file'`。richText 字 + 图 → `[text, image]`，群聊已剔除 `@名字`；图 + 字 + 图 → `[text, image, image]`；纯图 → `[image]` 且**固定窗口**；语音 + 转写 → `[text(转写)]`（拍板点 2），语音无转写 / 视频 → 不调用 input、`calls` 为空；缺下载码 / 无 `robotCode` → 占位且不请求；token 失败（`invalidClientIdOrSecret` / 挂起超 `apiTimeoutMs`）/ 下载地址拒绝 / GET 500 / fetch 抛错 / `stage` reject → `[text('看这个\n[图片: 平台不支持下载]')]` 且 warn 含原因、不含 secret / token / URL；纯图下载失败 → `[text('[图片: 平台不支持下载]')]`（仍调用 input、仍固定窗口）；两张图第二张失败 → `[image, text('[图片: 平台不支持下载]')]`；下载挂起超过 `downloadTimeoutMs`（设 20）→ 占位且 `calls[last].signal.aborted`；引用一张图 + 字 → `bubbles[0]` 为 `[text]`、`quoteBubbles[0]` 为 `[image]`，下载用的 `robotCode` 是本条消息的；引用「字 + 文件」→ `[text, file]`；引用图下载失败 → quote 为 `[text('[图片: 平台不支持下载]')]`；引用 video → quote 为 `[]`、`calls` 为空；到达序：第一条带文件且 fake GET deferred、第二条纯文本 → `bubbles` 顺序仍是到达序；非白名单 / bot 自己 / 其它窗口 / `/set-window-here` + 图 → `calls` 与 `stageCalls` 为空；`stop` 时在途下载 → `signal.aborted`、不再 `input`、不记 warn；现有文字用例全部保留 |
| `runtime.test.ts`（出站） | `[text, image, text, file]` → 调用顺序 `sessionWebhook(text)`、`oauth2/accessToken`、`media/upload?type=image`（multipart，`media` 部件 `name` = basename、字节等于文件内容、`content-length` 等于实际字节数）、`groupMessages/send`（体 `{ robotCode, msgKey: 'sampleImageMsg', msgParam: '{"photoURL":"media-fake"}', openConversationId }`）、`sessionWebhook(text)`、`media/upload?type=file`、`groupMessages/send`（`msgParam` 含 `mediaId` / `fileName` / `fileType: 'pdf'`）；单聊目标 → `oToMessages/batchSend`，体 `userIds: [senderStaffId]`，不传 `openConversationId`；上传 `errcode` 非 0 → 下一条 `sessionWebhook` 为 `[图片 未发送]` 且 `send` 为 `true`；接口方式发送被拒（`{ code: 'Forbidden.AccessDenied.AccessTokenPermissionDenied' }`）→ 占位且 `true`；单聊响应 `invalidStaffIdList` 非空 → 占位；`stat` ENOENT → 占位且无上传；0 字节 → 占位；稀疏文件 20 MiB + 1 字节 → 占位未读；上传挂起且 `mediaBudgetMs` 很短 → 占位继续、`send` 为 `true`；`sendTimeoutMs` 很短但 `mediaBudgetMs` 长 → 带媒体的在途 `send` 仍未放弃（预算随媒体数增加）；`userId === null`（回调无 `senderStaffId`）的单聊 → 占位且不请求，warn 含 `published`；`.webp` 图片的 `contentType` 为 `application/octet-stream`（平台拒绝 → 占位）；占位文字自身发送失败 → `false`；Webhook 已过期 + `[image, text]` → 图片发出、`send` 返回 `false`；`markdown: true` 时媒体不受影响、文字仍 `msgtype: 'markdown'`；`stop` 中止在途上传 → `send` 立即 `false`、不记 warn、不发占位；气泡以媒体结尾时 footer 文本单独一条；`send([])` → `true`，`send('x')` / `send(7)` → `false`；现有文字用例全部保留 |
| `api.test.ts`（新） | token：首次请求 → 缓存命中不再请求；`expireIn` 缺省 7200、提前 60 秒刷新（`mock.timers` 推 `Date`）；并发两次 `accessToken()` 只发一次请求；`accessToken` 缺失 → 抛 `ApiError`。`fileDownloadUrl`：`http://` → `https://`，`https://` 原样，非字符串 → 抛；`errcode` / `code` 非 0 → `ApiError` 含 code。`uploadMedia`：URL 带 `access_token` 与 `type` 查询参数；请求体可被 `formData()` 解析，`media` 的 `filename` / `type` / 字节正确；`redirect: 'error'`。`sendRobotMessage`：群 / 单聊两种体；`msgParam` 是 JSON 字符串；单聊 `invalidStaffIdList` / `flowControlledStaffIdList` 非空 → 抛。所有 `ApiError.message` 不含 token / secret / 完整 URL |
| `index.test.ts` | 缺 `stage` 抛错（已有）；`imi_backend_send` 对非数组返回 `false`；源码检查：`stage` 传给 runtime、`runtime.send(bubble)` 原样转发、无 `bubbleToText`；文件清单含 `src/api.ts`；`src/*.ts` 里 `node:fs` 只允许 `runtime.ts` 一行 `import { createReadStream } from 'node:fs'` 与 `import { stat } from 'node:fs/promises'`，所有写接口在任何文件都禁；仍无对 `dingtalk-stream` 的静态 import（已有）；**不走 SDK 的 `getAccessToken`**（源码里不出现 `getAccessToken`） |
| `shared/tests/multipart.test.ts`（从 telegram 搬来） | 原有用例不改；dingtalk 形态（`fields = []`）加一例：只有一个文件部件、`length` 等于实际字节数 |

真机验证（不入 `node --test`）：私聊发图片 / GIF / PDF / 10 MB 文件 / 20 MB 文件 / 21 MB 文件（确认占位）；群里 @机器人 发图（richText）；
回复一张图问「这是什么」；回复一个文件；模型输出 `![](/tmp/x.png)`（png / webp 各一）与 `present` 一个 10 MB 文件 / 一个 `.txt`；
未发布应用时单聊媒体的表现（确认占位 + 日志）；真机试一次 `sessionWebhook` + `msgtype: 'sampleImage'`（仅记录结果，不作为依据）；
慢链路上传 15 MB 不被预算截断。

### 13.9 不做什么

- 语音 / 视频的下载与收发（`audio` 只取 `recognition`，`video` 忽略）；引用里的语音 / 视频 / 卡片 / 聊天记录不展开。
- 图文合并（`sampleImageMsg` / `sampleFile` 没有 caption）、出站引用、互动卡片。
- 重试（下载、上传、发送）、断点续传、进度、清理、下载码预取 / 去重（dsh-im 的做法）、`media_id` 缓存复用、token 持久化。
- 入站图片 / 文件的本地大小上限、格式 / 尺寸校验、转码、压缩、webp → png；下载 URL 的 host 白名单、Range 分片。
- 按下载码之外的 ID（`fileId` / `spaceId`）下载、按 `msgId` 回读被引用消息。
- 群文件 / 群相册 / 钉盘空间相关接口。

### 13.10 拍板结果（原「待 lead 拍板」）

1. **出站媒体走哪条途径。** 研究结论：`sessionWebhook` 是 Webhook 方式，官方对图片 / 文件标 ❌（研究 §9.6）。
   **已定 A**：接口方式；单聊只认 `senderStaffId`，缺失即占位。
   - **A（推荐，本文按此写）**：媒体走接口方式——新增 `api.ts`（token 缓存 + 两个端点），`Target` 多存 `robotCode` / `group` / `userId`；
     单聊 `userIds: [senderStaffId]`，**应用未发布时 `senderStaffId` 缺失 → 占位**（不回退加密 `senderId`）。代价：多一个 token 缓存（≈ 30 行）、
     README 要加权限步骤（`qyapi_robot_sendmsg` / `qyapi_base`）、单聊媒体依赖应用已发布。
   - **B**：先按 lead 原话试 `sessionWebhook` + `msgtype: 'sampleImage'` / `'sampleFile'`（未文档化，官方表标 ❌）。若真机可用则省掉 token 与两个端点；
     不可用再回到 A。本文把 B 列为真机验证项，不作为设计依据。
   - 单聊目标的 `userId`：只认 `senderStaffId`（A 的一部分）vs 回退 `senderId`（dsh-im 做法，有效性未确认）。
2. **语音 `audio` 的 `recognition` 是否取为正文。** lead 第 1 条写「有正文取正文，否则整条忽略」；官方字段 `recognition`「语音识别后的文本」[S20]。
   **已定取**：正文为 `[语音转写] <识别文本>`（纯语音也是一次输入；wecom §11.10 拍板 3 同向）。
   推荐**取**（`[text(转写)]`，纯语音也是一次输入；wecom §11.10 拍板 3 同向）。不取则从 §13.3 表里删掉语音一行、第 3 步集合去掉 `audio`。
3. **multipart 上提到 `backends/shared/src/multipart.ts`**（lead 第 4 条「优先复用…可上提」）。
   **已定 A**：上提，telegram 改 import，测试随迁。
   - **A（推荐，本文按此写）**：上提，telegram 改 import、测试随迁（影响面见 §13.2 第一行）。一次性 touches telegram 3 个文件 + README，但两个 backend 共用一份。
   - **B**：dingtalk 复制一份（≈ 75 行重复，telegram 零改动）。
4. **常量**（与 wecom / qq 对齐）：`API_TIMEOUT_MS = 15 s`、`DOWNLOAD_TIMEOUT_MS = 60 s`、`MEDIA_BUDGET_MS = 120 s`（每个媒体部件）；
   **已定**：按表；测试缝 `apiTimeoutMs?` / `downloadTimeoutMs?` / `mediaBudgetMs?`。
   出站上限按 1024² 解释（20 MiB），平台是十进制时多出的部分由平台拒绝 → 占位兜底；测试缝 `apiTimeoutMs?` / `downloadTimeoutMs?` / `mediaBudgetMs?`。

### 13.11 实现偏离

实现与上文伪码的出入（lead 已确认）：

1. **token 缓存只留一个变量**：去掉 §13.4 伪码里的 `tokenRequest` 并发合并——入站链串行、出站串行，只有「入站下载 × 出站上传」可能各请求一次，平台在有效期内返回同一个 token，无害；提前 60 s 刷新保留。
2. **超时信号用 `timedSignal()`**（`AbortController` + `setTimeout(unref)`，`api.ts` 导出），不用 `AbortSignal.timeout`：`mock.timers` 推不动后者，而 §13.8 要求用假时钟推进 token / 下载超时（与 §5.2 的取舍一致）。api.ts 的 15 s 上界、下载的 60 s、上传的剩余预算共用它。
3. **`createApi` 多两个注入**：`stopSignal`（`stop()` 要中止在途的 token / 下载地址请求，§13.7）与 `apiTimeoutMs`（测试缝）；因此 `accessToken()` / `fileDownloadUrl()` 不再逐调用传 signal。下载 GET 与上传不设本模块上限，fetch 直接拿「stop 信号 ∘ 调用方 signal」的合成信号，所以响应正文的读取仍在调用方的预算之内。
4. **`openConversationId` 随 target 快照**：§13.6 伪码在 `sendMedia` 里读 `pin!.conversationId`，send 途中重固定会读到新窗口的会话 id 而 webhook 还是旧的；现在 `Target` 自带 `conversationId`，`send` 开始时整体快照。相应地 `Pin` 简化为 `Target | null`（窗口身份就是 `target.conversationId`）。
5. **语音正文带 `[语音转写] ` 前缀**（`inbound.ts` 的 `VOICE_TRANSCRIPT_PREFIX`）：§13.3 表里写的是识别文本原文，按 lead 第 2 条改为带前缀。
6. **接口方式发送的纯函数放在 `outbound.ts`**：`robotMessageBody(target, msgKey, msgParam)` 生成请求体，`classifyRobotSend(status, body)` 在 `classifyResponse` 之外把单聊响应的非空 `invalidStaffIdList` / `flowControlledStaffIdList` 算作拒绝；`RobotTarget` 也定义在那里（api.ts 只引用类型）。`imageContentType(name)` / `fileTypeOf(name)` / 五个常量同在 `outbound.ts`。
7. **首条有效消息固定窗口时记一条 info**「窗口已由首条有效消息固定」（§4.5 原来只写不发回执）。
8. **§13.8 的一处笔误**：「上传挂起且 `mediaBudgetMs` 很短 → 占位继续、`send` 为 `true`」与 §13.6 伪码 / §13.7 失败表不一致；实现按 §13.6 / §13.7：截止 → `gave-up` → `send` 为 `false`、不发占位（预算用尽后占位文字本来也发不出去），测试按此写。
9. **测试文件**：媒体用例放在 `tests/runtime-media.test.ts`（入站 + 出站），`runtime.test.ts` 保留文字 / 连接循环 / 窗口的用例并按链上 `input` 调整；`api.test.ts` 新增；`shared/tests/multipart.test.ts` 从 telegram 搬来并多一例 dingtalk 形态。
10. **`send([])`**：没有输出点时返回 `false`（合同 §7「没有输出点时返回 false」优先于「空气泡为 true」），有输出点时返回 `true`。
