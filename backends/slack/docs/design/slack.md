# Slack backend 设计（`slack`）

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`（slack 不拼引用，`quote` 恒为 `[]`；一条消息 = 一次调用，文字在前、图片 / 文件部件按 `files[]` 顺序在后）；`imi_backend_send(bubble)` 逐部件发送（文字分段、媒体三步上传各成一条）。图片 / 文件的设计见 [§11](#11-媒体与引用设计2026-12-20-追加)（已实现，出入记在 §11.11）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法。

> 状态：设计稿，已按审核意见修订；按本文件实现（`src/*.ts`、`login/check.ts`、`tests/*.test.ts`、
> `README.md`）。
> 依据：合同 `docs/design/backend-contract.md`、公共约定 `backends/README.md`、平台事实
> `docs/research/slack.md`（下文用 [S*n*] 指它的出处编号）、共享分段
> `backends/shared/src/segment.ts`。调研里标“未确认”“来源冲突”的事项（U1–U12）在 §8.2 给出取舍；
> 没有把握的事实不写成定论。写本文时（2026-12-18）另外读了一遍 `chat.postMessage` 方法页的当前
> 版本（[S28] 的同一地址）：`mrkdwn`、`unfurl_links` / `unfurl_media`、`link_names` 的说明与错误码表
> 和调研一致，§4.3、§8.1 用到了其中的几项。

## 0. 四个关键决定

1. **Socket Mode 直连，不用 SDK；启动时先用 Bot Token 取 bot 的 user id**（§3.1、§4.8）。收事件用
   Node 自带的 `WebSocket`，发消息和取连接地址用自带的 `fetch`，不新增依赖。`auth.test` 放在
   `imi_backend_start` 里等待：它给出剔除 `@bot` 必需的 user id，并且 Bot Token 无效是配置错误，
   按合同应当让插件加载失败；网络错误只记 warn，由后台的连接循环重试。
2. **窗口 = 频道（或私聊）+ 线程，backend 不主动开线程，不拼引用块**（§3.5、§4.2）。用户在根部
   `@` bot，输出就发在根部；在线程里 `@` bot，输出就发在该线程里。Slack 事件不带被引用消息的
   正文，线程回复只用来确定窗口，不为此多申请权限、多发请求。
3. **默认按纯文本发送；核心 `markdown: true` 时才打开 Slack 的 mrkdwn，正文原样发出**（§7.3）。
   两种情况下都先把 Slack 控制序列（提及、频道通知）的真实形状改写成不能触发的写法。不写
   GFM → mrkdwn 的转换器：语法差别大，转换器容易出错，而 Slack 可以干净地关闭渲染。
4. **本地控制发送节奏：同一频道两次发送间隔不少于 1 秒；遇到 429 按 `Retry-After` 等待后重发
   同一段**（§4.4）。Slack 说明突发消息不保证被保存或显示 [S29]，所以不能只靠 429 兜底；而 429
   表示平台没有创建这条消息，重发不会产生重复气泡。整次 `send` 受 60 秒截止时间约束。

## 1. 目标与范围

### 1.1 支持

- **私聊（DM）**：用户发给 bot 的每条有文字的消息都是输入；输出回到同一个私聊。
- **频道与私有频道（群聊）**：只响应 `app_mention` 事件，即真正 `@` 了 bot 的消息。
- **线程**：线程里的消息按同样的规则处理（私聊直接处理，频道里要点到 bot），线程是窗口的一部分
  （§3.5）。输出发到线程时带 `thread_ts`。
- **窗口固定**：首条有效输入自动固定；`/set-window-here` 在任何聊天重新固定并发回执（§3.6）。
- **文字 + 图片 / 文件**：文字在前、媒体按 `files[]` 顺序在后，一条消息一次输入（§11.3）；纯图片 / 纯文件消息同样是输入。
- **出站**：按平台上限无损分段、顺序发送；核心 `markdown: true` 时打开 Slack 的 mrkdwn（§7.3）。

### 1.2 不支持

- 引用块：用户在线程里回复某条消息时，被引用的正文不进入输入（§3.5）。
- 语音、视频的下载与收发（入站只留一行 `[语音]` / `[视频]` 占位，§11.3）；表情回应；正在输入；消息编辑与撤回后的任何处理。
- 出站引用（合同列为可选）；`blocks`、`markdown_text`、流式消息（`chat.startStream` 等）。
- 主动打开私聊：输出只发往窗口所在的频道（私聊或频道），不调用 `conversations.open`。
- 订阅频道里的普通消息：没有 `@` bot 的消息不会到达 backend。
- Token 轮换、多工作区、多条 Socket Mode 连接、多个 bot 账号（合同 §0）。
- 进程离线期间的事件不补处理：Socket Mode 没有断点续传，重新连接后 Slack 不会补发已经确认过的
  事件。
- Markdown 转换或转义（§7.3）；本地代理配置（§8.2）。

## 2. 模块划分

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | 合同的三个导出；校验 `context` 与运行环境；模块级保存当前 runtime；组装 `api` 与 `runtime` | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send`（类型 `BackendContext`） |
| `src/config.ts` | 校验 backend 自己的配置键；从环境变量读取两个 token | `parseBackendConfig(raw, env)`、常量 `DEFAULT_BOT_TOKEN_ENV`、`DEFAULT_APP_TOKEN_ENV` |
| `src/api.ts` | Slack Web API 的 HTTP 客户端：鉴权头、超时、中止、错误归一化；文件下载 / 上传三步与 `files.slack.com` 的 URL 守卫（§11） | `createSlackApi({ botToken, appToken, fetchImpl? })`、`SlackApiError`、常量 `REQUIRED_BOT_SCOPES` / `FILE_HOST` / `FILE_PATH_PREFIX` / `UPLOAD_HOST` / `UPLOAD_PATH_PREFIX` |
| `src/socket.ts` | Socket Mode 一条连接的协议：等待 `hello`、按 `envelope_id` 回执、`disconnect`、关闭 | `openSocketMode(url, { onEvent, warn, createWebSocket?, helloTimeoutMs? })` |
| `src/text.ts` | 纯函数：事件归一化（过滤、`@bot` 判定、剔除 `@bot`、实体解码、`files[]` 分类）；出站禁用控制序列 | `normalizeInbound`、`fileRefsOf`、`stripBotMention`、`decodeSlackText`、`neutralizeMentions`，类型 `Inbound` / `InboundFile` |
| `src/runtime.ts` | 连接循环与重连；入站处理（去重、`allowedUsers`、窗口固定、回执、到达序链上的下载 / `stage`）；逐部件发送、分段、三步上传、发送节奏、429、截止时间、停止 | `createRuntime({ config, logger, input, stage, api, createWebSocket?, clock?, reconnectDelaysMs?, helloTimeoutMs?, downloadTimeoutMs?, uploadTimeoutMs?, mediaBudgetMs? })` |
| `login/check.ts` | 凭据与连接检查脚本（`login/` 下只有这一个文件） | `main(argv, env, deps)`；作为脚本运行时读取环境变量并设置退出码 |

依赖方向：`index` → `config`、`api`、`runtime`；`runtime` → `socket`、`text`、
`../shared/src/segment.js`，以及 `api` 里的 `SlackApiError`、`REQUIRED_BOT_SCOPES`（只取常量与错误
类别，不创建客户端）；`login/check.ts` → `../src/config.js`、`../src/api.js`、`../src/socket.js`。
`api.ts` 与 `socket.ts` 各有两个使用方（backend 与检查脚本）。`runtime` 只接收满足下面形状的 `api`
对象，测试借此注入替身。没有任何平台 SDK，模块顶层只有 Node 内置模块，所以核心测试在没有 SDK
的环境里也能 import 它；`new WebSocket(url)` 与 `fetch` 都只在 `imi_backend_start` 之后执行。

- **`login/` 需要一个脚本 `check.ts`**，理由与内容见 §6.2。
- **没有 `segment.ts`**：直接用共享的 `segmentText`。旧实现自己的分段在实现时删除。
- 实现时一并删除旧的 `src/*.mjs`、`tests/*.mjs` 和 `docs/` 下被取代的旧文档（`README.md`、
  `protocol.md`、`design.md`、`design-review.md`、`analysis.md`、`code-review.md`），保留
  `docs/research/` 与 `docs/design/`；用户文档写到 `backends/slack/README.md`。

各文件导出的形状：

```ts
// api.ts
createSlackApi({ botToken, appToken, fetchImpl? }): {
  authTest({ signal?, timeoutMs? }): Promise<{ userId: string; teamId: string; scopes: readonly string[] }>
  openConnection({ signal?, timeoutMs? }): Promise<string>     // apps.connections.open 返回的 wss 地址
  postMessage({ channel, text, threadTs?, mrkdwn, signal?, timeoutMs? }): Promise<void>
  getUploadUrl({ filename, length, signal?, timeoutMs? }): Promise<{ uploadUrl: string; fileId: string }>   // §11.6 第 ① 步
  uploadBytes({ uploadUrl, body, length, signal?, timeoutMs? }): Promise<void>                               // 第 ② 步，原始字节流
  completeUpload({ fileId, title, channel, threadTs?, signal?, timeoutMs? }): Promise<void>                  // 第 ③ 步，创建文件分享消息
  openDownload(url, signal): Promise<Response>                                                               // 入站下载，正文流交给调用方
}
// 超时用 AbortSignal.timeout 实现，与调用方传入的 signal 用 AbortSignal.any 合并后交给 fetch。
// 失败时抛 SlackApiError（Error 的子类）：status 是 HTTP 状态（网络错误、超时、中止、响应不是
// JSON 时没有），code 是 'network' | 'timeout' | 'aborted' | 'invalid_response' | 'invalid_socket_url'
// | 'unsafe_file_url' | 'unsafe_upload_url' | 'upload_failed' 或 Slack 返回的 error 字段，retryAfterMs 只在限流时存在。
// message 只含方法名、状态码与错误码，从不含 token、请求体与带票据的文件 URL。

// socket.ts
openSocketMode(url, { onEvent, warn, createWebSocket?, helloTimeoutMs? }): {
  hello: Promise<Record<string, unknown>>  // 收到 hello 时 resolve，值是它的 connection_info；超时或先被关闭时 reject
  closed: Promise<{ code: number; reason: string }>   // 连接关闭时 resolve，从不 reject
  close(code, reason): void
}

// text.ts
normalizeInbound(payload, botUserId): null | {
  eventId: string
  senderId: string
  channel: string
  threadTs: string | null // 线程根的 ts；根部消息为 null
  direct: boolean
  body: string            // 已解码；群聊里已剔除 @bot；已 trim
  files: InboundFile[]    // event.files 的顺序；kind ∈ image | file | voice | video（§11.3）
}
fileRefsOf(value): InboundFile[]             // event.files → 媒体引用（纯函数，不下载）
decodeSlackText(text): string                 // &lt; &gt; &amp; → < > &
stripBotMention(text, botUserId): string      // 删除所有 <@botId> 与 <@botId|名字>
neutralizeMentions(text): string              // 出站：只改写控制序列真实形状里的 <，见 §7.3
```
`parseBackendConfig` 返回 `{ botToken, appToken, allowedUsers, markdown }`（含义见 §5）；`createRuntime`
返回 `{ start, stop, send(bubble) }`，`clock` 是测试注入点 `{ now(), sleep(ms, signal?) }`，默认真实时钟。

## 3. 入站数据流

### 3.1 连接：建立、回执、断线与关闭

没有 SDK，Socket Mode 由 `socket.ts`（一条连接的协议）和 `runtime.ts`（连接循环）直接实现。
整个过程是一段顺序代码加一个循环，不是状态机。

**建立连接**（`connectOnce()`；`start` 之后立即执行一次，每次重连都重新执行）：

1. **还没有 bot 的 user id 时先调用 `auth.test`**（Bot Token，10 秒超时）。成功的响应里有 `user_id`、
   `team_id` [S6]，保存 `user_id`：它是从正文里剔除 `@bot` 的依据（§3.4）。
2. **调用 `apps.connections.open`**（App-Level Token，10 秒超时），取得 WebSocket 地址。App-Level
   Token 必须放在 `Authorization: Bearer` 请求头里 [S23][S26]。地址不是 `wss:` 时不使用。
3. **`openSocketMode(url, …)` 建立连接并等待 `hello`**（15 秒超时）。Slack 连上后先发
   `hello` [S23]，收到它才算就绪：重连计数归零，记一条 info `ready as <bot user id> (team <team id>)`。
4. **等待这条连接关闭**（`closed`）。关闭后回到第 1 步；因为地址是临时票据，每次重连都重新调用
   `apps.connections.open`，不复用旧地址 [S23]。

前两步失败分为暂时性与致命两类，判定规则、各自的日志与处理办法统一写在 §8.1。连接循环的
每次尝试都包在 `try` 里：任何意外异常都记 warn 并按退避继续，不会成为未处理的 rejection。

**事件回执**。事件经 Socket Mode 投递时带一层信封：`{ envelope_id, type, payload,
accepts_response_payload }` [S23]。`socket.ts` 对每一帧按固定顺序处理：

1. `JSON.parse` 失败：记 warn，忽略这一帧；`type === 'hello'`：让 `hello` resolve。
3. 带非空 `envelope_id` 的帧：**先同步回执**，即 `ws.send(JSON.stringify({ envelope_id }))`，再
   做其它处理。回执只有这一个字段 [S23]。Slack 依据回执决定是否重试投递；调研没有确认 Socket
   Mode 的回执是否也有 3 秒窗口（U2），因为回执在任何业务处理之前发出，本设计不依赖这个窗口。
   回执发送失败只记 warn，事件照常处理。
4. `type === 'disconnect'`：记下 `reason`，以 4000 关闭这条连接。`link_disabled` 表示应用设置里
   关掉了 Socket Mode [S23]，属于致命错误；其它 reason（`warning`、`refresh_requested` [S23]）
   关闭后由连接循环重连。
5. `type === 'events_api'` 且 `payload.type === 'event_callback'`：把 `payload` 交给 `onEvent`；
   其它帧（交互、slash command 等）回执后忽略。

`closed` 的 `reason` 优先取 `disconnect` 帧里的 reason，否则取关闭事件带的 reason。Slack 也可能
不发 `disconnect` 帧而直接关闭连接（例如网络断开），同样走 `closed` → 重连；关闭原因里含
`link_disabled` 时按致命处理。连接关闭之后到达的帧不再交给 `onEvent`。

**断线后的处理**。重连等待取序列 1 秒 → 3 秒 → 5 秒 → 10 秒 → 30 秒，每次失败后取下一档，
收到 `hello` 后回到第一档；等待可被 `stop` 立即中断。断线期间已经回执的事件不会再来（这时被
投递并回执的消息就丢失了）；没有回执的事件 Slack 会重试投递 [S25]，重连后可能再次收到，runtime
按 `event_id` 去重（§3.6）。不主动刷新连接：Slack 每隔几小时会发 `disconnect` 让应用重连
[S23]，按上面的流程响应即可。一个应用最多同时保持 10 条连接，多连接时每个事件只投给其中任意
一条 [S23][S24]；本 backend 只开一条，README 提醒不要用同一个应用同时运行两个 dsh 进程。

**`stop()` 怎样关闭**：置 `stopped`，以 `close(1000, 'backend stopped')` 关闭当前连接（不等待
关闭事件），中止连接阶段在途的 `auth.test` / `apps.connections.open` 请求，并让等待 `hello` 的
计时和正在进行的重连等待立即结束。`onEvent` 的处理是同步的，`stop` 返回后它第一行就返回，
不可能再调用 `input`；之后到达的关闭事件也不会重连。

**运行时环境**：Node 自带的全局 `WebSocket` 与 `fetch`（本机 Node 24.22 验证可用；全局
`WebSocket` 在 Node 22.4 标为稳定，当时与 `engines.node >=22` 一致；现为 `^24.22.3 || >=26.13.1`，仍满足）。`start` 时发现两者任一不是
函数就抛错。代理不在本设计范围内（§8.2）。

### 3.2 事件订阅与权限

应用需要订阅两个 bot 事件，各需要一个 Bot Token Scope [S31][S32]：

| 事件 | 用途 | Bot Token Scope |
|---|---|---|
| `app_mention` | 频道、私有频道里 `@` 了 bot 的消息 | `app_mentions:read` |
| `message.im` | 私聊里的消息 | `im:history` |

发消息需要 `chat:write` [S28]（三者合称 `REQUIRED_BOT_SCOPES`）。打开 Socket Mode 需要带
`connections:write` 的 App-Level Token（U1，按“需要”处理）。事件能否收到取决于安装时授予的
scope [S25]：权限或订阅没配好时的表现是收不到事件，而不是报错。`auth.test` 的响应若带有
`x-oauth-scopes` 响应头，缺少上述三个 bot scope 就记一条 warn 提示；读不到响应头时不提示。

私聊里的消息不会以 `app_mention` 投递，无论是否 `@` 了 bot [S31]，所以私聊必须订阅
`message.im`。

### 3.3 事件形态与“@ 了 bot”的判定

只处理 `payload.type === 'event_callback'` 的载荷。业务事件在 `payload.event` 里，用到的字段
[S31][S32][S14]：`type`、`channel`、`channel_type`、`user`、`ts`、`thread_ts`、`text`、`subtype`、
`bot_id`、`app_id`；载荷层的 `event_id` 用来去重。

- **群聊**：`event.type === 'app_mention'` 就是“`@` 了 bot”的事实。Slack 只在 bot 被直接提及时
  投递这个事件 [S31]；事件里没有单独的 mention 列表，正文 `text` 里保留着 `<@U…>` 原文，需要
  自己剔除 [S31]。正文里出现 `@机器人名` 这样的普通文字不等于提及。
- **私聊**：`event.type === 'message'` 且 `event.channel_type === 'im'` [S32]。私聊里的每条用户
  消息都是输入，不看正文。
- 其它事件类型（`message.channels`、`reaction_added` 等，即使误订阅）一律忽略。

**bot 的 user id 从哪里来**：`start` 时用 Bot Token 调 `auth.test`，取响应的 `user_id` [S6]。
这是 dsh-im 的做法，官方方法页调研没有抓取（U11），因此响应里没有 `user_id` 时按致命错误处理
（§8.1）。连接只会在拿到 user id 之后建立，所以处理事件时它一定已知。

### 3.4 `normalizeInbound` 的顺序与剔除 `@bot`

`normalizeInbound(payload, botUserId)` 是纯函数，依次：

1. `payload.type` 不是 `event_callback`，或 `event_id` 不是字符串，或 `event` 不是对象 → `null`。
2. 按 §3.3 判定事件类型：`app_mention` 为群聊，`message` + `channel_type === 'im'` 为私聊，
   其它 → `null`。
3. `channel`、`user`、`ts` 任一不是非空字符串 → `null`。`text` 不是字符串（纯附件的事件没有
   这个字段）时按空串处理。
4. `subtype` 存在且不是 `file_share` → `null`：编辑、删除、加入频道、线程广播等消息都不是输入。
   `file_share` 是带说明文字的文件分享，按文字处理 [S14]。
5. `bot_id` 或 `app_id` 存在，或 `user` 等于 bot 的 user id → `null`：其它 bot 和本 backend
   自己的消息不是输入。
6. 取正文：群聊先在原始 `text` 上剔除 bot 的提及（见下），再做实体解码；私聊只解码。`trim()`
   后为空且没有 `files` → `null`（只发了一个 `@bot`、纯表情）。
7. `thread_ts` 是非空字符串时记为 `threadTs`，否则为 `null`；返回 `Inbound`。

**剔除 `@bot`**（`stripBotMention`）：只对群聊的正文做，删除其中**所有**指向 bot 的提及
`<@botId>` 与旧写法 `<@botId|名字>`，比较时不区分大小写。其它用户的 `<@U…>` 不动，所以
`hi <@bot> <@alice>` 变成 `hi <@alice>`；删掉后留下的空格不合并，`hey <@bot> please` 变成
`hey  please`，最后整体 `trim()`。私聊的正文不做剔除（合同 §5“DM 文本不按 mention 处理”）。

**先剔除再解码的理由**：Slack 把正文里字面的 `&`、`<`、`>` 编码成 `&amp;`、`&lt;`、`&gt;`
[S30]，而提及里的 `<` 是原样的。在原始 `text` 上，`<@…>` 只可能是真正的提及；先解码再剔除的话，
用户照字面输入的 `&lt;@botId&gt;` 也会被当成提及删掉。

**实体解码的顺序**（`decodeSlackText`，对应 U10）：先 `&lt;` → `<`、`&gt;` → `>`，最后
`&amp;` → `&`，等价于一次性解码：用户照字面输入的 `&lt;` 在正文里是 `&amp;lt;`，这样得到
`&lt;`，而先解 `&amp;`（dsh-im 的做法 [S13]）会把它再解成 `<`。

### 3.5 线程与引用

Slack 的“回复某条消息”是在线程里发消息：线程里的每条消息都带 `thread_ts`，它的值是线程根
消息的 `ts` [S14][S25]，事件里没有被回复消息的正文 [S31][S32]。本设计的处理：

- **线程是窗口身份的一部分**：窗口 = `{ channel, threadTs }`，`threadTs` 为 `null` 表示频道（或
  私聊）的根部。根部消息与每个线程各是一个窗口；输出发到线程窗口时带 `thread_ts`
  （§4.2）。同一频道里根部与线程、两个不同线程之间互不相同。
- **不拼引用块**。合同 §6 允许引用内容缺失时省略引用块；要拿到被引用的正文必须另外调用
  `conversations.history` 或 `conversations.replies`，为此要多申请 `channels:history`、
  `groups:history`，多一次网络请求，并且在调用 `input` 之前等待它，会打乱“按到达顺序进入核心”
  的保证。而且 `thread_ts` 指向线程根，不一定是用户回复的那条消息，取到的内容也未必是用户
  想引用的。所以线程回复只用来确定窗口，模型看不到被回复消息的正文。README 的“引用”一栏写
  “不支持”，并说明：在线程里回复时，模型看不到被回复消息的正文；需要引用时请把文字贴进正文。
- **不区分“回复 bot 的消息但不 @”**：频道线程里的消息同样要是 `app_mention` 才处理。

**backend 不主动开线程**。合同把线程列为可选；本设计支持“在线程里收、在线程里发”，但不在收到
根部 `@` 时自动开线程回复（旧实现的做法）。原因：若每条根部 `@` 都以自己的 `ts` 为根开线程，每条
根部 `@` 就各是一个窗口，同频道里的第二条根部 `@` 会被窗口过滤静默忽略，用户得到的是“第二次
提问没有回应”。现在的规则更直白：在哪里 `@` bot，输出就在哪里。

### 3.6 `/set-window-here`、去重、`allowedUsers` 与窗口过滤

runtime 的 `onEvent` 是同步函数，顺序固定；`input` 在它的同步段被调用，两条消息调用 `input` 的
先后就是它们到达的先后。

```ts
function onEvent(payload: unknown) {
  if (stopped || botUserId === null) return
  const inbound = normalizeInbound(payload, botUserId)
  if (inbound === null) return
  if (seen.has(inbound.eventId)) return           // 去重，见下
  remember(inbound.eventId)
  const target = { channel: inbound.channel, threadTs: inbound.threadTs }

  // 1. allowedUsers：非空时 senderId 必须在名单里
  if (config.allowedUsers.length > 0 && !config.allowedUsers.includes(inbound.senderId)) {
    warn(`ignored message from user ${inbound.senderId}: not in allowedUsers`)
    return
  }

  // 2. 截获命令：剔除 @bot 之后、trim 后的正文恰好等于命令
  if (inbound.body === '/set-window-here') {
    pin = target
    sendReceipt(target)     // 不等待，不调用 input
    return
  }

  // 3. 窗口过滤：已固定时其它窗口静默忽略；未固定时把本条所在的窗口固定
  if (pin !== null && !sameWindow(pin, target)) return
  pin ??= target

  // 4. 送入核心
  info(`accepted ${inbound.direct ? 'DM' : 'channel'} message from user ${inbound.senderId}`)
  void input(inbound.body)
}
```

- **命令识别**：按 README §4。本 backend 不拼引用块，所以命令就是剔除 `@bot`、解码、`trim()`
  之后的正文本身：频道里的 `<@bot> /set-window-here` 剔除后恰好等于命令，带参数、多余文字或
  换行的按普通输入处理；私聊里不做剔除，要直接发 `/set-window-here`。
- **放行顺序**：`allowedUsers` 先于截获，截获先于窗口过滤，所以任何窗口里的命令都能重新固定；
  同一窗口重复执行也固定并发回执。
- **去重**：`seen` 是最近 1000 个 `event_id` 的集合，超出后删最旧的，只在内存里。`event_id`
  在所有工作区内唯一 [S25]；Slack 会对没有回执的事件重试投递 [S25]，没有去重同一条用户消息
  可能进入核心两次。
- **`allowedUsers` 按 Slack member id 匹配**：配置里写 `U…` / `W…` 形式的 id，与 `event.user`
  原样比较。事件里没有 username，也不查询 `users.info`。
- **日志**：每条进入 `input` 的消息记一条 info，含私聊或频道与发送者 id。它是用户确认“已连上”
  和查自己 member id 的办法（§6）。
- 被 `normalizeInbound` 拒绝、不在白名单、来自其它窗口的消息都不调用 `input`，也不改变窗口；
  窗口决策发生在调用 `input` 之前，核心在处理这条输入时同步触发的 `send` 能看到新窗口。

## 4. 出站数据流

### 4.1 输出点

输出点就是 `pin`（§3.6），只在内存里。`send` 在开始执行时读取它：之后重新固定时，在途的 `send`
仍发往旧窗口，之后的 `send` 发往新窗口。没有 `pin`、未 `start`、已 `stop`，或参数不是数组时，
`send` 直接返回 `false`；有输出点时空气泡 `[]` 返回 `true`（对应今天的空字符串）。

### 4.2 目标怎样指定

发送一律调用 `chat.postMessage`，用 Bot Token，scope `chat:write` [S28]。目标由窗口决定：

| 窗口 | 请求里的 `channel` | 请求里的 `thread_ts` | 用户看到的位置 |
|---|---|---|---|
| 私聊根部 | 事件里的 `channel`（`D…`） | 不发送 | 私聊主视图 |
| 私聊的线程 | 同上 | `thread_ts` | 该私聊线程 |
| 频道 / 私有频道根部 | 事件里的 `channel`（`C…` / `G…`） | 不发送 | 频道主视图 |
| 频道的线程 | 同上 | `thread_ts` | 该线程 |

`channel` 直接用事件里给的会话 id，`thread_ts` 填窗口的 `threadTs`（线程根消息的 `ts` [S28]）。
bot 必须在目标会话里：新应用默认不能在所有公开频道发言，需要把 bot 邀请进频道 [S28]。不发送
`reply_broadcast`、`blocks`、`attachments`。

### 4.3 分段与逐条发送

`send(bubble)` 与固定回执共用 `launch` 与 `deliver`；文字部件走下面的分段循环（`deliverText`），媒体部件见 §11.6：

```ts
async function deliver(text: string, target: Target, deadline: number, signal: AbortSignal,
                       maxRateLimitRetries: number): Promise<boolean> {
  for (const chunk of segmentText(neutralizeMentions(text), TEXT_MAX)) {
    if (stopped || signal.aborted || clock.now() >= deadline) return false
    if (!(await post(chunk, target, deadline, signal, maxRateLimitRetries))) return false
  }
  return true
}
```

- 每段的请求体固定为

  ```json
  { "channel": "<窗口的 channel>", "text": "<这一段的文本>", "mrkdwn": false,
    "unfurl_links": false, "unfurl_media": false, "thread_ts": "<仅线程窗口>" }
  ```

  `mrkdwn` 取 `config.markdown`（§7.3）。Slack 默认会展开消息里的链接 [S28]；`unfurl_*` 关闭后，
  回答里的链接不会展开成预览卡片。不发送 `parse`（U4：官方对它与 `mrkdwn` 的关系说法自相矛盾
  [S28]）和 `link_names`（默认不启用 [S28][S30]）。
- `neutralizeMentions` 在分段**之前**对整条逻辑消息执行（§7.3），这样一段的长度按最终发送的
  文本计算，控制序列也不会被切在两段之间。
- `TEXT_MAX = 3900`，按 UTF-16 code unit 计（§7.1）；分段规则由共享模块保证。核心保证 `send`
  串行调用（合同 §1），所以这里没有队列，调用顺序就是气泡顺序。`text` 为空或只有空白时不产生
  气泡，返回 `true`；部分分段已发出、后续分段失败时返回 `false`，已发出的气泡不撤回。

### 4.4 发送节奏与 429

Slack 对 `chat.postMessage` 的限制是每个频道约每秒 1 条，不论通过什么途径发送；允许短时突发，
但不保证突发部分的消息一定被保存或显示；超出时返回 HTTP 429 与 `Retry-After` 响应头（秒）
[S29]。文字的每一段与文件分享消息（§11.6 第 ③ 步）都经 `post` 发出，规则有三条：

- **本地控制发送节奏**：`post` 记着每个频道下一次可发送的时刻。每次发送前先**预约**：取
  “当前时刻与记录的时刻中较晚者”作为本次的发送时刻，并把记录改成它加 `MIN_POST_INTERVAL_MS`
  （1000 毫秒），然后等到发送时刻再发。预约在等待之前完成，所以固定回执与在途的 `send` 同时
  进入 `post` 时会拿到不同的时刻，不会一起发出；连续两次 `send`、一条逻辑消息的连续分段之间
  也因此自动间隔 1 秒。不做更复杂的预算：Slack 没有可查询的额度接口（U8），工作区级的另一条
  限制没有公开数字 [S28]，都交给 429 处理。
- **只有限流才重发**。`api.postMessage` 抛出的错误带 `retryAfterMs`（HTTP 429，或 HTTP 200 但
  `error` 为 `ratelimited` / `rate_limited`，两种形状都按限流处理）时：等待 `retryAfterMs`
  （响应里没有或无法解析时按 1000 毫秒），然后重发同一段。这时平台明确没有创建消息，重发不会
  产生重复气泡。重发次数由参数 `maxRateLimitRetries` 限制：`send` 不另设上限（由截止时间约束），
  固定回执传 1（限流时最多重发一次），在 README §4 允许的范围内（“遇到平台限流时，可以按平台
  给出的等待时间、在超时范围内重发；其它失败不重试”）。用完次数，或等待会让这次调用超过截止时间
  （§4.5）时，记 warn 并返回 `false`。
- 其它失败（HTTP 4xx、`ok: false` 的其它错误码、5xx、网络错误、超时、被中止）不重试——请求
  可能已经到达平台，重发可能重复——记 warn 并返回 `false`（§8.1）。

### 4.5 有限时间返回

- **截止时间**：每次 `send`（以及每条回执）从调用起有 60 秒（`SEND_DEADLINE_MS`），覆盖本地
  节奏的等待、全部分段与 429 等待。单个 HTTP 请求另有 15 秒超时（`HTTP_SEND_TIMEOUT_MS`），
  所以网络不通时远早于 60 秒就返回 `false`。
- **放弃只有一种机制**：`launch` 为这次调用建一个 `AbortController` 并登记进 `active`，用
  `clock.sleep(SEND_DEADLINE_MS)` 起一个到截止时间的计时；`stop()` 和计时到期做的都是
  `controller.abort()`。`api.postMessage` 收到的 `signal` 一旦中止，请求真正停下；同时 `send`
  返回的 `Promise.race`（`deliver(...)` 对上“`signal` 中止即 `false`”）立刻变成 `false`，不依赖
  `fetch` 是否响应中止信号。`deliver` 与 `post` 在每次等待和发送之前检查 `signal.aborted` 与
  剩余时间；计时在这次调用结束时取消。
- 按 1 秒一条的节奏，60 秒内发不完的段不会发出，`send` 返回 `false`。段数不另设上限。

### 4.6 `stop`

```ts
async function stop() {
  if (stopped) return
  stopped = true
  connectionAbort.abort()                    // 连接阶段的在途请求、hello 计时、重连等待立即结束
  socket?.close(1000, 'backend stopped')
  for (const controller of active) controller.abort()   // 在途 send 的 race 变为 false；回执被放弃
  active.clear()
}
```

`stop` 返回后 `onEvent` 的第一行就会返回，不可能再调用 `input`。`imi_backend_stop` 先把模块变量
清空再调用 `runtime.stop()`，之后的 `send` 直接返回 `false`。`stop` 可重复调用。

平台限制：`close()` 只是发出关闭帧并等待对端回应。对端不应答时（例如断网时停止），Node 的全局
`WebSocket` 没有强制断开底层连接的手段，这条 TLS 连接会一直占住事件循环，直到对端或网络层
超时。`stop` 不等待它，但 dsh 进程的退出可能因此被拖延。

### 4.7 固定回执

`sendReceipt(target)` 不等待地调用 `launch('[窗口] 已固定在此处。', target, 1)`，结果为 `false`
且不是 `stop` 导致时记一条 warn。回执与 `send` 不串行，但共用 `post`，所以回执同样遵守每个
频道 1 秒一条的节奏，并且只在限流时按 `Retry-After` 等待后重发一次（受回执自己的 60 秒截止
时间约束），其它失败不重试。失败不回滚已经完成的固定；`stop` 时在途的回执被中止。回执不经过
核心，不产生核心事件。

### 4.8 `start`

```ts
async function start() {
  await identify()      // auth.test：致命错误 → 抛错；网络错误 → warn，稍后由连接循环重试
  void runLoop()        // 立即执行第一次 connectOnce()，之后按需重连
}
```

`identify()` 调用 `api.authTest`（10 秒超时），成功时保存 `user_id`，并在 `x-oauth-scopes` 可读
而缺少 §3.2 的三个 bot scope 时记 warn。失败时按 §8.1 的分类：致命错误抛出
`Error('dsh-imi slack: the bot token was rejected (<Slack 返回的错误信息>); check the environment variable that holds it')`
让插件加载失败；暂时性错误只记 warn，`user_id` 留空，连接循环在建立连接之前会重试
`auth.test`。这样在正常路径上 `auth.test` 只调用一次。

`imi_backend_start` **只在 `runtime.start()` 成功返回之后才给模块变量赋值**。抛错的路径上还没有
建立任何连接；核心在 `imi_backend_start` 抛错时不会调用 `stop`，所以不需要、也没有清理步骤，
模块变量保持为空，之后的 `send` 返回 `false`。

App-Level Token 的问题发生在 `apps.connections.open`，此时 `start` 已经返回，所以只出现在日志里
（§8.1）；README 据此提醒用户看 `ready as …` 这条日志，或先用检查脚本（§6.2）验证。

## 5. 配置

### 5.1 读取的键

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `botTokenEnv` | 可选 | `DSH_IMI_SLACK_BOT_TOKEN` | 存放 Bot Token（`xoxb-` 开头）的环境变量名 |
| `appTokenEnv` | 可选 | `DSH_IMI_SLACK_APP_TOKEN` | 存放 App-Level Token（`xapp-` 开头）的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许使用的 Slack member id 列表（`U…` / `W…`）；空表示不限制 |
| `markdown` | 可选 | `false`（核心的默认值） | 核心配置键；backend 只读它是否为 `true`，决定请求里的 `mrkdwn`（§7.3） |

未知键与其它核心键忽略。类型不对时 `imi_backend_start` 抛出带键名的错误，插件加载失败。显式
写成 `allowedUsers: null` 是配置错误，不等于“不限制”。

### 5.2 凭据

两个 token 只从环境变量读取（名字由 `botTokenEnv`、`appTokenEnv` 指定），不接受写进 YAML。
校验：非空、不含空白字符、分别以 `xoxb-` 与 `xapp-` 开头（官方规定的前缀 [S35][S33]）。
不满足时抛错，错误信息只含变量名与期望的前缀，不含 token。前缀检查能发现两个 token 填反的
常见错误，也意味着开启了轮换的 token（前缀变为 `xoxe.xoxb-` / `xoxe.xapp-` [S34][S33]）不被
支持；README 写明不要打开 token 轮换（打开后不能关闭 [S33][S34]）。token 只出现在
`Authorization` 请求头里，`api.ts` 的错误信息与日志都不含请求头、请求体、token 和带票据的
WebSocket 地址；请求使用 `redirect: 'error'`，避免带着 token 跟随重定向。

### 5.3 写成常量、不做成配置的项

| 常量 | 值 | 说明 |
|---|---|---|
| Web API 地址 | `https://slack.com/api/` | Slack 只此一处；不提供 `apiBaseUrl` |
| `TEXT_MAX` | 3900 | 分段上限（UTF-16 code unit），§7.1 |
| `SEND_DEADLINE_MS` | 60 000 | 一次 `send` 或一条回执的总预算 |
| `HTTP_SEND_TIMEOUT_MS` | 15 000 | 单个 `chat.postMessage` 请求的超时 |
| `HTTP_SHORT_TIMEOUT_MS` | 10 000 | `auth.test` 与 `apps.connections.open` 的超时 |
| `HELLO_TIMEOUT_MS` | 15 000 | 建立连接后等待 `hello` 的时间 |
| `MIN_POST_INTERVAL_MS` | 1000 | 同一频道两次发送的最小间隔，§4.4 |
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 一个入站媒体「响应头 + 正文流」的上界，§11.2 |
| `UPLOAD_TIMEOUT_MS` | 120 000 | 上传第 ② 步字节 POST 的上界，§11.2 |
| `MEDIA_BUDGET_MS` | 150 000 | 每个出站媒体部件给本次 `send` 追加的截止时间，§11.2 |
| `UPLOAD_MAX_BYTES` | 1 073 741 824 | 出站预检：`stat.size` 超过 → 占位，不发请求，§11.2 |
| `FILE_HOST` / `FILE_PATH_PREFIX` | `files.slack.com` / `/files-pri/` | 入站下载 URL 的守卫（host 精确相等），§11.2 |
| `UPLOAD_HOST` / `UPLOAD_PATH_PREFIX` | `files.slack.com` / `/upload/` | 第 ② 步 `upload_url` 的守卫，§11.2 |
| 限流等待 | `Retry-After` 换算的毫秒数，缺省 1000 毫秒 | §4.4 |
| 重连等待 | 1 s、3 s、5 s、10 s、30 s | §3.1 |
| 去重容量 | 1000 个 `event_id` | §3.6 |

旧实现里的 `sendTimeoutMs`、`connectTimeoutMs`、`apiBaseUrl` 不再是配置项：没有必须可调的理由，
出了问题也只需要一个稳妥的固定值。

## 6. 登录

不需要扫码。用户要做的步骤（README 按此写，均来自调研 §3 [S23][S21][S28][S31][S32]）：

1. 打开 `https://api.slack.com/apps?new_app=1`，点 **Create New App**，按提示填 App Name 并
   选择工作区 [S23][S34]。
2. 确认应用带有 bot user：`app_mention` 要求应用配置并安装了 bot user [S31]。
3. 在 **Socket Mode** 页打开 **Enable Socket Mode**；打开后事件只走 WebSocket，不需要 Request
   URL [S23]。
4. 在 **Basic Information** 页底部的 **App-Level Tokens** 处生成一个 token，scope 选
   `connections:write`，得到以 `xapp-` 开头的 App-Level Token [S23][S27][S33]。
5. 在 **OAuth & Permissions** 页添加 Bot Token Scopes：`app_mentions:read`、`chat:write`、
   `im:history`（§3.2）。
6. 在 **Event Subscriptions** 页的 **Subscribe to bot events** 里添加 `app_mention` 与 `message.im`。
7. 把应用安装到工作区，在 **OAuth & Permissions** 页得到以 `xoxb-` 开头的 Bot Token [S35]
   （安装按钮的确切名称调研没有核到 [S21]）。之后新增 scope 或事件时需要重新安装并重启 dsh
   [S21]。
8. 要在频道里使用：在频道里执行 `/invite @应用名` [S21]。私聊不需要邀请，在 Slack 的 Apps 里
   打开应用的 Messages 标签即可；看不到这个标签时，在 **App Home** 页打开 **Messages Tab**
   （dsh-im 的 manifest 带有 `app_home.messages_tab_enabled: true` [S5]）。
9. `export DSH_IMI_SLACK_BOT_TOKEN='xoxb-…'`、`export DSH_IMI_SLACK_APP_TOKEN='xapp-…'`，profile 里设
   `backend: slack`，**不要打开 token 轮换**（§5.2）。
10. 运行 `dsh --profile <name>`：日志出现 `ready as <bot user id>` 说明已连上；私聊 bot 发
    `/status`，收到回复说明链路正常。

### 6.1 用户怎样拿到自己的 member id

设置 `allowedUsers` 需要自己的 Slack member id：先不设白名单启动，给 bot 发一条私聊，从
`accepted DM message from user <id>` 这条 info 日志里读出 id，填进名单后重启。也可以在 Slack
客户端里打开自己的个人资料复制 Member ID。

### 6.2 `login/check.ts` 做什么

**需要这个脚本。** 插件加载时只验证了 Bot Token（§4.8）；App-Level Token、`connections:write`、
Socket Mode 开关、事件订阅这些配置错误只在日志里表现为一条 warn 或“收不到消息”。脚本
`node dist/backends/slack/login/check.js [--json] [--help]` 读与 backend 相同的两个环境变量（改过
`botTokenEnv` / `appTokenEnv` 的用户运行前把值放进默认的两个变量），依次做三件事，任何一步失败
就停止、给出提示并以退出码 1 结束，全部通过时退出码 0：

1. `auth.test`（Bot Token）：被拒说明 Bot Token 无效或已被撤销；响应头 `x-oauth-scopes` 缺少三个
   bot scope 时输出警告（添加后要重新安装应用）。
2. `apps.connections.open`（App-Level Token）：`invalid_auth` 说明 App-Level Token 无效，
   `not_allowed_token_type` 说明两个 token 填反了，其它失败提示确认已开启 Socket Mode、
   App-Level Token 带 `connections:write`。
3. 连接返回的地址并等待 `hello`（15 秒）：失败提示检查本机到 `slack.com` 的网络（含代理）与
   Node 版本。

成功时输出工作区 id、bot 的 user id、三个 scope 是否齐全、应用 id。脚本复用 `src/api.ts` 与
`src/socket.ts`，不打印 token 与带票据的连接地址，不写文件；`main` 接受注入的 `fetch`、
`WebSocket` 工厂与输出流，测试不访问网络。

## 7. 平台限制的应对

### 7.1 单条消息长度

`chat.postMessage` 的 `text` 建议不超过 4000 个字符；更长的文本可能被 Slack 自行拆分，超过
40000 个字符会被截断 [S28]。分段用共享的 `segmentText(text, 3900)`，按 UTF-16 code unit 计：
一段的 UTF-16 长度不小于它的码点数，所以无论按哪种字符单位计数，3900 都不超过 4000；留出 100
的余量只是不把建议值用满。按字节计的可能性很小：那样 40000 个字符的上限对多字节文字就没有
意义。自行分段还避免 Slack 拆分时顺序与 footer 归属不可控。

### 7.2 回复预算

规则见 §4.4、§4.5。没有“主动发送”与“被动回复”的额度区别：bot 在私聊和频道里发消息走同一个
接口，限制按频道计算 [S29]。用户看到的结果：一条回复的分段以每秒一条的节奏连续发出；遇到
工作区级的限流时可能在中途停顿；60 秒内发不完时 `send` 返回 `false`，核心随后发送
`[发送失败] 消息未送达。`。官方没有提供提高额度的途径（U7 [S29]）。

### 7.3 Markdown

Slack 默认按自家的 mrkdwn 语法渲染 `text` [S28][S30]；调用方可以用 `mrkdwn: false` 关闭
[S28]。mrkdwn 与核心输出的 GFM 风格 Markdown 不是同一种语法：粗体一个是 `*x*`、一个是
`**x**`，mrkdwn 没有标题、表格、专门的列表语法 [S30]。核心的 `markdown` 配置键含义是“输出使用
markdown 模式”，它只改变核心输出文本的形状，启动时随配置传给 backend。对应关系：

| `markdown` | 请求里的 `mrkdwn` | 用户在 Slack 里看到的 |
|---|---|---|
| `false`（默认） | `false` | 纯文本：所有字符原样显示，不解释任何格式 |
| `true` | `true` | 部分渲染：围栏代码块、行内代码、`> ` 引用块按 mrkdwn 渲染 [S30]；`**粗体**`、`-` 列表、表格、`---` 分隔线按原文显示（mrkdwn 的写法不同或没有对应语法 [S30]）；正文里成对的 `_` 可能被显示成斜体 |

- **不做 GFM → mrkdwn 的转换。** 要正确转换必须识别代码围栏与行内代码、避免改写其中的内容，
  还要处理 mrkdwn 对 `&`、`<`、`>` 的转义规则 [S30]，是一份完整的转换器；任何一处转换错了
  只会让显示变乱，收益与代价不相称。
- **默认纯文本的理由**：核心在 `markdown: false` 时输出的是按终端排版的纯文本，其中会出现
  `_`、`~`、`*`、`<`、`>`、`&` 这些在 mrkdwn 里有含义的字符（文件名里的下划线、`~/路径`、
  代码里的 `<`），打开渲染只会让它们被意外改写。`markdown: true` 时原样发送则是用户主动选择
  的：代码块是其中最有价值的部分，其余标记按原文显示只是不够美观。
- **两种模式下都先执行 `neutralizeMentions`**。出站文本来自模型，可能带着用户输入里的
  `<@U…>`，不能让它真的提及别人；`<!channel>`、`<!here>`、`<!everyone>` 会通知整个频道 [S30]，
  更不能让它生效。官方没有说明 `mrkdwn: false` 是否也让这些控制序列失效（U3），所以不论哪种
  模式都改写。**改写只针对 Slack 控制序列的真实形状**：`<@` 后面紧跟以 `U` 或 `W` 开头的 id，
  以及 `<!` 后面紧跟小写名称、并以 `>` 或 `^` 接续的写法；把其中的半角 `<` 换成全角 `＜`
  （U+FF1C）。`<!DOCTYPE html>`、`<!-- -->`、`<div>` 这类 HTML / XML 代码不符合这两种形状，
  原样发送，默认纯文本模式下用户复制到的代码不会被改坏。README 写明：输出里出现 `＜@`、`＜!`
  是这一改写的结果。正文其它位置的 `<`、`>`、`&` 不动；`markdown: true` 时它们仍是 mrkdwn 的
  控制字符 [S30]，例如形如 `<https://…|文字>` 的文本会显示成链接，只是外观差异。
- 分段可能切在代码块中间，各段独立渲染，后一半会失去代码块样式——共享分段模块不识别代码
  围栏，本 backend 不另做处理，README 写明。

## 8. 错误处理

尺度：记日志（只用 `logger.info` / `logger.warn`，核心的 `BackendLogger` 只有这两级）、返回
`false`、让插件加载失败；不自建重试框架。唯一的后台重连是连接循环（§3.1），它是合同 §4 要求
backend 承担的职责。日志前缀 `[dsh-imi:backend:slack]`；不再重连的致命情况也用 warn，消息以
`fatal:` 开头，便于在日志里检索。不打印 token、带票据的连接地址和消息正文。

### 8.1 各失败路径

本表是失败路径的唯一权威描述，其它各节只引用它。连接阶段（`auth.test`、`apps.connections.open`、
等待 `hello`）的错误分两类：

- **暂时性错误**：网络错误、超时、限流（HTTP 429 或 `ratelimited`）、HTTP 5xx、不在下面名单里的
  其它 `ok: false` 错误码（例如 Slack 自己的临时故障 `internal_error`）。记 warn，按退避重试。
- **致命错误**：HTTP 401、403；`ok: false` 且错误码属于 token 或权限类——`invalid_auth`、
  `not_authed`、`token_revoked`、`account_inactive`、`token_expired`、`not_allowed_token_type`、
  `missing_scope`、`missing_args`；`auth.test` 的响应里没有 `user_id`；`apps.connections.open`
  返回的地址不是 `wss:`；`disconnect` 或关闭原因是 `link_disabled`。记 `fatal:` warn 并停止重连，
  用户修正配置后重启 dsh。发生在 `start` 里的致命错误直接让插件加载失败（§4.8）。

| 路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context` 缺 `logger` 或 `input` | `start` 抛错 | 插件加载失败 |
| 配置键类型错误；环境变量里没有 token、token 含空白或前缀不对 | `start` 抛错，信息含键名、变量名与期望的前缀 | 插件加载失败 |
| 运行环境没有全局 `WebSocket` 或 `fetch` | `start` 抛错，提示需要 Node 22.4 以上 | 插件加载失败 |
| `auth.test` 的致命错误（§4.8） | `start` 抛错，提示检查 Bot Token 所在的环境变量 | 插件加载失败 |
| `auth.test` 的暂时性错误 | `start` 记 warn 后继续启动；连接循环在建立连接前重试 | 日志 |
| `auth.test` 的响应头缺少 bot scope | 记 warn，列出缺少的 scope；不阻断启动 | 日志 |
| `apps.connections.open` 的致命错误 | 记 `fatal:` warn（含 Slack 错误码与处理办法）；停止重连 | 日志；聊天里没有回应。建议运行检查脚本 |
| `apps.connections.open` 的暂时性错误 | 记 warn（含错误码和提示：确认已开启 Socket Mode、App-Level Token 带 `connections:write`，或运行 `node dist/backends/slack/login/check.js`），按退避重试 | 日志，间隔不超过 30 秒 |
| 连接暂时中断：15 秒内没有收到 `hello` 或在那之前被关闭、连接以其它原因断开、收到 `disconnect`（`link_disabled` 除外） | 记 warn，关闭这条连接，按退避重连并重新取连接地址 | 日志，间隔不超过 30 秒 |
| 收到 `disconnect` 且 reason 为 `link_disabled`，或关闭原因含 `link_disabled` | 记 `fatal:` warn，提示在应用设置里重新开启 Socket Mode；停止重连 | 日志；聊天里没有回应 |
| 连接循环里出现意外异常 | 记 warn，按退避继续 | 日志 |
| 收到无法解析的帧；事件回执发送失败 | 记 warn；帧被忽略，事件照常处理 | 日志 |
| 非白名单用户的消息或命令 | 忽略，记 warn（含发送者 id，方便设置白名单） | 日志 |
| 其它窗口的普通消息 | 静默忽略 | 无（README 约定） |
| `send`：限流（HTTP 429 或 `ratelimited`） | 按 `Retry-After` 等待后重发（`send` 受截止时间约束，回执最多一次），记 warn；等待会超出截止时间时不再等待，返回 `false` | 通常无感；失败时聊天里的 `[发送失败]`、日志 |
| `send`：`not_in_channel` / `no_permission` | 不重试，返回 `false`，记 warn 提示把 bot 邀请进该频道 | 同上 |
| `send`：`invalid_auth` | 不重试，返回 `false`，记 warn 提示检查 Bot Token（可能已被撤销） | 同上 |
| `send`：其它 API 错误（含线程相关错误，如 `restricted_action_thread_only_channel` [S28]）、网络错误、超时 | 不重试，返回 `false`，记 warn（含方法名、状态码、Slack 错误码） | 同上 |
| `send`：请求不响应中止 | 截止时间到时中止请求并在 60 秒内返回 `false` | 同上 |
| 固定回执发送失败 | 只在限流时等待重发一次，其它失败不重试；只记 warn，窗口固定仍然生效 | 日志 |
| `stop` 时的在途 token 校验、`send` / 回执 | 中断后不记日志；`send` 返回 `false`，回执放弃 | 无 |

### 8.2 调研中“未确认”或互相冲突的事项：取舍

对应调研 §1.4 的 U1–U12 及调研中其它没有把握的事实；出错时的表现见 §8.1。

| 事项 | 取舍 |
|---|---|
| U1 `apps.connections.open` 是否需要 `connections:write`（方法页与 scope 页说法冲突 [S26][S27]） | 按“需要”处理：登录步骤要求 App-Level Token 带 `connections:write` |
| 没有开启 Socket Mode 时 `apps.connections.open` 的错误码（调研没有确认 [S21]） | 不猜测错误码：不在致命名单里的按暂时性错误重试，warn 里带提示；检查脚本第 2 步给出同样的提示 |
| 致命错误码名单的出处：名单取自 `apps.connections.open` [S26] 与 `chat.postMessage` [S28] 两份错误表，`auth.test` 是否返回其中每一个未确认 | 名单不全时只会多重试，不会误停；`internal_error` 这类平台临时故障因此不会被当成致命错误 |
| U2 Socket Mode 的回执是否受 3 秒窗口约束 | 不依赖窗口：收到帧先同步回执，再做任何处理（§3.1） |
| U3 `mrkdwn: false` 是否让 `<@U…>`、`<!channel>` 失效 | 两种模式下都改写控制序列的真实形状（§7.3） |
| U4 `parse` 与 `mrkdwn` 的关系（官方原文自相矛盾 [S28]） | 不发送 `parse`；只用 `mrkdwn` 布尔值 |
| U5 安装按钮的名称（官方页未核到 [S21]） | README 描述按钮所在页面与作用，不依赖确切名称 |
| U6 工作区能否强制 token 轮换 | 不支持轮换：token 前缀不是 `xoxb-` / `xapp-` 时 `start` 抛错（§5.2） |
| U7 能否申请提高额度（官方没有提供途径 [S29]）、U8 是否存在 `conversation.usage` 一类的额度接口（官方页面没有这个名字 [S28][S29]） | 不涉及：不做额度预检，本地节奏加 429 等待，README 建议合并气泡 |
| U9 `chat.postMessage` 是否会返回 `msg_too_long`（方法页的错误表里没有 [S28][S36]） | 按 3900 分段，正常不会触发；若返回，按普通发送失败处理，不重试 |
| U10 入站文本的实体解码顺序（dsh-im 先解 `&amp;`，本仓库旧文档后解 [S13]） | 先 `&lt;`、`&gt;`，后 `&amp;`，即一次性解码（§3.4）；以官方“三个字符各编码一次”的说法 [S30] 为准 |
| U11 `auth.test` 的响应字段、`message.channels` / `groups` 的 scope、文件上传接口（官方页未抓取 [S6][S10][S21]） | 只用到 `auth.test` 的 `user_id`，没有它视为致命错误；不订阅频道普通消息，不做文件上传 |
| U12 流式接口的 scope 与速率档位 | 不使用流式接口 |
| 4000 的计数单位（官方没有写明） | 按 UTF-16 计的 3900（§7.1） |
| 限流的两种形状（HTTP 429，或 HTTP 200 + `ratelimited` / `rate_limited`，对应关系官方没有写明 [S28]） | 两种都按限流处理（§4.4） |
| 核心的 `**粗体**`、`-` 列表在 Slack 里的实际显示（未实测） | 不依赖；README 按 mrkdwn 的语法说明哪些会渲染（§7.3） |
| 未上架应用按 Tier 1 限额 [S29] 是否适用于自建应用 | 本 backend 只调用 `auth.test`、`apps.connections.open`（Tier 3 [S26]）与 `chat.postMessage`（按频道计 [S29]），调用量都很低，不受影响 |
| 全局 `WebSocket` 能否走环境变量代理（未核实） | 不内建代理；README 写明运行环境需要能直连 `slack.com` 与 `wss.slack.com` |
| `hello` 里的 `approximate_connection_time` [S23] 能否用于提前刷新连接（未实测） | 不使用；只在 `disconnect` 或关闭后重连 |

## 9. 测试计划

全部用 `node:test` + `node:assert/strict`，不访问真实平台。替身与注入点：

- **`tests/helpers.ts`**：
  - `createFakeApi({ auth?, open?, send? })`：形如 `{ authTest, openConnection, postMessage }`，由
    `createRuntime` 的 `api` 参数注入。`authTest` 按脚本返回身份、抛
    `SlackApiError({ status: 200, code: 'invalid_auth' })`、抛网络错误或挂起；`openConnection` 按
    脚本返回地址、抛 `SlackApiError` 或挂起；`postMessage` 记录 `{ channel, text, threadTs, mrkdwn }`，
    按脚本成功、抛限流错误（带 `retryAfterMs`）、抛其它 `SlackApiError`、或挂起（直到 `signal`
    中止或永远不返回）。
  - `createFakeSocket()`：假 WebSocket，`addEventListener` 登记监听器，`send()` 记录发出的帧；
    测试用 `frame(obj)` 推送服务端帧、`serverClose(code, reason)` 从服务端触发关闭。
    `createFakeWebSocket()` 是交给 `createWebSocket` 的工厂。
  - `createClock()`（`now()`、`sleep()`、`advance()`）：虚拟时钟，`sleep()` 返回的 promise 在测试
    调用 `advance(ms)` 推进过之后才 resolve，用来触发 1 秒节奏的等待、429 等待、重连退避和
    60 秒的截止时间。
  - `silentLogger()` 收集日志；构造私聊、`app_mention`、线程事件的辅助函数。
- **`createSlackApi({ botToken, appToken, fetchImpl })`**：`api.test.ts` 用脚本化的 `fetchImpl`
  检查请求形状与错误归一化。`createRuntime` 的测试传入假 socket 工厂、虚拟时钟、`[5, 10]`
  这样的短退避序列与缩短的 `helloTimeoutMs`。

对应 `backends/README.md` §6：

| §6 条目 | 用例 | 替身 |
|---|---|---|
| 入站过滤 | 私聊消息进 `input`；频道里 `app_mention` 进 `input`；`message.channels`、`reaction_added` 即使到达也不进；其它 bot（`bot_id`）与 bot 自己（`user` 等于 bot id）的消息不进；`message_changed`、`channel_join`、`thread_broadcast` 不进；`file_share` 带文字进、不带文字也进（`[image]` / `[file]`）；没有 `text` 字段的纯附件事件进且不抛错；非白名单用户不进且记 warn；只发 `<@bot>` 时不进；纯表情不进；bot id 尚未知时到达的帧不进 | fake socket 推送构造的 `events_api` 帧 |
| 引用拼装 | 不拼引用块：线程里的消息送入 `input` 的正文不含 `> ` 行；正文里用户手打的 `> ` 行保留；先剔除后解码：正文 `&lt;@botId&gt; hi` 解码后保留字面的 `<@botId>`；`&amp;lt;` 解码为 `&lt;` 而不是 `<` | 同上，检查 `input` 收到的文本 |
| 窗口固定 | 首条有效消息后 `send` 发往该 `{ channel, threadTs }`；其它窗口（另一个私聊、同一频道的根部与线程、两个线程）的消息不进 `input`；`/set-window-here` 在另一个窗口重新固定并回执到新窗口（线程窗口的回执带 `thread_ts`）；`<@bot> /set-window-here` 与 `<@bot>/set-window-here` 都算命令；`/set-window-here now` 进 `input`；非白名单用户的命令被忽略；同一窗口重复执行也回执；在途 `send` 期间用命令重新固定，旧窗口收到剩余分段、新窗口收到之后的 `send`；同一 `event_id` 重复送达只调用一次 `input`；两条消息先后到达时 `input` 的调用顺序与到达顺序一致 | fake api + fake socket，检查 `postMessage` 的目标 |
| 回执 | 文本为 `[窗口] 已固定在此处。`，目标为命令所在窗口；`postMessage` 失败只记 warn，窗口仍已固定；限流时等待后只重发一次，再次限流则放弃；`stop` 时在途回执被放弃，之后不再调用 `postMessage`；回执不调用 `input` | `send` 脚本返回失败、限流或挂起 |
| 发送 | 两条逻辑消息按调用顺序发出；3900×2+100 个字符的消息分成 3 段、顺序不变、`join('')` 等于改写后的原文；每段请求的 `channel`、`threadTs`、`mrkdwn` 正确（根部窗口不带 `threadTs`；`markdown` 为 `false` / `true` 时 `mrkdwn` 相应变化）；`<@U123>`、`<!channel>`、`<!subteam^S1>` 发出时 `<` 变成全角；HTML 代码不被改写：`<!DOCTYPE html>`、`<!-- 注释 -->`、`<div class="a">`、`<a href="#">` 原样发出；同一频道的两次发送在虚拟时钟上相隔至少 1000 毫秒，不同频道不等；回执与在途的 `send` 同时发送时两者相隔 1000 毫秒；没有输出点、未 `start`、已 `stop` 时返回 `false`；`send(42)`、`send(undefined)` 返回 `false`；`send('  ')` 返回 `true` 且不发请求；500、`not_in_channel`、网络错误、超时返回 `false` 且不抛；限流且等待在截止时间内则虚拟时钟推进后重发同一段并返回 `true`；`Retry-After` 超出截止时间返回 `false`；连续限流直到截止时间返回 `false`；请求不响应中止时，虚拟时钟推进到截止时间后 `send` 返回 `false`，替身看到的 `signal` 已中止 | fake api、虚拟时钟 |
| `stop` | `stop` 后推送的帧不再调用 `input`；挂起的 `postMessage` 在 `stop` 后立即以 `false` 结束；当前连接以 1000 关闭；重连等待中的循环立即结束；`imi_backend_stop` 在未 `start` 时是无操作 | 挂起的 `postMessage`、fake socket |
| `send` 不调用 `input` | 在 `await send()` 期间置标志，断言 `input` 从未在标志置位期间被调用 | `input` spy |

另外覆盖本设计特有的行为：

- `index.test.ts`：只导出三个合同函数；缺 `logger` / `input` 抛错；缺 token、token 含空白、前缀
  不对（含两个 token 填反、`xoxe.xoxb-`）抛错且不访问网络，错误信息不含 token；重复 `start`
  抛错；`send` 在 `start` 前返回 `false`；`authTest` 返回 `invalid_auth` 时 `start` 抛错，之后
  `send` 返回 `false`、再次 `start` 可以成功（模块变量没有被留下）；`authTest` 网络错误时
  `start` 成功且记 warn。
- `config.test.ts`：各键的默认值、类型错误、`allowedUsers: null` 报错、`allowedUsers` 的 trim 与
  去重、`markdown` 只在 `=== true` 时为 `true`。
- `api.test.ts`：请求 URL、请求头（两个 token 各用于哪些方法）、`postMessage` 的请求体；
  `x-oauth-scopes` 响应头解析为 `scopes`；HTTP 429（含响应体不是 JSON）与 HTTP 200 + `ratelimited`
  归一化为带 `retryAfterMs` 的 `SlackApiError`，`Retry-After` 缺失或非法时为 1000；网络错误、
  超时、中止、非 JSON 响应、其它 `ok: false` 的 `status`、`code` 正确；错误信息不含 token 与请求体。
- `socket.test.ts`：带 `envelope_id` 的帧先回执再交给 `onEvent`；只有 `events_api` +
  `event_callback` 交给 `onEvent`；`hello` 的 resolve 与两种 reject（超时、先关闭）；`disconnect`
  帧以 4000 关闭且 `closed` 带帧里的 reason；无法解析的帧被忽略并记 warn；`closed` 之后到达的帧
  不再调用 `onEvent`。
- `runtime` 的连接循环：`openConnection` 的暂时性错误按给定的退避序列重试，warn 里带有提示；
  `invalid_auth`、非 `wss:` 地址时记 `fatal:` warn 且不再调用它；连接关闭后重新调用
  `openConnection`（不复用旧地址）并重连，`hello` 后重连计数归零；`link_disabled` 后不再重连；
  `authTest` 在 `start` 时失败（网络）的，在建立连接前重试成功；收到 `hello` 时记
  `ready as …`；连接循环里的意外异常记 warn 后继续重连。
- `login/check.test.ts`（`tests/` 下）：三步都通过时退出码 0；任一步失败时退出码 1 并输出对应
  的提示；缺少环境变量时退出码 1；缺 scope 时输出警告但仍为 0；任何输出都不含 token 与连接地址。
  注入 fake `fetch`、假 socket 工厂与内存输出流。

真机验证（需要两个 token、一个私聊和一个测试频道，不纳入 `node --test`）：登录的十个步骤与
检查脚本、私聊与频道里的 `@`、线程里的收发、`/set-window-here` 在根部与线程里的回执、长回复
的每秒一条节奏与 429 等待、断网后的重连、`markdown` 两种取值下的显示效果（含 `**粗体**`、
列表、表格、代码块、下划线）。

## 10. 与 `backends/README.md` 或合同不一致的地方

1. **`allowedUsers` 按 Slack member id 匹配。** 合同 §5 规定非空时按该 backend 文档定义的用户标识
   匹配，本 backend 定义的标识是 member id，与合同一致：事件里只有 member id，没有 username；
   要按 username 过滤就得为每条消息调用 `users.info` 并多申请一个 scope。README 会写明怎么拿到
   自己的 id（§6.1）。
2. **不拼引用块。** 合同 §6 要求消息引用了另一条消息时在正文前拼引用块，同时允许引用内容缺失
   时省略。Slack 的事件不带被引用消息的正文，本设计据此一律省略（§3.5），线程回复只用来确定
   窗口。
3. **提供 `login/check.ts`。** Slack 没有扫码步骤；提供检查脚本的理由见 §6.2。

除以上三处外，其余都与 README 和合同一致。

## 11. 媒体与引用设计（2026-12-20 追加）

> 状态：**已实现（2026-12-20）**。lead 已定的条目在 §11.1，拍板结果在 §11.10；与正文的出入记在 §11.11。
> 事实依据是 [研究 §9](../research/slack.md#9-媒体与引用开放平台事实与参考2026-12-20-补查)
> （下文 `[S41]`–`[S61]` 沿用该文编号，`[S5]` / `[S10]` / `[S28]` / `[S29]` / `[S31]` / `[S32]` 是 §7 的旧编号）。
> 合同条款：[backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；总设计
> [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。组织方式与
> [dingtalk §13](../../dingtalk/docs/design/dingtalk.md#13-媒体与引用设计2026-12-20-追加)、
> [discord §11](../../discord/docs/design/discord.md#11-媒体与引用设计2026-12-20-追加) 对齐，便于对照；
> 本节只写 slack 特有的部分，§0～§10 描述的文字收发行为不变（§2 的 `Inbound` 形状、§3.6 `handleEvent` 的同步段、
> §4.1 / §4.3 的 `send(text)` 签名、§5.3 的常量表按下文扩展）。
>
> **与 lead 第 3 条的两处出入**（研究 §9.4 / §9.5）：(a) Slack Web API **没有 `files.uploadV2`**——它只是 `@slack/web-api`
> 的便捷方法，内部把文件**整读**进内存 [S60]；`files.upload` 已于 2025-11-12 下线 [S50][S52]。官方现行上传是三步
> `files.getUploadURLExternal` → `POST upload_url`（原始字节流）→ `files.completeUploadExternal`。(b) `chat.postMessage`
> **没有 `files` 参数**（方法页与 SDK 类型都没有 [S55][S60]）；文件分享消息由第 ③ 步 `completeUploadExternal` 带 `channel_id`
> 直接创建，不带 `initial_comment` 就是「不合并 content、单独一条」。本文按官方三步写，是拍板点 1。
>
> **与 lead 第 2 条的关系**：现有实现没有引用概念（§3.5：线程回复只用来确定窗口；`src/runtime.ts:60-61`），按 lead
> 「若没有引用概念则维持现状」，本阶段不拼引用，§11.5「引用带图」因此为空；要不要顺手加线程父消息引用是拍板点 2。

### 11.1 已定（lead 拍板）

1. **一条消息一次 `input`，不合并**。入站 `files[]` 按数组顺序：`mimetype` 以 `image/` 开头 → 带
   `Authorization: Bearer <bot token>` 下载 `url_private_download`（回退 `url_private`）→ 整读
   `{ type:'image', data, mediaType, name }`；其它 → 下载流原样 `context.stage(name, stream)` → `{ type:'file', path, name }`；
   语音 clip / 视频（`audio/`、`video/` 前缀）不下载，留一行 `[语音]` / `[视频]`（拍板后改，§11.11）；下载失败 → 占位。
2. **引用**：维持现状——不拼引用块（§3.5），`input` 不传第二个参数；「被引用消息的 files 下载进 quote 气泡」在本 backend
   没有落点（§11.5）。
3. **出站**：image / file → 官方三步上传（§11.6）→ 第 ③ 步带 `channel_id`（线程窗口再带 `thread_ts`）、**不带
   `initial_comment`** → 文件分享消息单独一条；文字照常 `chat.postMessage`；**不合并 content**；失败原位占位继续、返回 `true`；
   媒体消息同样受 1 s/频道节流与 429 `Retry-After` 约束。
4. **过滤**（白名单 / DM / `app_mention` / 窗口 / `/set-window-here`）全部在同步段完成，通过后才下载 / `stage`。
5. **不做**：语音、视频、重试、断点、清理、外部链接预览；另见 §11.9。

### 11.2 模块与类型

| 文件 | 改动 |
|---|---|
| `src/text.ts` | `Inbound` 多 `files`；新增 `InboundFile` 与 `fileRefsOf(event.files)`；丢弃条件从 `body === ''` 改为 `body === '' && files.length === 0`；`ALLOWED_SUBTYPES` 不变（`file_share` 与无 `subtype` 两种形状都放行，研究 §9.2） |
| `src/api.ts` | `REQUIRED_BOT_SCOPES` 加 `files:read`、`files:write`；`SlackApi` 多 `getUploadUrl` / `uploadBytes` / `completeUpload` / `openDownload`；`call()` 多一个表单编码分支；新增常量 `FILE_HOST` / `FILE_PATH_PREFIX` / `UPLOAD_HOST` / `UPLOAD_PATH_PREFIX` 与两个 URL 守卫 |
| `src/runtime.ts` | `Runtime.send(text)` → `send(bubble)`；`createRuntime` 多 `stage: StageFn` 与测试缝 `uploadTimeoutMs?` / `downloadTimeoutMs?` / `mediaBudgetMs?`；到达序 Promise 链（§11.4）；新增 `processInput` / `bubbleOf` / `pushText` / `download` / `deliverText` / `sendMedia` / `uploadFile`；`post` 改接 `request` 与可空 `target`（§11.11）；`stop()` 中止在途下载 / 上传 |
| `src/index.ts` | `createRuntime({ …, stage })`（`stage` 已在 start 校验）；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`，删掉 `bubbleToText` 的 import；`BackendContext` 两处「暂不 stage / 不带引用」注释按实际改写 |
| `src/config.ts` | 不变 |
| `login/check.ts` | 不改代码：`REQUIRED_BOT_SCOPES` 变长后，第 1 步的 scope 警告自动覆盖 `files:read` / `files:write` |
| `tests/helpers.ts` | 见 §11.8 |

类型（`text.ts`）：

```ts
/** 一条消息里的一个媒体项；kind 在归一化时就定下（纯函数，不下载）。 */
export interface InboundFile {
  readonly kind: 'image' | 'file' | 'voice' | 'video'
  readonly name: string          // name ?? title ?? id ?? 'file'
  readonly mimetype: string      // 小写；空串表示 Slack 没给
  readonly url: string | null    // url_private_download ?? url_private；外部文件 / 没给地址时 null（留给下载阶段占位）
}
export interface Inbound {
  // …现有字段不变
  readonly files: readonly InboundFile[]   // 顺序 = event.files 数组顺序；语音 / 视频也在其中（kind 为 voice / video，不下载）
}
/** event.files → InboundFile[]（§11.3 的表）。 */
export function fileRefsOf(value: unknown): InboundFile[]
```

类型（`api.ts`）：

```ts
export interface SlackApi {
  // …现有 authTest / openConnection / postMessage 不变
  /** files.getUploadURLExternal（表单编码）→ { uploadUrl, fileId }。 */
  getUploadUrl(params: { filename: string; length: number; signal?: AbortSignal; timeoutMs?: number }): Promise<{ uploadUrl: string; fileId: string }>
  /** POST 原始字节到 upload_url（不带 Authorization）；非 200 抛 SlackApiError。body 是 Web ReadableStream，显式 Content-Length。 */
  uploadBytes(params: { uploadUrl: string; body: ReadableStream<Uint8Array>; length: number; signal?: AbortSignal; timeoutMs?: number }): Promise<void>   // content-type 一律 application/octet-stream
  /** files.completeUploadExternal（JSON）→ files[{ id, title }]；创建文件分享消息的就是它。 */
  completeUpload(params: { fileId: string; title: string; channel: string; threadTs?: string | null; signal?: AbortSignal; timeoutMs?: number }): Promise<void>
  /** GET 文件 URL + Bearer；redirect: 'error'；只检查状态，正文流交给调用方（signal 覆盖整个正文）。 */
  openDownload(url: string, signal: AbortSignal): Promise<Response>
}
```

`createRuntime` 的新注入（`import type { BubblePart, StageFn } from '../../../src/backends.js'`）：`stage: StageFn`；可选测试缝
`uploadTimeoutMs?` / `downloadTimeoutMs?` / `mediaBudgetMs?`，缺省即下表常量（不进配置）。

新增常量（`api.ts` / `runtime.ts`，与 §5.3 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `UPLOAD_MAX_BYTES` | 1 073 741 824（1 GiB） | 出站预检：`stat.size` 超过 → 占位，不发请求（平台写「1GB」[S48]，按 1024³ 解释；平台若按十进制卡，多出的 7% 由平台拒绝 → 占位兜底） |
| `UPLOAD_TIMEOUT_MS` | 120 000 | 第 ② 步字节 POST 的上界（dsh-im 三步共用 120 s [S10]） |
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 入站下载「响应头 + 正文流」的总上界（与 telegram / dingtalk 一致）；图片整读与文件 `stage` 都在它之内；每个媒体各自计时 |
| `MEDIA_BUDGET_MS` | 150 000 | 每个出站媒体部件给本次 `send` 追加的截止时间：`stat` + 第 ① 步（≤ 15 s）+ 第 ② 步（≤ 120 s）+ 第 ③ 步（≤ 15 s） |
| `FILE_HOST` | `'files.slack.com'` | 入站下载的唯一 host（**精确相等**；拍板后去掉 `slack.com` 旧地址，§11.11） |
| `FILE_PATH_PREFIX` | `/files-pri/` | 入站下载 URL 的路径前缀（研究 §2.3） |
| `UPLOAD_HOST` / `UPLOAD_PATH_PREFIX` | `files.slack.com` / `/upload/` | 第 ② 步 `upload_url` 的守卫（dsh-im `secureSlackUploadUrl` 同款 [S10]） |
| `SEND_DEADLINE_MS` | 60 000（不变） | 文字部分的预算；媒体按 `MEDIA_BUDGET_MS × 媒体数` 追加（拍板点 4） |

### 11.3 入站：消息形状 → 气泡

`normalizeInbound` 的第 1–3 步不变；第 4 步 `subtype` 规则不变（缺失或 `file_share` 放行，研究 §9.2）；第 5 步不变；第 6 步改为：

```ts
const files = fileRefsOf(event.files)                       // 下表
if (body === '' && files.length === 0) return null          // 纯图片 / 纯文件 / 图 + 文件都是有效输入（合同 §5）
return { eventId, senderId, channel, threadTs: idString(event.thread_ts), direct, body, files }
```

`fileRefsOf(value: unknown): InboundFile[]`（纯函数）：

| `event.files[i]` | 结果 |
|---|---|
| 不是对象（含 `files` 不是数组） | 跳过 / `[]` |
| `mode === 'external'` 或 `is_external === true` 或 `filetype === 'remote'` | `{ kind: 'file', url: null, … }`——不向外部 host 发 token（研究 §9.2），下载阶段占位 |
| `mimetype`（小写）以 `image/` 开头 | `{ kind: 'image', url: url_private_download ?? url_private ?? null, … }` |
| `mimetype` 以 `audio/` 或 `video/` 开头 | `{ kind: 'voice' | 'video', … }`——runtime 不下载，留一行 `[语音]` / `[视频]`（拍板后改，§11.11） |
| 其它（含 `mimetype` 为空、`mode === 'snippet'` / `'post'`） | `{ kind: 'file', url: url_private_download ?? url_private ?? null, … }` |
| `name` | `file.name` 非空字符串 → 否则 `file.title` → 否则 `file.id` → 否则 `'file'`（dsh-im 同序 [S41]） |

- **文字在前、媒体在后**：Slack 的文件分享消息把用户说明放在 `text`、文件放在 `files[]`，没有交错信息；`bubble[0]` 是 text 才能让
  `/status` + 图得到 `[错误] 命令不接受附件`、让 `/pending add 看看这个` + 图走投递路径（media.md §4.5）——与 dingtalk §13.3 /
  qq §12.3 / telegram §11.3 同一取舍。
- **`app_mention` 与 `message` 同形**：`fileRefsOf` 不看事件类型；官方没有 `app_mention` 带 `files[]` 的示例（研究 §9.2），真机验证项。
- **语音 / 视频的判定只看 `mimetype` 前缀**：官方没给 clip 的 `subtype` 取值（未查到），dsh-im 也只按前缀分类 [S41]。
- `/set-window-here` 的识别仍看 `body`（剔除 `@bot`、解码、`trim` 之后），带图也算命令，媒体不下载（§3.6 同步段截获）。

| 消息形状 | `body` | `files` | `input` 的气泡 | 备注 |
|---|---|---|---|---|
| 纯文本 | `text` | `[]` | `[text]` | 与今天相同 |
| 私聊纯图片 | `''` | `[image]` | `[image]`（`data` 是下载字节，`mediaType` = `mimetype`，`name` 来自 file 对象） | 有效输入，固定窗口 |
| 文字 + 图片 | `text` | `[image]` | `[text, image]` | 群里 `@bot` + 图（`app_mention`）同样处理（已剔除 `@bot`） |
| 文字 + 图片 + 文件（一条消息最多 10 个文件 [S48]） | `text` | `[image, file, file]` | `[text, image, file, file]` | 顺序 = `files[]` 顺序 |
| 私聊纯文件（`mode: hosted` / `snippet` / `post`） | `''` | `[file(name)]` | `[file]`（`path` 来自 `stage`） | |
| 语音 clip / 视频（`audio/*`、`video/*`）+ 文字 | `text` | `[voice]` | `[text('字\n[语音]')]` | 不下载 |
| 纯语音 clip / 纯视频 | `''` | `[voice]` | `[text('[语音]')]` | 有效输入，固定窗口 |
| 外部文件（`mode: external` / `filetype: remote`） | `''` | `[file(url: null)]` | `[text('[文件 <name>: 平台不支持下载]')]` | 不发 token 到外部 host |
| 图片下载失败 / 缺地址 | 字 | `[image]` | `[text('字\n[图片: 平台不支持下载]')]` | 占位与相邻文字合并（`pushText`）；原因只进日志 |
| 纯图下载失败 | `''` | `[image]` | `[text('[图片: 平台不支持下载]')]` | 仍调用 `input`、仍固定窗口（用户确实发了东西） |
| 文件下载 / `stage` 失败 | `''` | `[file]` | `[text('[文件 x.pdf: 平台不支持下载]')]` | |
| 正文恰为 `/set-window-here`（可带图） | 命令 | — | 不调 `input`，媒体不下载 | §3.6 同步段截获 |
| 线程里回复一张图 +「这是什么」 | 字 | `[image]`（本条自己的） | `input([text, image])`，**没有 quote** | §11.5 |

### 11.4 入站：到达序链与下载 / stage

**到达序 Promise 链。** 今天 `handleEvent` 从入口到 `input()` 全程同步（§3.6）。下载是异步的，合同 §2 要求「异步处理仍按到达序
调用 `input`」，所以把「下载 → stage → input」放进一条链。`handleEvent` 本身**仍同步**（`socket.ts` 在 WebSocket 帧回调里同步调它）：
ACK、去重、`allowedUsers`、`/set-window-here` 截获、窗口过滤都留在这个同步段，只有已接受的消息才进链：

```ts
let inboundTail: Promise<void> = Promise.resolve()      // createRuntime 体内建一次
const inboundAbort = new AbortController()             // stop() 时 abort，中止在途下载

function handleEvent(payload: unknown): void {         // 同步，签名不变
  if (stopped || botUserId === null) return
  const inbound = normalizeInbound(payload, botUserId)
  if (inbound === null || seen.has(inbound.eventId)) return
  remember(inbound.eventId)
  const target: Target = Object.freeze({ channel: inbound.channel, threadTs: inbound.threadTs })
  // 1. allowedUsers → 2. /set-window-here 截获 + 回执 → 3. 窗口过滤 → pin ??= target   （与 §3.6 完全相同）
  // 4. 送入核心：全部过滤已通过，这里才下载（合同 §16）
  info(`accepted ${inbound.direct ? 'DM' : 'channel'} message from user ${inbound.senderId}`)
  inboundTail = inboundTail
    .then(() => processInput(inbound))
    .catch((error) => warn(`处理入站消息失败 (${reasonOf(error)})`))
}

async function processInput(inbound: Inbound): Promise<void> {
  const bubble = await bubbleOf(inbound.body, inbound.files)
  if (stopped || bubble.length === 0) return           // stop 之后不再 input；占位保证非空
  void input(bubble)                                   // 没有引用，不传第二个参数（§11.5）
}
```

链保证一条处理完（含下载、`stage`、`input`）才处理下一条；代价是 media.md §2.1 已接受的：一个大文件的下载会推迟同一 backend
之后的输入（含 `/status`）。`/set-window-here` 的截获与回执在同步段，不经链；正在下载的那条消息在到达时就已被接受（窗口判定用的是
当时的 `pin`），照常进 `input`。

**段 → 气泡**（与 dingtalk §13.4 同骨架）：

```ts
/** 文字（非空时）在前、媒体按序在后；任一媒体失败只让它变成一行占位文字，与前面的文字合并。 */
async function bubbleOf(text: string, files: readonly InboundFile[]): Promise<Bubble> {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const file of files) {
    if (stopped) break
    if (file.kind === 'voice' || file.kind === 'video') { pushText(parts, file.kind === 'voice' ? '[语音]' : '[视频]'); continue }
    try { parts.push(await download(file)) }
    catch (error) {
      if (stopped) break                                           // stop 打断的下载不记 warn
      warn(`下载入站${file.kind === 'image' ? '图片' : '文件'}失败 (${reasonOf(error)})`)   // 原因只进日志
      pushText(parts, downloadPlaceholder(file))
    }
  }
  return parts
}
function pushText(parts: BubblePart[], text: string): void {       // 不出现连续 text（合同 §16）
  const last = parts.at(-1)
  if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
  else parts.push({ type: 'text', text })
}
function downloadPlaceholder(file: InboundFile): string {
  return file.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${file.name}: 平台不支持下载]`
}
```

**下载 → 部件**（一次 GET；URL 守卫在 `api.ts`）：

```ts
async function download(file: InboundFile): Promise<BubblePart> {
  if (file.url === null) throw new Error(`${file.kind} has no downloadable url`)
  // 每个媒体各自计时，覆盖整个正文
  const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])
  const response = await api.openDownload(file.url, signal)       // https + files.slack.com（拍板后收窄为单 host）+ /files-pri/，否则抛；redirect: 'error'
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`download failed with HTTP ${response.status}`) }
  if (response.body === null) throw new Error('download returned no body')
  if (file.kind === 'image') {
    // 图片整读：字节进内存可接受（media.md §4.1）；不设本地上限，受 DSH 单图 50 MiB 约束
    return { type: 'image', data: new Uint8Array(await response.arrayBuffer()), mediaType: file.mimetype || undefined, name: file.name }
  }
  const path = await stage(file.name, response.body)               // Web ReadableStream 即 AsyncIterable<Uint8Array>，原样交核心落盘
  return { type: 'file', path, name: file.name }
}
```

- **URL 守卫在 `api.openDownload`**：先 `new URL(url)`，要求 `protocol === 'https:'`、无用户名密码、端口空或 443、`hostname`
  **精确等于** `FILE_HOST`、`pathname` 以 `/files-pri/` 开头；不满足抛 `SlackApiError('unsafe_file_url', …)`，**不发请求**
  （研究 §9.3 的三条安全要求：remote file 不带凭据、host 精确匹配、重定向谨慎处理）。`redirect: 'error'`：缺 `files:read` 时
  Slack 重定向到工作区登录页（dsh-im [S10]），表现为网络错误 → 占位 + warn；启动时 `checkScopes` 已就缺少 `files:read` 提示过。
- **超时覆盖整个正文**：`AbortSignal.timeout(downloadTimeoutMs)` 与 `inboundAbort.signal` 合成后交给 `fetch`；超时或 `stop()` 让
  `arrayBuffer()` 抛错、或让 `response.body` 流报错 → `stage` 以流错误 reject（合同 §16：核心不留半写文件）→ `download` 抛 → 占位。
  上界是 60 s / 每个媒体，不是整条消息。
- `stage` reject（磁盘满、核心已关闭）与平台下载失败同一条路径：占位。
- **语音 / 视频**（lead 拍板）：`kind` 为 `voice` / `video` 的项不进 `download`，`bubbleOf` 原位留 `[语音]` / `[视频]` 并入相邻文字；
  纯语音 / 纯视频因此也是一次有效输入（会固定窗口）。
- **`mediaType`**：填 Slack 的 `mimetype`（合同 §16：核心总是按魔数嗅探，声明值只在嗅探不出时兜底）；`name` 来自 file 对象。
- **`stop()`**：`stopped = true` → `inboundAbort.abort()` → 在途下载随之中止；`stop` 不等链，靠 `processInput` 里的 `stopped`
  守卫保证 stop 后不再 `input`；已 `stage` 的文件由核心在 shutdown 时随进程目录删除。`stop` 的其余行为（§4.6）不变。
- 不按 `size` 预判、不校验图片格式（交给核心嗅探 / DSH）、不做 Range 分片、不重试、不缓存 URL（拿到即 GET，有效期未查到）、
  不做 `files.info` 换地址（Slack Connect 的 `file_access: 'check_file_info'` 文件按占位处理）。

### 11.5 入站：引用带图

- **本 backend 没有引用**（§3.5；lead 第 2 条「维持现状」）：`input(bubble)` 不传第二个参数；线程回复的 `thread_ts` 只用来确定窗口。
  「被引用消息的 files 下载进 quote 气泡」没有落点——没有 quote 气泡。
- **若拍板加引用**（拍板点 2），取法是现成的（研究 §9.7）：`thread_ts` 存在且 `≠ event.ts` 时，在链上调
  `conversations.history { channel, oldest: thread_ts, latest: thread_ts, inclusive: true, limit: 1 }` 取线程根消息（新增
  `api.threadRoot()`，Tier 3 [S29]，≤ `HTTP_SHORT_TIMEOUT_MS`），
  `quote = await bubbleOf(decodeSlackText(root.text).trim(), fileRefsOf(root.files))`，下载顺序 quote → 正文，串行、各自计时；
  `quote` 为 `[]`（合同 §6）。代价：频道线程要新增 `channels:history` / `groups:history`（私聊已有
  `im:history`），README 的 scope 步骤与 `REQUIRED_BOT_SCOPES` 各加两项；每条线程回复多一次 Web API 调用；`thread_ts` 指向线程根而
  不是用户回复的那条（官方未查到是否总是如此）。dsh-im 的 `slackThreadReplyReference` 就是这条路径 [S41]。
- **出站引用**不做：`chat.postMessage` 与 `files.completeUploadExternal` 都只有 `thread_ts`（线程归属），没有「回复某条消息」的
  字段（研究 §9.7）。

### 11.6 出站：`send(bubble)` 逐部件

签名改为 `send(bubble: Bubble): Promise<boolean>`；`!Array.isArray(bubble)` → `false`；有输出点时 `bubble.length === 0` → `true`
（对应今天的空字符串；没有输出点时返回 `false`，合同 §7）。输出点快照与 §4.1 相同（`pin`，开始时读取一次）。截止时间在
`SEND_DEADLINE_MS` 之上按媒体数追加：

```ts
send(bubble: Bubble): Promise<boolean> {
  if (!started || stopped || pin === null || !Array.isArray(bubble)) return Promise.resolve(false)
  if (bubble.length === 0) return Promise.resolve(true)
  const mediaCount = bubble.filter((part) => part.type !== 'text').length
  return launch(bubble, pin, SEND_DEADLINE_MS + mediaBudgetMs * mediaCount)       // 拍板点 4
}

/** §4.3 的 deliver 改为逐部件：文字走分段循环，媒体走 sendMedia。 */
async function deliver(bubble: Bubble, target: Target, deadline: number, signal: AbortSignal, maxRateLimitRetries: number): Promise<boolean> {
  for (const part of bubble) {
    if (stopped || signal.aborted || clock.now() >= deadline) return false
    if (part.type === 'text') { if (!(await deliverText(part.text, target, deadline, signal, maxRateLimitRetries))) return false; continue }
    const outcome = await sendMedia(part, target, deadline, signal, maxRateLimitRetries)   // 'sent' | 'placeholder' | 'gave-up'
    if (outcome === 'gave-up') return false
    if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(part), target, deadline, signal, maxRateLimitRetries))) return false
  }
  return true
}

/** §4.3 原样：neutralizeMentions → segmentText(TEXT_MAX) → 每段 withSlot(() => api.postMessage(...))。回执也用它。 */
async function deliverText(text: string, target: Target, deadline: number, signal: AbortSignal, maxRateLimitRetries: number): Promise<boolean>
```

`launch` 不再接 `text`，改接 `bubble`（`sendReceipt` 传 `textBubble(WINDOW_RECEIPT_TEXT)`，预算仍是一个 `SEND_DEADLINE_MS`）；
`AbortController` / 计时 / `Promise.race` 的机制（§4.5）不变。

- **不合并**：`[text, image, text, file]` → 文字、文件分享消息、文字、文件分享消息四条物理消息，顺序不变（合同 §1）。气泡以媒体结尾时
  footer 是最后一个 text 部件，照常单独发（media.md §5.3）。
- **`sendMedia`**：

```ts
type MediaPart = Extract<BubblePart, { path: string }>                   // 出站的 image / file 部件只有 path 变体

async function sendMedia(part: MediaPart, target: Target, deadline: number, signal: AbortSignal,
                         maxRateLimitRetries: number): Promise<'sent' | 'placeholder' | 'gave-up'> {
  try {
    if (stopped || clock.now() >= deadline) return 'gave-up'
    const file = await uploadFile(part)                                   // stat：读不到 / 0 字节 / > 1 GiB → 抛 → 占位，不发请求
    // ① 取上传地址（≤ HTTP_SEND_TIMEOUT_MS；429 按 Retry-After 等待后重发；不占槽）
    const upload = await post(() => api.getUploadUrl({ filename: file.filename, length: file.size, signal, … }), null, deadline, signal, maxRateLimitRetries)
    if (!upload.ok) return refused()                                      // refused()：stop / 截止 → gave-up，否则 placeholder
    // ② 原始字节流（≤ uploadTimeoutMs）；非 200 → 抛 → 占位（不重发流）
    await api.uploadBytes({ uploadUrl: upload.value.uploadUrl, body: file.open(), length: file.size, signal, timeoutMs: … })
    if (stopped || clock.now() >= deadline) return 'gave-up'
    // ③ 完成并分享：这一步创建频道里的消息，所以预约该频道的发送时刻（§4.4 的 1 s 节奏 + 429）
    const shared = await post(() => api.completeUpload({ fileId: upload.value.fileId, title: file.title, channel: target.channel, threadTs: target.threadTs, signal, timeoutMs: … }),
      target, deadline, signal, maxRateLimitRetries)
    return shared.ok ? 'sent' : refused()                                  // 三态的判定见 §11.11 第 5 条
  } catch (error) {
    if (stopped || clock.now() >= deadline) return 'gave-up'               // 只有 stop / 截止 → 整体 false
    warn(`发送 ${part.type} ${part.path} 失败 (${reasonOf(error)})${sendHint(error)}；改发占位`)
    return 'placeholder'
  }
}

async function uploadFile(part: MediaPart): Promise<{ filename: string; title: string; size: number; open(): ReadableStream<Uint8Array> }> {
  const { size } = await stat(part.path)                                   // node:fs/promises；ENOENT 等直接抛
  if (size === 0) throw new Error('file is empty')
  if (size > uploadMaxBytes) throw new Error(`file is ${size} bytes, Slack accepts at most 1GB`)
  const name = part.name ?? basename(part.path)
  const filename = part.type === 'image' && extname(name) === '' ? basename(part.path) : name   // 图片名无扩展名时用路径的 basename，便于 Slack 识别成图片
  return { filename, title: name, size, open: () => Readable.toWeb(createReadStream(part.path)) }
}
```

- **三步请求形状**（研究 §9.4）：
  - ① `POST https://slack.com/api/files.getUploadURLExternal`，头 `Authorization: Bearer <bot token>`、
    `Content-Type: application/x-www-form-urlencoded`，体 `filename=<编码>&length=<size>`（`call()` 新增表单编码分支；官方只列了这一种
    content type [S56]）；响应缺 `upload_url` / `file_id` → `SlackApiError('invalid_response')`。
  - ② `POST <upload_url>`：`api.uploadBytes` 先守卫 URL（`https`、host **精确等于** `files.slack.com`、路径以 `/upload/` 开头），
    **不带** `Authorization`（官方 curl 示例没有 [S42]）；头 `content-type: <contentType>`（默认 `application/octet-stream`，与官方示例
    一致）、`content-length: String(size)`、`duplex: 'half'`；`redirect: 'error'`；非 200 → `SlackApiError('upload_failed', …, { status })`，
    413 时 message 带 `too large`。**流式**：字节来自 `createReadStream` 经 `Readable.toWeb`，首个 `pull` 才打开文件；`stat.size` 给出显式
    `Content-Length`（与 `backends/shared/src/multipart.ts` 头注释同一机制；拍板点 3 选 B 时换成 `multipartBody([], { field: 'file', … })`）。
    实现按拍板取 A 的简化：`content-type` **一律** `application/octet-stream`（不按扩展名给图片 mime，§11.11）。
  - ③ `POST https://slack.com/api/files.completeUploadExternal`（JSON）：
    `{ files: [{ id: fileId, title: name }], channel_id: target.channel, …(threadTs ? { thread_ts } : {}) }`；**不带
    `initial_comment` / `blocks`**；响应 `ok: true` 且 `files[]` 含 `fileId`（否则 `invalid_response`）。Slack 在该会话创建一条
    **文件分享消息**——这就是用户看到的那条消息。
- **节流与 429**：`post(request, target | null, deadline, signal, maxRetries)`——`target` 非空时「预约频道时刻 → 等到时刻 → 调 `request` →
  仅限流时按 `Retry-After` 重试」（§4.4 的三条规则原样），`null` 只做限流重试、不预约；返回 `{ ok: true, value } | { ok: false }`
  （第 ① 步要取回 `upload_url` / `file_id`；`ok: false` 含平台拒绝，已记 warn）。文字的每段与第 ③ 步各预约一个时刻，所以媒体消息同样受 1 s/频道节奏约束；
  第 ① / ② 步不创建消息、不占槽（Tier 4，一个文件各一次 [S56][S57]）。第 ① 步的 429 走 `post(…, null, …)`（同一套等待逻辑）；
  第 ② 步的 429 不重发（要重开流），直接占位——Tier 4 下实际遇不到。
- **`completeUploadExternal` 只能调一次**（[S57]）：所以第 ③ 步只在 **429**（平台明确未处理）时重发；其它错误（含 `internal_error`）→ 占位，
  不重发——重发可能重复分享。
- **流式上传（backends/README §5.2 的正路，不是整读例外）**：`length` 来自 `stat`，不读文件；文件在上传中被改写时 undici 抛长度不符 → 一次上传失败 →
  占位（telegram §11.6 的实测同样适用）。
- **大小预检**：`stat.size > 1 GiB` 或 0 字节 → 占位，不发请求、不读文件。类型由 Slack 从 `filename` 推断（规则**未查到**，真机验证项）；
  不转码、不改按 file 重发；`file.path` 一律 `type: 'file'`（media.md §5.2）。
- **文件名 / 标题**：`filename` = `part.name ?? basename(path)`（图片部件的 `name` 没有扩展名时退回 `basename(path)`——核心给的路径来自
  模型正文或 `present`，通常带扩展名）；`title` = `part.name ?? basename(path)`。Slack 从 `filename` 推断类型的规则**未查到**；被拒 → 占位。
- **权限**：三步都要 `files:write`（bot）；第 ③ 步的会话成员资格错误（`not_in_channel` / `no_permission` / `posting_to_channel_denied`）与
  文字同义 → 占位 + `sendHint`。README §3 第 4 步加 `files:read`、`files:write`。
- **超时**：每个媒体部件的总上界 = `MEDIA_BUDGET_MS`（150 s，拍板点 4），包住 `stat` + 三步；到点 → `'gave-up'`。`stop()` →
  `controller.abort()`（§4.5 已有）中止 undici 请求 → `send` 立即 `false`、**不再发占位**；fd 随 undici 排空 body 后释放（telegram §11.6）。
- `send` 的调用栈内不调用 `input`：入站只从 `handleEvent` → 链进入。固定回执不变（仍是文字）。

### 11.7 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | 图片 / 文件缺 `url_private*`（含 Slack Connect `file_access: 'check_file_info'`） | 不下载，占位 + warn | `[图片: 平台不支持下载]` / `[文件 <name>: 平台不支持下载]` |
| 入站 | 外部文件（`mode: external` / `is_external` / `filetype: remote`） | 不向外部 host 发 token（归一化时 `url: null`），占位 | `[文件 <name>: 平台不支持下载]` |
| 入站 | URL 不是 `https` / host 不在白名单 / 路径不是 `/files-pri/` | 守卫拒绝，不发请求，占位 + warn | 同上 |
| 入站 | 缺 `files:read`：Slack 重定向到登录页 → `redirect: 'error'` → 网络错误 | 占位 + warn；启动时已有 scope 警告 | 同上 |
| 入站 | GET 非 2xx、网络错误、超过 60 s（响应头或正文）、空 body | 占位 + warn（含 HTTP 状态 / 原因） | 同上 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | 语音 clip / 视频（`audio/*`、`video/*`） | 不下载、不记日志，留一行占位并入相邻文字；纯语音也是一次输入 | `[语音]` / `[视频]` |
| 入站 | 图片不是 PNG / JPEG / GIF / WEBP（核心嗅探不出） | 作 image 交给核心；核心占位 | `[图片 #k: 未入库]` + `[附件] N 个附件未入库…` |
| 入站 | 线程回复（`thread_ts`） | 只确定窗口，不拼引用（§3.5） | 与没有引用相同 |
| 入站 | `stop` 时在途下载 | abort，不再 `input`，不记 warn；已 `stage` 的文件由核心 shutdown 时随进程目录删除 | 无 |
| 出站 | `stat` 读不到、0 字节、> 1 GiB | 占位，不发请求 | `[图片 未发送]` / `[文件 <name> 未发送]`；warn |
| 出站 | 第 ① 步被拒（`missing_scope` / `file_uploads_disabled` / `file_type_not_allowed` / `storage_limit_reached`，或限流用尽重试 / 等待超预算） | warn（含错误码），占位继续，`send` 返回 `true` | 同上 |
| 出站 | 第 ② 步非 200（413 过大、429、其它）、超时 / 网络错误 / 上传中文件被改写（长度不符） | 同上 | 同上 |
| 出站 | 第 ③ 步被拒（`file_not_found`、`file_upload_quota_exceeded`、`not_in_channel` / `no_permission` / `posting_to_channel_denied`、`internal_error`） | `SlackApiError` → 占位继续、`true`；不重发（方法只能调一次） | 同上 |
| 出站 | 占位文字自身发送失败、任何文字段失败 | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | 截止 / `stop` 时在途（含上传中） | `send` 立即 `false`，**不再发占位** | 无 |

### 11.8 测试清单

**`tests/helpers.ts` 的扩展**（fake 不碰网络；出站用例只读本文件，`stat` 预检用例写 `os.tmpdir()` 临时文件）：

- `createFakeApi` 多四个脚本：`getUploadUrl`（记录 `{ filename, length }`，返回 `{ uploadUrl: 'https://files.slack.com/upload/v1/F1', fileId: 'F1' }`，
  可脚本化为抛 `SlackApiError` / 限流 / 挂起）、`uploadBytes`（记录 `{ uploadUrl, length, byteLength }`，把 `body` 读成字节后比对；可脚本化
  非 200 / 挂起）、`completeUpload`（记录 `{ fileId, title, channel, threadTs }`）、`openDownload`（记录 `url`，返回把字节切成两个 chunk 的
  `Response`，证明流式透传；可脚本化 500 / 重定向 / 挂起）。`FakeApiState` 新增 `uploads` / `completes` / `downloads`。
- `makeFixture` 多 `stage?: StageFn`（默认 fake 收集 `{ name, chunks: Uint8Array[] }` 进 `stageCalls`，返回 `/fake/inbound/<n>-<name>`；可脚本化
  reject）与 `uploadTimeoutMs?` / `downloadTimeoutMs?` / `mediaBudgetMs?`。`Fixture` 新增 `bubbles: Bubble[]`（原始气泡；现有 `inputs` 的文本
  形式由它经 `bubbleToText` 派生）、`stageCalls`、`nextInput()`（`input` 被调用时 resolve）。
- 事件构造器：`dm()` / `mention()` 的 `event` 已可带任意字段，新增 `fileEvent(overrides)` 生成 file 对象
  （`{ id: 'F1', name: 'a.png', mimetype: 'image/png', size: 3, mode: 'hosted', is_external: false, filetype: 'png', url_private: 'https://files.slack.com/files-pri/T-F1/a.png',
  url_private_download: 'https://files.slack.com/files-pri/T-F1/download/a.png', …overrides }`）。
- **现有用例要改**：`frame` 之后 `input` 不再同步发生——`runtime-inbound.test.ts:76-77`「file_share 带文字进」改为 `await nextInput()`
  后断言；其余 `frame` 后立即断言 `inputs` 的用例统一加 `await settle()`；`runtime.send('x')` → `runtime.send(textBubble('x'))`，
  `send('')` → `send([])`；`text.test.ts:71` 与 `runtime-inbound.test.ts:69`「无文字的 `file_share` 不进」改为「带 `files[]` 时进、
  不带时不进」；`index.test.ts` 补「源码里 `runtime.send(bubble)` 原样转发、无 `bubbleToText`」。

| 文件 | 用例 |
|---|---|
| `text.test.ts` | `fileRefsOf`：`image/png` → `[image]`，`url` 取 `url_private_download`、缺失回退 `url_private`、都缺为 `null`；`IMAGE/JPEG` 大写 `mimetype` 也认；`application/pdf` / 空 `mimetype` / `mode: 'snippet'` → `[file]`；`audio/ogg` / `video/mp4` → `[voice]` / `[video]`；`mode: 'external'` / `is_external: true` / `filetype: 'remote'` → `[file(url: null)]`；`name` 取序 `name` → `title` → `id` → `'file'`；`files` 不是数组 / 元素不是对象 → `[]`。`normalizeInbound`：纯图 / 纯文件 / 纯语音 → 非 `null`（`body === ''`）；`subtype` 缺失 + `files[]` → 非 `null`；`/set-window-here` + 图 → `body` 仍是命令（runtime 侧不下载）；`files` 顺序 = 数组顺序；现有文字用例全部保留 |
| `runtime-inbound.test.ts`（入站媒体） | 私聊图片 → `bubbles[0]` 为 `[{ type:'image', data, mediaType:'image/png', name:'a.png' }]`，`data` 等于 fake 两个 chunk 拼接；`downloads[0].url` 是 `url_private_download`，请求带 `Authorization: Bearer <bot token>`（`api.test.ts` 断言）。私聊文件 → `stageCalls[0]` 有 2 个 chunk、`name` 为 `a.pdf`、`bubbles[0]` 为 `[{ type:'file', path:'/fake/inbound/1-a.pdf', name:'a.pdf' }]`，`input` 在 `stage` resolve 之后才调用。字 + 图 → `[text, image]`；群聊 `app_mention` + 图 → `[text(已剔除 @bot), image]`；图 + 文件 + 文件 → `[text, image, file, file]`；纯图 → `[image]` 且**固定窗口**；语音 + 文字 → `[text('字\n[语音]')]`；纯语音 / 纯视频 → `[text('[语音]')]` / `[text('[视频]')]`、`downloads` 为空、仍固定窗口；外部文件 / 缺 URL → 占位且不请求；GET 500 / fetch 抛错 / `stage` reject → `[text('看这个\n[图片: 平台不支持下载]')]` 且 warn 含原因、不含 token / 完整 URL；纯图下载失败 → `[text('[图片: 平台不支持下载]')]`（仍调用 input、仍固定窗口）；两张图第二张失败 → `[image, text('[图片: 平台不支持下载]')]`；下载挂起超过 `downloadTimeoutMs`（设 20）→ 占位且 fake 看到的 `signal.aborted`；到达序：第一条带文件且 fake GET deferred、第二条纯文本 → `bubbles` 顺序仍是到达序；非白名单 / bot 自己 / 其它窗口 / `/set-window-here` + 图 → `downloads` 与 `stageCalls` 为空；`stop` 时在途下载 → `signal.aborted`、不再 `input`、不记 warn；现有文字用例全部保留 |
| `runtime-send.test.ts`（出站媒体） | `[text, image, text, file]` → 调用顺序 `postMessage(text)`、`getUploadUrl({ filename:'x.png', length })`、`uploadBytes({ uploadUrl, length })`（`byteLength` 等于文件大小、`content-length` 等于实际字节数、无 `Authorization` 头）、`completeUpload({ fileId:'F1', title:'x.png', channel, threadTs })`、`postMessage(text)`、`getUploadUrl`（file）、`completeUpload`；线程窗口 → `threadTs` 传入 `completeUpload`，根部窗口不传；请求体不含 `initial_comment`。同一频道 `[image, text]` → `completeUpload` 与随后的 `postMessage` 在虚拟时钟上相隔 ≥ 1000 ms；第 ③ 步限流 → 等待后重发一次并 `'sent'`；第 ① 步限流 → 等待后重发；第 ② 步非 200（413）→ 下一条 `postMessage` 为 `[图片 未发送]` 且 `send` 为 `true`；`getUploadUrl` 抛 `missing_scope` → 占位且 `true`；`completeUpload` 抛 `internal_error` → 占位且**不重发** `completeUpload`；`stat` ENOENT → 占位且无上传；0 字节 → 占位；稀疏文件 1 GiB + 1 字节 → 占位未读；`uploadBytes` 挂起且 `uploadTimeoutMs` 很短 → 占位继续、`send` 为 `true`；`SEND_DEADLINE_MS` 很短但 `mediaBudgetMs` 长 → 带媒体的在途 `send` 仍未放弃（预算随媒体数增加）；图片 `name` 无扩展名 → `filename` 取 `basename(path)`、`title` 仍取 `name`；占位文字自身发送失败 → `false`；`stop` 中止在途上传 → `send` 立即 `false`、不记 warn、不发占位；气泡以媒体结尾时 footer 文本单独一条；`send([])` 有输出点 → `true`，无输出点 → `false`；`send('x')` / `send(7)` → `false`；`markdown: true` 时媒体不受影响；现有文字用例全部保留 |
| `api.test.ts` | `getUploadUrl`：URL、`Authorization`、`Content-Type: application/x-www-form-urlencoded`、体为 `filename=…&length=…`；响应缺 `upload_url` / `file_id` → `invalid_response`；429 → 带 `retryAfterMs`。`uploadBytes`：host 不是 `files.slack.com` 或路径不是 `/upload/` → 抛 `unsafe_upload_url` 且不发请求；请求无 `Authorization`、`content-length` 等于 `length`、`redirect: 'error'`；200 → resolve；413 / 500 → `SlackApiError` 带 `status`；429 → 带 `retryAfterMs`。`completeUpload`：URL、JSON 体 `{ files: [{ id, title }], channel_id, thread_ts? }`，不含 `initial_comment`；响应 `files` 不含 `id` → `invalid_response`。`openDownload`：非 `https` / host 不在白名单（含 `files.slack.com.evil.com`）/ 路径不是 `/files-pri/` → 抛 `unsafe_file_url` 且不发请求；请求头 `Authorization: Bearer`、`redirect: 'error'`；所有 `SlackApiError.message` 不含 token 与完整 URL。`REQUIRED_BOT_SCOPES` 含 `files:read`、`files:write` |
| `index.test.ts` | 缺 `stage` 抛错（已有）；`imi_backend_send` 对非数组返回 `false`；源码检查：`stage` 传给 runtime、`runtime.send(bubble)` 原样转发、无 `bubbleToText`；`src/*.ts` 里 `node:fs` 只允许 `runtime.ts` 的 `createReadStream` 与 `node:fs/promises` 的 `stat`，所有写接口在任何文件都禁 |
| `login-check.test.ts` | 缺 `files:read` / `files:write` 时第 1 步输出警告但仍为 0（现有「缺 scope 警告」用例的名单变长） |

真机验证（不入 `node --test`，需要两个 token、一个私聊和一个测试频道）：私聊发图片 / GIF / PDF / 10 个文件；频道里 `@应用` + 图
（确认 `app_mention` 带 `files[]`）；发一条语音 clip、一个视频（确认不进输入）；在线程里回复一张图（确认没有引用）；模型输出
`![](/tmp/x.png)`（png / webp 各一）与 `present` 一个 100 MB 文件 / 一个 `.txt` / 一个 `.svg`（看 Slack 是否识别为图片）；一个 1.1 GB
文件（确认占位）；慢链路上传 100 MB 不被预算截断；线程窗口里 `completeUploadExternal` 后文件分享消息出现在线程内。

### 11.9 不做什么

- 语音 clip / 视频的下载与收发；`files.info` 换地址（Slack Connect `check_file_info`）；按 `files.list` 枚举；外部 / 远程文件（`files.remote.*`）。
- 图文合并（`completeUploadExternal` 的 `initial_comment` / `blocks`）、出站引用、Block Kit `file` block、表情回应、`alt_txt`。
- 重试（下载、第 ② 步）、断点续传、进度、清理、上传结果缓存复用。
- 入站图片 / 文件的本地大小上限、格式 / 尺寸校验、转码、压缩；下载 URL 的 `conversations.history` 预取；Range 分片。
- 线程父消息引用（除非拍板点 2 选 B）与随之而来的 `channels:history` / `groups:history`。

### 11.10 待 lead 拍板

> 拍板结果（2026-12-20）：1 选 A（官方三步）；2 选 A（维持不拼引用）；3 选 A（原始字节流），`content-type` 一律 `application/octet-stream`；4 常量照表。
> 另：语音 / 视频改为留 `[语音]` / `[视频]` 占位（不丢弃）；下载 host 只认 `files.slack.com`；`post` 不拆 `withSlot` / `withRateLimit`；§11.6 伪码的三态按 §11.11 第 5 条修正。

1. **出站上传接口与「单独一条」的实现。** lead 第 3 条写的是 `files.uploadV2` + `chat.postMessage { files: [id] }`；研究结论：Web API
   没有这两样（研究 §9.4）。
   - **A（推荐，本文按此写）**：官方三步 `getUploadURLExternal` → POST 原始字节流 → `completeUploadExternal { files, channel_id, thread_ts }`，
     第 ③ 步创建文件分享消息；不带 `initial_comment` 即不合并文字。代价：每个文件三次请求（两个 Tier 4 调用 + 一个字节 POST），
     `api.ts` 多四个方法与一个表单编码分支。
   - **B**：引 `@slack/web-api` 用 `filesUploadV2`——省掉三步代码，但 SDK **整读**文件（1 GB 上限下不可接受，backends/README §5.2 流式优先）、多一组
     依赖、与 §0.1「不用 SDK」冲突。
   - **C**：真机试 `chat.postMessage { channel, files: [id] }`（未文档化，只知错误码 `missing_file_data`）——列为真机验证项，不作为设计依据。
2. **线程父消息引用。** lead 第 2 条允许「维持现状」。
   - **A（推荐，本文按此写）**：维持不拼引用（§3.5 的理由仍成立：多两个 scope、每条线程回复多一次 `conversations.history`、
     `thread_ts` 未必是用户回复的那条）。
   - **B**：本阶段加：`api.threadRoot()` + `REQUIRED_BOT_SCOPES` 加 `channels:history` / `groups:history`，
     `quote = bubbleOf(根消息 text, fileRefsOf(根消息 files))`，下载顺序 quote → 正文（§11.5 已写好取法，约 30 行）。
3. **第 ② 步的请求体形态。** 官方两种都接受（研究 §9.5）。
   - **A（推荐，本文按此写）**：**原始字节流**（`application/octet-stream` 或文件 mime + 显式 `Content-Length`）——不依赖
     `multipartBody`，与官方 curl 示例和 dsh-im 一致。
   - **B**：`multipartBody([], { field: 'file', … })`——复用共享模块，但多一层编码且官方 curl 示例不用它；`length` 同样来自 `stat`。
4. **常量**（与 dingtalk / telegram 对齐）：`UPLOAD_TIMEOUT_MS = 120 s`、`DOWNLOAD_TIMEOUT_MS = 60 s`、`MEDIA_BUDGET_MS = 150 s`
   （每个媒体部件 = 15 + 120 + 15）、`UPLOAD_MAX_BYTES = 1 GiB`；测试缝 `uploadTimeoutMs?` / `downloadTimeoutMs?` / `mediaBudgetMs?`。
   出站上限按 1024³ 解释，平台是十进制时多出的 7% 由平台拒绝 → 占位兜底。

### 11.11 实现偏离

实现于 2026-12-20，以下出入 lead 已确认；正文已按此改写的地方标「拍板后改」。

1. **语音 / 视频**：不丢弃。`InboundFile.kind` 多 `'voice' | 'video'`，`bubbleOf` 对这两类不下载、原位留一行 `[语音]` / `[视频]`
   （经 `pushText` 并入相邻文字）；纯语音 / 纯视频因此也是一次有效输入、会固定窗口（§11.1 第 1 条、§11.3 表、§11.7 已按此改）。
2. **下载 host**：只认 `files.slack.com`（去掉 `slack.com` 旧地址），常量从 `FILE_HOSTS` 改为单值 `FILE_HOST`；路径前缀 `/files-pri/` 保留。
3. **第 ② 步 `content-type`**：一律 `application/octet-stream`，删掉 `IMAGE_TYPES` 与 `uploadBytes` 的 `contentType` 参数；
   「图片 `name` 无扩展名 → `filename` 取 `basename(path)`」保留（`title` 仍取 `name`）。
4. **`post` 的形状**：`post(request, target | null, deadline, signal, maxRetries)`，不拆 `withSlot` / `withRateLimit`——二者只差 4 行预约槽位，
   拆开会重复 429 分支。`target === null`（第 ① 步）跳过预约。返回 `{ ok: true, value } | { ok: false }` 而不是 boolean：第 ① 步要取回
   `upload_url` / `file_id`；`ok: false` 同时覆盖「stop / 截止」与「平台拒绝（`post` 已记 warn）」，由调用方按需区分。
5. **`sendMedia` 的三态**：`post` 返回 `ok: false` 时按 `stopped || signal.aborted || clock.now() >= deadline` 判 `gave-up`，否则 `placeholder`
   （伪码注释「withSlot 只在 stop / 截止时返回 false」不成立：现有 `post` 对非 429 平台错误也返回 false）。
6. **省略**：`processInput` 里 `bubble.length === 0` 的判空（`normalizeInbound` 已保证非空，stop 打断时 `stopped` 先命中）。
7. **`openDownload(url, signal)`**：超时信号由 runtime 合成（`AbortSignal.any([inboundAbort, AbortSignal.timeout(downloadTimeoutMs)])`，
   覆盖整个正文），api 只做守卫 + GET；abort 原因按 `signal.reason.name` 分 `timeout` / `aborted`，只影响日志。
8. **日志**：`post` 对平台拒绝记 `send failed (…)` + `sendHint`；`sendMedia` 随后另记一行 `… was not shared; sending a placeholder instead`，
   所以第 ① / ③ 步被拒时是两行 warn（原因 + 后果）。`stat` / 第 ② 步的失败只有一行（含原因与「改发占位」）。
9. **测试侧**：`AbortSignal.timeout` 不经虚拟时钟，超时用例用真实短超时（`downloadTimeoutMs` / `uploadTimeoutMs` = 20 ms）与在 abort 时
   reject 的 fake（fake 自己持有可保持事件循环的计时器，因为 runtime 的超时信号是 unref 的）；出站媒体的 `stat` / 读文件是真实 I/O，
   用 `runSend`（事件循环轮次 + 只在有等待时推虚拟时钟）跑到结束；入站用 `nextInput()` 等待链上的 `input`。

