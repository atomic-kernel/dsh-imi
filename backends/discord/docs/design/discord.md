# Discord backend 设计（`discord`）

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 按 §11 逐部件发送（文字分段、媒体 multipart 上传各成一条、失败原位占位）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法；真实媒体收发在本 backend 的媒体阶段实现时更新。
>
> **媒体与引用（2026-12-20）**：[§11](#11-媒体与引用设计2026-12-20-追加) 是图片 / 文件 + 引用的设计（状态：已实现，偏离见 §11.11）。实现后 §1.2 的
> 「图片、文件…的收发」一条、§2 的 `Inbound` / `Runtime` 形状、§3.4 第 5 步、§3.5、§4.2 的 `deliver`、§4.4 的截止时间按 §11 扩展，
> 其余文字收发行为不变。

> 状态：已通过审核，按本文件实现（`src/*.ts`、`tests/*.test.ts`、`README.md`）。
> 依据：合同 `docs/design/backend-contract.md`、公共约定 `backends/README.md`、平台事实
> `docs/research/discord.md`（下文用 [S*n*] 指它的出处编号）、共享分段
> `backends/shared/src/segment.ts`。调研里标“未确认”“推断”“来源矛盾”的事项，本文在 §8.2
> 逐条给出取舍与出错时的行为；没有把握的事实不写成定论。数值常量只在 §5.3 的表里出现一次。

## 0. 三个关键决定

1. **直连 Gateway WebSocket 与 REST，不用 SDK，Resume 必做**（§3.1）。收事件用 Node 自带的
   `WebSocket`，发消息用自带的 `fetch`，不新增依赖。重连时优先 Resume：Identify 每 24 小时限
   1000 次，超限会**重置 bot token** [S44]，而 Resume 不计入这个限额 [S45]。真正保护 Identify
   额度的是 Resume——它让短暂断线不消耗 Identify 次数；退避序列只限制连不上时的尝试频率。
2. **申请 Message Content Intent**（§3.2）。官方的例外条款让“@ 机器人的消息”和“发给机器人的
   私聊”在没有该 intent 时也能拿到正文 [S48]，但被引用消息的快照是否完整没有实测；本设计支持
   入站引用，所以选择两边都有保证的做法：Identify 时传入 `MESSAGE_CONTENT`，登录步骤里要求
   用户在 Developer Portal 打开它。
3. **出站原样发送，不做本地节流**（§4.3、§7.3）。核心给的文本不加转义、不包代码块，直接放进
   `content`；发送节奏不预设数值（官方不公布且要求不要写死 [S57]），遇到 429 就按
   `retry_after` 等待后重发同一段，整次 `send` 受截止时间约束。

## 1. 目标与范围

### 1.1 支持

- **私聊**：用户发给 bot 的 DM，每条文本消息都是输入。
- **服务器频道（群聊）**：只响应 `mentions` 里含有 bot 的消息（§3.3）。
- **已有 thread / forum 帖子**：thread 里的消息按群聊规则处理（要点到 bot），thread 是独立的
  窗口。本 backend 不创建 thread。
- **入站引用**：用户回复某条消息时，被引用的正文拼成 `> ` 引用块放在输入前（§3.5）。
- **窗口固定**：首条有效输入自动固定；`/set-window-here` 在任何聊天重新固定并发回执（§3.6）。
- **出站**：纯文本，按平台上限无损分段、顺序发送，所有 mention 都不触发通知（§4.2）。

### 1.2 不支持

- 图片、文件、语音、贴纸、embed 的收发：入站只取 `content` 文字，出站只发文字。
- 消息编辑与撤回、slash command 与按钮等 Interaction、reaction、typing 指示器。
- 出站引用（合同列为可选，§3.5）；创建 thread，或“bot 自己开的 thread 内免 @”之类的规则。
- Markdown 转换或转义（§7.3）；分片（单 shard）；多个 bot 账号（合同 §0）；Group DM（bot 不能
  被加入 [S68]）。
- 进程离线期间收到的消息不会补处理：新进程没有会话可 Resume，只能 Identify 新会话（§3.1）。

## 2. 模块划分

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | 合同的三个导出；模块级保存当前 runtime；校验 `context`；组装 `api`、`gateway`、`runtime` | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send` |
| `src/config.ts` | 校验 backend 自己的配置键，从环境变量读 token | `parseBackendConfig(raw, env)`、类型 `BackendConfig` |
| `src/api.ts` | REST v10 的 HTTP 客户端：鉴权头、User-Agent、超时、中止、错误归一化 | `createDiscordApi({ token, fetchImpl? })`、`DiscordApiError`，类型 `DiscordApi`、`DiscordUser` |
| `src/log.ts` | gateway 与 runtime 共用的日志：统一前缀，只用 `info` / `warn`，日志抛异常不影响 backend | `createLogger(sink)`、类型 `Logger` |
| `src/gateway.ts` | Gateway v10 协议：握手、心跳、Identify / Resume、重连与退避、致命关闭码 | `createGateway({ token, logger, createWebSocket, reconnectDelaysMs?, connectTimeoutMs?, timers? })`、类型 `Gateway` |
| `src/inbound.ts` | 入站归一化的纯函数：形状与作者过滤、`@bot` 判定、剔除 `@bot`、引用拼装 | `normalizeInbound(message, botId)`、`stripBotMention`、`buildQuote`，类型 `Inbound` |
| `src/runtime.ts` | Gateway 回调的处理：去重、`allowedUsers`、窗口固定、回执；分段发送、429、截止时间、停止 | `createRuntime({ config, logger, input, api, gateway, clock? })`，类型 `Runtime`、`Clock` |

依赖方向：`index` → `config`、`api`、`gateway`、`runtime`；`gateway` 与 `runtime` → `log`；
`runtime` → `inbound` 与 `../shared/src/segment.js`。`runtime` 不 import `api` 与 `gateway` 的实现，只接收满足下面形状的
对象，测试借此注入替身。没有任何平台 SDK，模块顶层只有 Node 内置模块，所以核心测试在没有 SDK
的环境里也能 import 它；`new WebSocket(url)` 与 `fetch` 都只在 `imi_backend_start` 之后执行。
不需要 `login/`（§6），也没有自己的 `segment.ts`。实现时删除旧的 `src/*.mjs`、`tests/*.mjs` 和
`docs/` 下被取代的旧文档，保留 `docs/research/`。

各文件导出的形状：

```ts
// config.ts
parseBackendConfig(raw: unknown, env = process.env): {
  token: string                    // 已去掉首尾空白
  allowedUsers: readonly string[]  // Discord 用户 id（snowflake）的字符串形式
}

// api.ts
createDiscordApi({ token, fetchImpl? }): {
  getMe({ signal?, timeoutMs? }): Promise<DiscordUser>                            // GET /users/@me
  createMessage({ channelId, content, signal?, timeoutMs? }): Promise<void>     // POST /channels/{id}/messages
}
// DiscordUser 是 api.ts 里声明的线上类型 { id, username, bot? }。超时用 AbortSignal.timeout 实现，
// 与调用方传入的 signal 用 AbortSignal.any 合并后交给 fetch。
// 失败时抛 DiscordApiError（Error 的子类）：status 是 HTTP 状态（网络错误、超时、中止时没有），
// code 是 Discord 的 JSON 错误码（有则带），retryAfterMs 只在 429 时有。message 只含方法名与状态码。

// gateway.ts
createGateway({ token, logger, createWebSocket, reconnectDelaysMs?, connectTimeoutMs?, timers? }): {
  start(): void          // 打开第一条连接；不等待 READY
  stop(): void           // 清定时器并以 1000 关闭；之后不再重连
  setHandlers({ onReady(user), onMessage(message) }): void
}
// createWebSocket 由 index.ts 提供（全局 WebSocket）；后三个参数只是测试注入点，
// timers 是可取消的定时器接口 { setTimeout, clearTimeout }，默认是真实的定时器。

// inbound.ts
normalizeInbound(message, botId): null | {
  messageId: string
  channelId: string      // 窗口身份，也是发送目标
  senderId: string
  direct: boolean        // DM 为 true
  body: string           // 群聊里已剔除 @bot；已 trim。用于识别命令
  quote: string          // 引用块，以换行结尾；没有引用时为 ''
}

// runtime.ts（clock 是测试注入点 { now, sleep }，默认真实时钟）
createRuntime({ config, logger, input, api, gateway, clock? }): {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}
```

## 3. 入站数据流

### 3.1 连接：Gateway 的建立、心跳、重连与关闭

没有 SDK，Gateway 协议由 `gateway.ts` 直接实现。它只说协议，不做消息过滤；收到的
`MESSAGE_CREATE` 原样交给 `onMessage`。整个过程是几个变量（`seq`、`sessionId`、`resumeUrl`、
`acked`）加三个定时器（心跳、连接、重连）加一段顺序代码，不是状态机。

**建立连接**（`open()`，`start()` 与每次重连都调用它）：

1. 选地址：有 `resumeUrl` 时用它（补上同样的查询参数），否则用 §5.3 的固定地址 [S42]。不调用
   `GET /gateway`。
2. `createWebSocket(url)` 建立连接，为它挂 `message`、`close`、`error` 三个监听器；每条监听器
   先确认事件来自当前这条连接，旧连接迟到的事件直接丢弃。`error` 事件只记一条 warn，不做别的：
   重连一律由随后的 `close` 事件触发。
3. 起连接定时器：`CONNECT_TIMEOUT_MS` 内没有收到 Hello 就以 4000 关闭，走重连。
4. 收到 **Hello（op 10）** 后：清掉连接定时器，读出 `heartbeat_interval`，启动心跳，然后
   **`sessionId` 与 `seq` 都非空时发送 Resume（op 6），否则发送 Identify（op 2）**：

   ```json
   { "op": 2, "d": { "token": "<token>", "intents": 37376,
                     "properties": { "os": "linux", "browser": "dsh-imi", "device": "dsh-imi" } } }
   { "op": 6, "d": { "token": "<token>", "session_id": "<sessionId>", "seq": 12345 } }
   ```

   `properties` 不带已弃用的 `$` 前缀 [S53]。不启用压缩，不分片。
5. 新会话收到 **READY** 事件：保存 `session_id` 与 `resume_gateway_url`，重连计数归零，记一条
   info `gateway ready as <username>`，把 `d.user` 交给 `onReady`。恢复的会话收到 **RESUMED**
   事件：重连计数归零，记 info。READY 一定先于任何 `MESSAGE_CREATE` 到达，RESUMED 不会再次带来
   `user`，所以 bot id 在 runtime 里只在 `onReady` 时保存一次。

**心跳**：收到 Hello 后，先等 `floor(interval × random())` 再发第一跳，之后每 `interval` 发一跳
（op 1，`d` 为 `seq`，还没有事件时为 `null`）[S43]。每发一跳前把 `acked` 置为 false，收到
**Heartbeat ACK（op 11）** 置回 true。到下一次发跳的时刻如果上一跳还没有 ACK，说明连接已经
失效：记 warn，以 4000 关闭并重连 [S43]。Discord 主动发来 op 1 时立即回一跳，不改 `acked`。

**断线与重连**：连接关闭时（`close` 事件）按关闭码分三类 [S55]：

| 关闭码 | 处理 |
|---|---|
| 4004（token 无效）、4010、4011、4012（分片与版本问题）、4013、4014（intent 无效或未开启） | 致命：记一条以 `fatal:` 开头、带原因与处理办法的 warn，**不再重连**。修正配置后重启 dsh |
| 4007（序列号无效）、4009（会话超时） | 清掉 `sessionId`、`seq`、`resumeUrl`，重连时重新 Identify |
| 其它（含 1006 这类没有明确含义的断开） | 保留会话，重连时 Resume |

收到 **Reconnect（op 7）** 或 **Invalid Session（op 9）** 时连接并未关闭，本 backend 主动以 4000
关闭再重连：op 7 直接关闭；op 9 的 `d` 为 `true` 时保留会话（可以 Resume），否则清掉会话 [S45]。
以 1000 或 1001 以外的码关闭，Discord 才会在几分钟内保留会话供 Resume [S45]。

重连等待取 §5.3 的退避序列，每次失败后取下一档，READY 或 RESUMED 后回到第一档。退避只限制
连不上时的尝试频率，不保证 Identify 的总次数：READY 会把序列重置回第一档，如果每次 READY 之后
立刻断开，仍会频繁 Identify。真正保护 Identify 额度的是 Resume，理由见决定 1。Resume 成功后
Discord 会按顺序补发断线期间的事件 [S45]，短暂断线时用户发的消息不会丢。

**`stop()` 怎样关闭**：置 `stopped`，清掉三个定时器，`close(1000, 'backend stopped')`，不等待
close 事件。1000 让 Discord 立即作废这个会话，退出后也不需要再 Resume。之后到达的 close 或
error 事件看到 `stopped` 直接返回，不会重连。

**运行时环境**：用 Node 自带的全局 `WebSocket` 与 `fetch`（本机 Node 24.22 验证可用），`start`
时发现两者任一不是函数就抛错；代理不在本设计范围内。

### 3.2 Intents

Identify 时传入 `GATEWAY_INTENTS` = `GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT` [S46]：

| Intent | 值 | 用途 | 在 Portal 的操作 |
|---|---|---|---|
| `GUILD_MESSAGES` | `1 << 9` | 服务器频道与 thread 里的 `MESSAGE_CREATE` | 无 |
| `DIRECT_MESSAGES` | `1 << 12` | 私聊里的 `MESSAGE_CREATE` | 无 |
| `MESSAGE_CONTENT` | `1 << 15` | 让消息对象里的 `content`、`embeds`、`attachments` 等内容字段有值 [S48] | 特权 intent，必须在 Bot 页打开 [S47] |

不订阅 `GUILDS` 与 reactions 相关的 intent（旧实现与 dsh-im 多订阅了 `GUILDS` [S4]，本设计用不到）。

**只处理“@ 机器人的消息”能否不申请 Message Content Intent**：官方规定没有该 intent 时，
发给应用的 DM、@ 了应用的消息，以及应用自己发的消息仍然带内容 [S48]，`mentions` 字段也不受它
影响。所以只看“正文能否拿到”，不申请也行。但本设计还支持入站引用：用户回复的那条消息通常
不是 @ 机器人的消息，它的快照 `referenced_message.content` 很可能为空，而这一点官方没有明文、
调研也没有实测。因此本设计**选择申请**，这是确定可行的做法。出错时的行为：用户没有在 Portal
打开它，Identify 后连接会被 4014 关闭 [S47]，backend 记 warn 并停止重连（§8.1）。用户打开后
重启 dsh。

### 3.3 事件形态与“@ 了机器人”的判定

只处理 `MESSAGE_CREATE`；其它事件名一律忽略。用到的字段 [S54][S60]：`id`、`channel_id`、
`guild_id`、`type`、`author.id`、`author.bot`、`webhook_id`、`content`、`mentions`、
`message_reference`、`referenced_message`。

- **私聊**：`guild_id` 缺失即为 DM。Interaction 的 ephemeral 消息也不带 `guild_id`，但它的作者
  就是 bot 自己，会被 §3.4 第 3 步过滤掉。
- **群聊**：`guild_id` 存在时，只有 `mentions` 数组里有 `id` 等于 bot id 的用户对象才算点到
  bot [S60]。正文里出现 `<@id>` 字样而 `mentions` 里没有的不算；回复 bot 的消息但不 @ 的不算；
  `mention_everyone`、`mention_roles` 不参与判定。这是本 backend 对合同 §5“`@` 判定由 backend
  定义”的选择，README 会写明。
- **bot id 从哪里来**：READY 事件的 `d.user.id`（§3.1）。不用 `GET /users/@me`，因为 `start` 里
  的那次请求可能因网络问题被跳过（§4.7），而 READY 一定先于任何消息事件。

### 3.4 `normalizeInbound` 的顺序与剔除 `@bot`

`normalizeInbound(message, botId)` 是纯函数，依次：

1. `message` 不是对象，或 `id`、`channel_id`、`author.id` 不是字符串 → `null`。
2. `type` 不是 0（普通消息）、19（回复）、21（thread 的首条消息）→ `null`。系统消息（入群、
   置顶等）与 slash command 的响应都在这一步被排除。
3. `author.bot === true`、`author.id === botId`、`webhook_id` 存在 → `null`：bot 自己、其它 bot
   与 webhook 发的消息都不是用户输入。
4. `guild_id` 缺失即为私聊，跳过这一步；存在即为群聊，`mentions` 不含 bot → `null`（§3.3）。
5. `content` 不是字符串 → `null`。群聊里剔除 `@bot`，私聊原样保留；`trim()` 后为空、没有附件、引用也没有内容 → `null`
   （贴纸、embed，或只发了一个 `@bot` 而没有回复任何消息）。
6. 拼引用块（§3.5），返回 `Inbound`。

**剔除 `@bot`**（`stripBotMention`）：只对群聊的正文做，删除其中**所有** `<@botId>` 与已弃用的
`<@!botId>` 写法 [S70]，其它内容原样保留。其他用户的 `<@id>` 不动，所以 `hi <@bot> <@alice>` 变成
`hi <@alice>`；删掉后留下的空格不合并，`hey <@bot> please` 变成 `hey  please`，最后整体 `trim()`。
引用块来自被引用消息的 `content`，不做剔除（合同 §5、§6）；私聊的正文也不做（合同 §5“DM 文本不按
mention 处理”）。

### 3.5 引用拼装

消息带 `message_reference` 且 `referenced_message` 是对象、其 `content` 是非空字符串时，拼引用块
（`buildQuote`）：把 `content` 的换行统一为 `\n`，超过 §5.3 的引用上限时截断并加 `…`（不切在
代理对中间），去掉末尾的空行，每行前面加 `> `（空行写成 `> `），块末加一个 `\n`，然后紧接正文。

`referenced_message` 缺失（Discord 没有去取）或为 `null`（原消息已删除）[S60]，以及被引用的消息
没有文字（图片、文件）时，省略引用块，只送正文。不调用 `GET /channels/{id}/messages/{id}` 补取：
补取需要额外的权限 `READ_MESSAGE_HISTORY` 和一次网络请求，而合同允许引用内容缺失时省略引用块。
引用里的 `<@id>` 保持原样。

**出站引用不做。** 合同把它列为可选；做了反而多一个失败点——带 `message_reference` 的回复需要
`READ_MESSAGE_HISTORY` 权限，缺少时整个请求被拒绝，`fail_if_not_exists: false` 规避不了
[S56][S61]。旧实现的 `outboundQuote` 配置随之去掉。

### 3.6 `/set-window-here`、去重、`allowedUsers` 与窗口过滤

runtime 的 `onMessage` 是同步函数，顺序固定；`input` 在它的同步段被调用，两条消息调用 `input`
的先后就是它们到达 Gateway 的先后。

```ts
function onMessage(message) {
  if (stopped || botId === null) return
  if (typeof message?.id !== 'string' || seen.has(message.id)) return   // 去重，见下
  remember(message.id)

  const inbound = normalizeInbound(message, botId)
  if (!inbound) return

  // 1. allowedUsers：非空时 senderId 必须在名单里
  if (config.allowedUsers.length > 0 && !config.allowedUsers.includes(inbound.senderId)) {
    warn(`ignored message from user ${inbound.senderId}: not in allowedUsers`)
    return
  }

  // 2. 截获命令：剔除 @bot 之后、拼引用之前的正文恰好等于命令
  if (inbound.body === '/set-window-here') {
    pin = inbound.channelId
    sendReceipt(inbound.channelId)     // 不等待，不调用 input
    return
  }

  // 3. 窗口过滤：已固定时其它聊天静默忽略；未固定时把本条所在的聊天固定
  if (pin !== null && pin !== inbound.channelId) return
  pin ??= inbound.channelId

  // 4. 送入核心
  info(`accepted ${inbound.direct ? 'DM' : 'guild'} message from user ${inbound.senderId}`)
  void input(`${inbound.quote}${inbound.body}`)
}
```

- **窗口身份**：`channel_id`。每个 DM、每个频道、每个 thread 各是一个窗口。thread 内消息的
  `channel_id` 就是 thread 的 id，这是调研依据官方定义做的推断 [S60][S75]，没有实测；本设计不做
  任何依赖它的判断，只是原样把 `channel_id` 当作窗口身份和发送目标。
- **命令识别**：按 README §4。群里的命令同样要点到 bot，`<@bot> /set-window-here` 剔除后
  恰好等于命令；带参数、多余文字或换行的按普通输入走完管道。用户手打的 `> ` 行是正文的一部分。
- **放行顺序**：`allowedUsers` 先于截获，截获先于窗口过滤，所以任何聊天（包括当前固定的窗口
  本身）里的命令都能重新固定；同一窗口重复执行也固定并发回执。
- **去重**：`seen` 是最近若干个 `message.id` 的集合（容量见 §5.3），超出后删最旧的。Discord 不
  保证事件只送达一次 [S73]，没有它同一条用户消息可能进入核心两次。
- **日志**：每条进入 `input` 的消息记一条 info，含 DM 或群聊与发送者 id。它是用户确认“已连上”
  和查自己 user id 的办法（§6）。
- 被 `normalizeInbound` 拒绝、不在白名单、来自其它窗口的消息都不调用 `input`，也不改变窗口。

## 4. 出站数据流

### 4.1 输出点

输出点就是 `pin`（§3.6），只在内存里。`send` 在开始执行时读取它：之后重新固定时，在途的
`send` 仍发往旧频道，之后的 `send` 发往新频道。没有 `pin`、未 `start`、已 `stop`，或参数不是
字符串时，`send` 直接返回 `false`。

### 4.2 分段与逐条发送

`send(text)` 与固定回执共用 `launch` 与 `deliver`：

```ts
async function deliver(text, channelId, deadline, signal): Promise<boolean> {
  for (const chunk of segmentText(text, TEXT_MAX)) {
    if (stopped || signal.aborted || clock.now() >= deadline) return false
    if (!(await sendChunk(chunk, channelId, deadline, signal))) return false
  }
  return true
}
```

- 分段用共享的 `segmentText(text, TEXT_MAX)`，规则由共享模块保证：拼接无损、footer 落在最后
  一段、不拆代理对和 CRLF。上限的理由见 §7.1。
- 每段的请求：`POST /channels/{channelId}/messages`，请求体固定为

  ```json
  { "content": "<这一段的文本>", "allowed_mentions": { "parse": [] } }
  ```

  `allowed_mentions.parse` 为空表示这条消息里的任何 `@`（用户、角色、`@everyone`）都不触发通知
  [S62]：出站文本来自模型，可能带着用户输入里的 `<@id>`，不能让它通知别人。文本本身照常显示。
- 核心保证 `send` 串行调用（合同 §1），所以这里没有队列、没有并发控制；调用顺序就是气泡顺序。
- `text` 为空或只有空白时不产生气泡，不调用发送接口，返回 `true`。
- 部分分段已发出、后续分段失败时，`send` 返回 `false`，已发出的气泡不撤回。

### 4.3 发送节奏与 429

Discord 的限速按路由计算，发消息的额度按频道分别计；具体数值官方不公布，并明确要求不要写死
[S57]。超出时返回 429，响应体带 `retry_after`（秒）[S58]。本 backend 的选择：

- **不在本地控制发送节奏**：不预设“每秒几条”，也不解析 `X-RateLimit-*` 响应头做预防。`send`
  串行、一次只发一条，速率本来就低；无论是否预防，等待多久都由平台决定，预防只能省下很少的
  429 响应。取舍见 §8.2。
- **`sendChunk` 只有两条规则**：
  1. 发之前检查 `stopped`、`signal.aborted` 和剩余时间，任一不满足就返回 `false`；单个请求的
     超时取 `HTTP_TIMEOUT_MS` 与剩余时间中的较小者。
  2. 只有 `status === 429` 才重试：按 §5.3 的 429 等待规则睡一会儿，然后重发同一段。这时平台
     明确没有创建消息，重发不会产生重复气泡。仍是 429 就按新的 `retry_after` 再等；等待会让
     这次调用超过截止时间（§4.4）时不再等待，记 warn 并返回 `false`。重试次数不另设上限，由
     截止时间约束。
- 其它失败（400、403、5xx、网络错误、超时、被中止）不重试——请求可能已经到达平台，重发可能
  重复——记 warn 并返回 `false`。

### 4.4 有限时间返回

- **截止时间**：每次 `send`（以及每条回执）从调用起有 `SEND_DEADLINE_MS` 的预算，覆盖全部分段
  与 429 等待。单个 HTTP 请求另有 `HTTP_TIMEOUT_MS` 的超时，所以网络不通时远早于截止时间就
  返回 `false`。
- **放弃只有一种机制**：`launch` 为这次调用建一个 `AbortController` 并登记进 `active`，用
  `clock.sleep(SEND_DEADLINE_MS)` 起一个到截止时间的计时；`stop()` 和计时到期做的都是
  `controller.abort()`。`api.createMessage` 收到的 `signal` 一旦中止，请求真正停下；同时
  `send` 返回的 `Promise.race`（`deliver(...)` 对上“`signal` 中止即 `false`”）立刻变成
  `false`，不依赖 `fetch` 是否响应中止信号。`deliver` 在每段之前检查 `signal.aborted`，不会在
  已经报失败之后继续发后面的分段。
- **定时器不残留**：截止计时器和 429 等待计时器都通过 `clock.sleep(ms, signal)` 建立，`signal`
  中止时立即结束；`send` 与回执结束后再清除一次。这样每次发送最多只留下一个到截止时间为止
  的计时器，`stop` 之后不会拖慢进程退出。
- 单条逻辑消息的段数没有另设上限；截止时间前发不完的段不会发出，`send` 返回 `false`。

### 4.5 `stop` 与启动期间的 `stop`

```ts
async function stop() {
  if (stopped) return
  stopped = true
  for (const controller of active) controller.abort()   // 在途 send 的 race 变为 false；回执被放弃
  active.clear()
  gateway.stop()
}
```

`stop` 返回后 `onMessage` 的第一行就会返回，不可能再调用 `input`。`imi_backend_stop` 先把模块变量
清空再调用 `runtime.stop()`，之后的 `send` 直接返回 `false`。`stop` 可重复调用。

`imi_backend_start` 尚未返回时调用了 `imi_backend_stop`：`stop` 记下“已停止”，此时还没有
runtime 可停；`start` 在 `runtime.start()` 返回后检查到它，停止刚创建的 runtime 并以错误结束，
插件加载失败（与旧实现一致）。

### 4.6 固定回执

`sendReceipt(channelId)` 不等待地调用 `launch('[窗口] 已固定在此处。', channelId)`，结果为
`false` 且不是 `stop` 导致时记一条 warn。回执与 `send` 可能同时调用平台 API，不串行。因为与
`send` 共用 `deliver`，回执只在 429 时按 `retry_after` 等待后重发（受回执自己的截止时间
约束），其它失败不重试；失败只记 warn，不回滚已经完成的固定；`stop` 时在途的回执被中止。
回执不经过核心，不产生核心事件。

### 4.7 `start`

`start()` 先调用 `api.getMe`（超时 `HTTP_SHORT_TIMEOUT_MS`）：401 时抛错，提示检查环境变量里的
token（`cause` 带原始错误）；其它失败只记 warn，继续启动；返回的身份 `bot` 不为 `true` 时抛错。
然后 `gateway.setHandlers({ onReady, onMessage })`、`gateway.start()`、置 `started`。

`GET /users/@me` 只为了一件事：token 无效是配置错误，按合同应在 `start` 阶段让插件加载失败，而
不是加载成功后只在日志里报 4004。网络错误或超时不阻塞启动（合同 §11），由 Gateway 自己重连。
bot id 不从这里取，理由见 §3.3。READY 之前 `botId` 为 `null`，此间到达的 `MESSAGE_CREATE`（按
协议不会发生）被 `onMessage` 的第一行忽略。

## 5. 配置

### 5.1 读取的键

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `botTokenEnv` | 可选 | `DSH_IMI_DISCORD_BOT_TOKEN` | 存放 Bot Token 的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许使用的 Discord 用户 id 列表；元素是 snowflake 的字符串形式（YAML 里要加引号）；空表示不限制 |

未知键与核心键（包括 `markdown`，见 §7.3）忽略。类型不对时 `imi_backend_start` 抛出带键名的
错误，插件加载失败。显式写成 `allowedUsers: null` 是配置错误，不等于“不限制”。

### 5.2 凭据

Token 只从环境变量读取（名字由 `botTokenEnv` 指定），不接受写进 YAML。校验：非空、不含空白
字符、长度不超过 512；不检查它的形态——dsh-im 的三段式正则不是官方规范 [S24]。不满足时抛错，
错误信息只含变量名，不含 token。Token 出现在 `Authorization` 请求头里，`api.ts` 的错误信息与
日志都不含请求头、请求体或 token；请求使用 `redirect: 'error'`，避免带着 token 跟随重定向。

### 5.3 常量

| 常量 | 值 | 说明 |
|---|---|---|
| Gateway 地址 | `wss://gateway.discord.gg/?v=10&encoding=json` | 官方示例地址 [S42]；Resume 时改用 `resume_gateway_url` |
| `GATEWAY_INTENTS` | `(1 << 9) \| (1 << 12) \| (1 << 15)` = 37376 | §3.2 |
| REST 地址 | `https://discord.com/api/v10/` | 版本写在路径里 [S71] |
| User-Agent | `DiscordBot (https://github.com/atomic-kernel/dsh-imi, 0.2)` | 官方要求的格式 [S71]；旧实现的 `dsh-imi-discord/0.1` 不合要求 |
| `TEXT_MAX` | 1900 | 分段上限（UTF-16 code unit），§7.1 |
| `SEND_DEADLINE_MS` | 60 000 | 一次纯文字 `send` 或一条回执的总预算；带媒体另加每媒体 `MEDIA_BUDGET_MS`（§11.2） |
| `HTTP_TIMEOUT_MS` | 15 000 | 单个发消息请求的超时 |
| `HTTP_SHORT_TIMEOUT_MS` | 10 000 | `getMe` 的超时 |
| `CONNECT_TIMEOUT_MS` | 20 000 | 连接后等待 Hello 的时间 |
| 重连等待 | 1 s、3 s、5 s、10 s、30 s | §3.1 |
| 429 等待 | `retry_after` 换算为毫秒，缺省 1 s，下限 500 ms | §4.3 |
| 去重容量 | 1000 个 `message.id` | §3.6 |
| 引用上限 | 1000 | 引用块的截断长度（UTF-16 code unit） |

旧实现里的 `outboundQuote`（§3.5）、`sendTimeoutMs`、`connectTimeoutMs`、`gatewayUrl`、
`apiBaseUrl` 都不再是配置项：前者功能已去掉，其余没有必须可调的理由，出了问题也只需要一个
稳妥的固定值。

## 6. 登录

不需要扫码，也不需要 `login/` 脚本。凭据是否有效由 `start` 里的 `GET /users/@me` 检查
（§4.7），无效时插件加载失败并说明原因；Intent 是否开启、bot 能否连上只能通过 Gateway 握手
确认，`start` 之后看日志即可（§3.1、§8.1）。单独的检查脚本要么重复 Gateway 的握手逻辑，要么
只能查 token 而查不出最常见的 Intent 配置错误。

用户要做的步骤（创建应用、取得 Bot Token、打开 Message Content Intent、配置安装链接的权限、把
bot 加入服务器）写在 README 里，按调研 §3 [S69][S47][S68]。设置 `allowedUsers` 需要自己的
用户 id：从 `accepted … from user <id>` 这条 info 日志里读出来，填进名单后重启；也可以在
Discord 客户端里开启开发者模式后复制。

## 7. 平台限制的应对

### 7.1 单条消息长度

`content` 上限是 2000 个字符 [S63]。官方没有写明按 UTF-16 code unit 还是按 Unicode 码点计数
（**未确认**）。`TEXT_MAX` 按 UTF-16 code unit 计：一段的 UTF-16 长度不小于它的码点数，所以
无论按哪种方式计数，1900 都不超过 2000；留出 100 的余量只是不把上限用满。

### 7.2 回复预算

规则见 §4.3、§4.4。额度按频道分别计算，官方不公布每频道的条数 [S57]，也不区分“主动发送”与
“被动回复”。用户看到的结果：很长的回复分段发出时可能中途停顿几秒（429 等待）；截止时间内
发不完时 `send` 返回 `false`，核心随后发送 `[发送失败] 消息未送达。`。

### 7.3 Markdown

Discord 客户端总是按 Markdown 的一个子集渲染 `content`，没有任何关闭它的请求参数或消息标志
[S70][S80]。本 backend 对此的处理是**什么都不做**：

- **不读取 `markdown` 键**。核心的这个键只改变核心输出文本的形状（粗体、代码块、分隔线等），
  本 backend 把收到的文本原样放进 `content`，不转换、不转义、不包代码块。
- **核心 `markdown: false`（默认）时文本里的 Markdown 符号可能被渲染，这一情况不处理。** 理由：
  转义规则没有官方明文（**未确认**），写一个转义器容易出错；把整段文本放进代码块会让所有输出
  变成等宽字体、链接不可点击，还使每段都要减去围栏的长度；而意外渲染（例如文件名里的 `_` 变成
  斜体）只影响外观，不改变内容。唯一有实际影响的 mention 通知已经被 `allowed_mentions` 关闭
  （§4.2）。
- README 会写明：在 Discord 上可以把 `markdown` 设为 `true`，粗体、行内代码、围栏代码块都能
  渲染；表格没有对应语法（官方语法列表里没有表格，属推断 [S80]），会显示成带竖线的原文；
  标题与列表在普通频道是否渲染官方来源互相矛盾（**未确认** [S75][S80]），本设计不依赖它们。
  分段可能切在代码块中间，各段独立渲染，本 backend 不另做处理。

## 8. 错误处理

尺度：记日志（只用 `logger.info` / `logger.warn`，合同注入的 logger 只保证这两个方法）、返回
`false`、让插件加载失败；不做重试框架。唯一的后台重连是 Gateway 自己的（§3.1），它是合同 §4
要求 backend 承担的职责。日志前缀 `[dsh-imi:backend:discord]`；不再重连的致命情况也用 warn，
消息以 `fatal:` 开头，便于在日志里检索。

### 8.1 各失败路径

| 路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context` 缺 `logger` 或 `input` | `start` 抛错 | 插件加载失败 |
| 配置键类型错误、环境变量里没有 token、token 含空白 | `start` 抛错，信息含键名或变量名 | 插件加载失败 |
| 运行环境没有全局 `WebSocket` 或 `fetch` | `start` 抛错，提示需要 Node 22.4 以上 | 插件加载失败 |
| `getMe` 返回 401 | `start` 抛错，提示检查 token | 插件加载失败 |
| `getMe` 返回的身份不是 bot 账号 | `start` 抛错 | 插件加载失败 |
| `getMe` 网络错误或超时 | 记 warn，继续启动 | 日志 |
| Gateway 以 4004 关闭 | 记 `fatal:` warn，提示检查 token；停止重连 | 日志；聊天里没有回复 |
| Gateway 以 4014 / 4013 关闭 | 记 `fatal:` warn，提示在 Developer Portal 打开 Message Content Intent；停止重连 | 同上 |
| Gateway 以 4010 / 4011 / 4012 关闭 | 记 `fatal:` warn（本 backend 单 shard、API v10，这些码说明服务器数量超出单 shard 或平台版本变化）；停止重连 | 同上 |
| socket 的 `error` 事件 | 记 warn，不做别的；重连由随后的 `close` 事件触发 | 日志 |
| Gateway 其它原因断开、心跳没有 ACK、收到 op 7 或 op 9、超时没有收到 Hello | 记 warn，以 4000 关闭并按退避重连，优先 Resume | 日志 |
| 收到无法解析的帧 | 记 warn，忽略这一帧 | 日志 |
| 非白名单用户的消息 | 忽略，记 warn（含发送者 id，方便设置白名单） | 日志 |
| 其它窗口的普通消息 | 静默忽略 | 无（README 约定） |
| `send`：429 | 按 `retry_after` 等待后重发（记 warn）；等待会超出截止时间时不再等待，记 warn 并返回 `false` | 通常无感；失败时聊天里的 `[发送失败]`、日志 |
| `send`：401 | 不重试，返回 `false`，记 warn 提示检查 token（token 可能被重置） | `[发送失败]`、日志 |
| `send`：403 | 不重试，返回 `false`，记 warn（含 Discord 错误码，提示检查 bot 在该频道的发送权限） | 同上 |
| `send`：其它 API 错误、网络错误、超时 | 不重试，返回 `false`，记 warn（含方法名、状态码、Discord 错误码） | 同上 |
| `send`：请求不响应中止 | 截止时间到时中止请求并在截止时间内返回 `false`（§4.4），记 warn | 同上 |
| 固定回执发送失败 | 只在 429 时按 `retry_after` 等待重发，其它失败不重试；只记 warn，窗口固定仍然生效 | 日志 |
| `stop` 时的在途 `send` / 回执 | `send` 返回 `false`，回执放弃，不记日志 | 无 |

### 8.2 调研中“未确认”事项的取舍

对应调研 §6.9：

| 未确认项 | 取舍 | 出错时怎样知道 |
|---|---|---|
| 发消息与编辑消息的具体限速数值 | 不预设数值，不做本地节流；只响应 429（§4.3） | 日志里的 `rate limited` warn |
| bot token 是否会自动过期 | 不做假设；`start` 时被拒绝则加载失败，运行中被拒绝（401、4004）则报错并停止重连，更新 token 后重启 | 加载失败 / 日志 |
| 2000 的计数单位 | 按 UTF-16 计的 1900 分段（§7.1） | 不会出错 |
| 普通频道是否渲染标题与列表 | 不依赖；文本原样发送 | 只是显示差异 |
| 是否存在提高单路由限速的办法 | 不涉及；预算不够时表现为 429 或截止时间到期 | `[发送失败]`、日志 |
| 反斜杠转义 Markdown 的规则 | 不转义（§7.3） | 只是显示差异 |
| Discord 是否支持表格 | 不转换；README 说明表格会显示为原文 | 显示差异 |
| 不申请 Message Content Intent 时 @ 消息的内容是否完整 | 申请该 Intent（§3.2） | 4014 时日志报错 |
| thread 内消息的 `channel_id` 是否就是 thread 的 id | 不做判断，原样使用 `channel_id`（§3.6） | 若推断不成立，回复会出现在 thread 的父频道 |
| 特权 Intent 的审核门槛（两种表述） | 不涉及；用户数少于 10,000 的应用直接在 Portal 打开 [S47]，README 照此写 | 打不开时按 Portal 的提示处理 |
| Node 版本要求（调研未核实）与代理 | 写明 Node 22.4 以上（全局 `WebSocket` 在该版本标为稳定，本机 24.22 验证）；不内建代理，README 写明运行环境需要能直连 `discord.com` 与 `gateway.discord.gg` | 启动时缺少全局对象则加载失败；连不上时 Gateway 持续重连并记 warn |

## 9. 测试计划

全部用 `node:test` + `node:assert/strict`，不访问真实平台。注入点各一行：

- `createDiscordApi({ token, fetchImpl })`：`fetchImpl` 用脚本化的假 `fetch`。
- `createGateway({ ..., createWebSocket, reconnectDelaysMs, connectTimeoutMs, timers })`：
  `createWebSocket` 返回记录发出的帧、可推送服务端帧与关闭码的假 socket；`timers` 是只在校准
  时间推进时触发的假定时器（不依赖真实定时器）；首跳的随机抖动用 `Math.random` 的 mock 固定。
- `createRuntime({ ..., api, gateway, clock })`：`api`、`gateway` 用记录调用、按脚本成功或失败的
  替身；`clock` 是可用 `advance(ms)` 推进的虚拟时钟。
- `silentLogger()` 收集日志；另有构造 DM、群聊、回复消息的辅助函数。

对应 `backends/README.md` §6：

| §6 条目 | 用例 |
|---|---|
| 入站过滤 | DM 进 `input`；群里 `mentions` 含 bot 进 `input`；正文里有 `<@bot>` 字样但 `mentions` 不含的不进；回复 bot 但不 @ 的不进；bot 自己（`author.bot`）、ephemeral 消息、webhook、系统消息（其它 `type`）不进；非白名单用户不进且记 warn；贴纸 / embed（`content` 为空且无附件、无引用）不进；只发 `<@bot>` 且没有引用时不进，带引用时 `input([], quote)`；READY 之前到达的消息不进 |
| 引用拼装 | 回复文本消息得到 `> 引用\n正文`；只 `<@bot>` 回复一条消息得到 `input([], quote)`（核心不加 `> `）；引用里的 `<@bot>` 保留、正文的 `<@bot>` 被剔除；`referenced_message` 为 `null`、缺失、无文字时没有引用块；超过上限的引用被截断且不切代理对；多行引用每行以 `> ` 开头 |
| 窗口固定 | 首条有效消息后 `send` 发往该 `channel_id`；其它聊天（另一个 DM、另一个频道、另一个 thread）的消息不进 `input`；`/set-window-here` 在另一个聊天重新固定并回执到新 `channel_id`；`<@bot> /set-window-here` 也算命令；`/set-window-here now` 进 `input`；引用回复时的命令也算；非白名单用户的命令被忽略；在途 `send` 期间用命令重新固定，旧频道收到剩余分段、新频道收到之后的 `send`；同一 `message.id` 重复送达只调用一次 `input` |
| 回执 | 文本为 `[窗口] 已固定在此处。`，目标为命令所在 `channel_id`；发送失败只记 warn，窗口仍已固定；`stop` 时在途回执被放弃，之后不再调用发送接口；回执不调用 `input` |
| 发送 | 两条逻辑消息按调用顺序发出；9000 字符的消息分成 5 段、顺序不变、`join('')` 等于原文；每段请求都带 `allowed_mentions: { parse: [] }`；`send('')`、`send('   ')` 返回 `true` 且不调用发送接口；没有输出点、未 `start`、已 `stop` 时返回 `false`；`send(42)`、`send(undefined)` 返回 `false`；500、403、网络错误、超时返回 `false` 且不抛；429 且 `retry_after` 在截止时间内则虚拟时钟推进后重发同一段并返回 `true`；`retry_after` 超出截止时间返回 `false`；连续 429 直到截止时间返回 `false`；请求不响应中止时，虚拟时钟推进到截止时间后 `send` 返回 `false`，替身看到的 `signal` 已中止；结束后不残留计时器 |
| `stop` | `stop` 后推送的消息不再调用 `input`；挂起的发送在 `stop` 后立即以 `false` 结束；`imi_backend_stop` 在未 `start` 时是无操作 |
| `send` 不调用 `input` | 在 `await send()` 期间置标志，断言 `input` 从未在标志置位期间被调用 |

另外覆盖本设计特有的行为：

- `index.test.ts`：只导出三个合同函数；缺 `logger` / `input` 抛错；缺 token、token 含空白抛错且
  不访问网络；重复 `start` 抛错；`send` 在 `start` 前返回 `false`；`getMe` 返回 401 或非 bot 账号
  时 `start` 抛错；`getMe` 网络错误时 `start` 成功且记 warn；`start` 进行中调用 `stop`，`start`
  以错误结束且连接被关闭。
- `config.test.ts`：两个键的默认值、类型错误、`allowedUsers` 的字符串形式与重复项。
- `api.test.ts`：请求 URL、鉴权头、`Content-Type`、User-Agent 的格式；401 归一化为 `status`；
  429 的 `retry_after` 与 `Retry-After` 头归一化为 `retryAfterMs`；非 JSON 的 429、网络错误、
  超时、中止都抛 `DiscordApiError`；所有错误信息不含 token。
- `gateway.test.ts`：Identify 帧的字段（`intents`、`token`、不带 `$` 前缀的 `properties`）；
  `sessionId` 与 `seq` 齐全时发 Resume、否则发 Identify；首跳延迟落在 `[0, interval)`；没有 ACK、
  op 7、op 9、超时没有 Hello 都以 4000 关闭并按给定序列重连；4007 之后重新 Identify；op 9 的
  `d` 为 `true` 时保留会话；致命关闭码后不再重连且记 `fatal:` warn；`error` 事件只记 warn；
  READY 调用 `onReady` 并保存会话；RESUMED 后重连计数归零；`stop` 以 1000 关闭且之后不再重连；
  只有 `MESSAGE_CREATE` 交给 `onMessage`。

真机验证（需要 Bot Token、一个私聊和一个测试服务器，不纳入 `node --test`）：README 的登录步骤、
私聊与频道里的 `@`、thread 里的收发、回复消息时的引用块、`/set-window-here`、长回复的 429 等待、
断网后的 Resume。

## 10. 与 `backends/README.md` 或合同不一致的地方

1. **`allowedUsers` 按用户 id 匹配。** 合同 §5 规定非空时按该 backend 文档定义的用户标识匹配，
   本 backend 定义的标识是用户 id，与合同一致：数字 id 稳定且每个用户必有，而 username 由用户
   自行设置，拿它做白名单既容易填错也容易被冒名；README 会写明怎么拿到自己的 id（§6）。
2. **固定回执在 429 时按 `retry_after` 等待重发，其它失败不重试。** 这与 README §4 的规定一致
   （“遇到平台限流时，可以按平台给出的等待时间、在超时范围内重发；其它失败不重试”）：回执与
   `send` 共用 `deliver`，而 429 是平台明确没有投递的情形，等待重发不会产生重复回执；等待受回执
   自己的截止时间约束。
3. **不提供 `login/` 脚本。** README §2 的目录布局为需要扫码或检查凭据的平台列了 `login/`；
   Discord 两者都不需要，理由见 §6。

除以上三处外，其余都与 README 和合同一致。与旧实现相比：去掉了出站引用与五个配置键（§3.5、
§5.3）、不再订阅 `GUILDS`（§3.2）、不再把 Gateway 地址与 REST 地址做成配置、User-Agent 改为
官方要求的格式（§5.3）。

## 11. 媒体与引用设计（2026-12-20 追加）

> 状态：**已实现**（2026-12-20 设计定稿并落地）。lead 已定的 5 条列在 §11.1；§11.10 的拍板结果已回填，
> 与伪码的出入记在 §11.11。事实依据是 [研究 §9](../research/discord.md#9-媒体与引用开放平台事实与参考2026-12-20-补查)
> （下文 `[S82]`–`[S87]` 沿用该文编号；`[S56]` / `[S57]` / `[S58]` / `[S67]` 是本文 §3 时代已引用的错误码、限速、权限来源）。
> 合同条款：[backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；总设计
> [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。组织方式与
> [wecom §11](../../wecom/docs/design/wecom.md#11-媒体与引用设计2026-12-20-追加)、
> [qq §12](../../qq/docs/design/qq.md#12-媒体与引用设计2026-12-20-追加)、
> [telegram §11](../../telegram/docs/design/telegram.md#11-媒体与引用设计2026-12-20-追加)、
> [feishu §13](../../feishu/docs/design/feishu.md#13-媒体与引用设计2026-12-20-追加) 对齐，便于对照；本节只写 Discord 特有的部分。

### 11.1 已定（lead 拍板）

1. **一条消息一次 `input`，不合并**。入站 `attachments[]` 按出现顺序映射：`content_type` 以 `image/` 开头 → 下载 URL（CDN，免鉴权）整读 →
   `{ type:'image', data, mediaType }`；其它 → 流式 `context.stage(name, stream)` → `{ type:'file', path, name: filename }`。
   `audio/*` / `video/*` 不下载，气泡里留一行 `[语音]` / `[视频]`（纯语音 / 纯视频也算一次输入；拍板点 1 取 B）；
   stickers / embeds **不进输入**：有正文取正文，否则整条忽略。
   下载失败 → 占位。
2. **引用**：`message_reference` + `referenced_message`（网关未带时是否 `GET` 补取见拍板点 2）；被引用消息的 `attachments` 同样下载进 quote 气泡。
3. **出站**：image / file → `POST /channels/{id}/messages` multipart（`payload_json` + `files[0]`），**用 shared `multipartBody` 流式**；
   文字照常 JSON；**不合并 caption、每个媒体单独一条消息**（与 feishu / qq 一致，最简）；失败原位占位继续、返回 `true`；
   媒体消息同样受 429 / `Retry-After` 约束（沿用现有处理）。
4. **过滤**（白名单 / 群 @ / 私聊 / 窗口）全部通过后才下载。
5. **不做**：语音、视频、sticker、embed、重试、断点、清理。

### 11.2 模块与类型

| 文件 | 改动 |
|---|---|
| `src/inbound.ts` | `DiscordMessage` 已是开放索引签名，补注释说明会读 `attachments` / `sticker_items` / `embeds` / `message_reference` / `referenced_message`；新增 `DiscordAttachment`、`MediaRef`、`Quote`、`mediaRefs()`、`quoteOf()`；`quotedText()` 不变；`Inbound` 新增 `media`，`quote: string` 改为 `quote: Quote \| null`；丢弃条件从 `body === ''` 改为 `body === '' && media.length === 0` |
| `src/api.ts` | `request`（`api.ts:74-111`）拆成「发请求」`sendRequest(path, label, init, params)` 与「读结果」`readResult(label, response)` 两步，JSON 与 multipart 共用后半；`createMessage` 不变；`DiscordApi` 新增 `createMessageWithFile`；`DiscordApiError` 不变 |
| `src/runtime.ts` | `Runtime.send(text)` → `send(bubble)`；`RuntimeDeps` 多 `stage`、`fetch?` 与测试缝 `downloadTimeoutMs?`（下表）；`onMessage` 保持同步，下载放进到达序链（§11.4）；`sendChunk` 的循环体抽成 `attempt(request, …)`，`deliver` 泛化为逐部件（§11.6）；新增 `processInput` / `toBubble` / `materialize` / `load` / `deliverText` / `sendMedia` / `uploadFile`；`stop()` 中止在途下载；新增常量（下表） |
| `src/index.ts` | `createRuntime({ …, stage })`（`stage` 已在 start 校验，`index.ts:38`）；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`，删掉 `bubbleToText` 的 import（`index.ts:11`、`:71`） |
| `backends/shared/src/bubble.ts` / `multipart.ts` | 不变：`mediaPlaceholder(part)`（`bubble.ts:15-17`）与 `multipartBody(fields, file)`（`multipart.ts:34-76`）直接 import |
| `src/config.ts` | 不变 |

类型（`inbound.ts`）：

```ts
/** 消息 `attachments[]` 的一项（研究 §9.1）；只读 url / filename / content_type。 */
export interface DiscordAttachment { url?: unknown; filename?: unknown; content_type?: unknown; [key: string]: unknown }
/** 一条消息里的一个媒体，顺序 = attachments[]：image / file 由 runtime 下载；voice / video 不下载，留一行占位文字。没有可用 url 的项在 mediaRefs 就跳过，所以 url 恒为 string。 */
export type MediaRef =
  | { kind: 'image'; url: string; mediaType: string; name?: string }
  | { kind: 'file'; url: string; name: string }
  | { kind: 'voice' }
  | { kind: 'video' }
/** 被引用消息：text 已按 §3.5 归一 / 截断（可为空串），media 是它的附件；两者皆空时 quoteOf 返回 null。 */
export interface Quote { text: string; media: MediaRef[] }
export interface Inbound {
  messageId: string; channelId: string; senderId: string; direct: boolean; body: string   // 不变
  media: MediaRef[]          // 新增：本条消息要下载的附件，顺序 = attachments[]
  quote: Quote | null        // 原 quote: string
}
/** attachments（可为 undefined / 非数组）→ 媒体引用，规则见 §11.3。 */
export function mediaRefs(attachments: unknown): MediaRef[]
/** referenced_message（对象 / null / 缺失）→ Quote | null。 */
export function quoteOf(referencedMessage: unknown): Quote | null
```

类型（`api.ts`）：

```ts
import { multipartBody, type UploadFile } from '../../shared/src/multipart.js'
export interface DiscordApi {
  getMe(params?: RequestParams): Promise<DiscordUser>                                                 // 不变
  createMessage(params: RequestParams & { channelId: string; content: string }): Promise<void>       // 不变：JSON
  /** POST /channels/{id}/messages，multipart：payload_json + files[0]；不带 content。每次调用现拼 body（429 重试由调用方再调）。 */
  createMessageWithFile(params: RequestParams & { channelId: string; file: UploadFile }): Promise<void>
}
// UploadFile = { name, contentType, size, open(): AsyncIterable<Uint8Array> }（shared multipart.ts:12-17）；
// name 同时用作 files[0] 的 filename 与 payload_json.attachments[0].filename。
```

`createRuntime` 的参数多两个注入（`import type { StageFn } from '../../../src/backends.js'`）：
`stage: StageFn`、`fetch?: (url: string, init?: RequestInit) => Promise<Response>`（缺省 `globalThis.fetch`，**只用于入站 CDN 下载**，
不经 `api.ts`——下载不带 `Authorization`）；另有 `downloadTimeoutMs?` 一个可选测试缝（`AbortSignal.timeout` 走真实定时器，不缝就得真等 60 s），
缺省即下表常量（不进配置）。上传超时与媒体预算不需要缝：fake api 走脚本，截止时间在假时钟上推进（§11.11）。

新增常量（`runtime.ts`，与 §5.3 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 单个入站附件「响应头 + 正文流」的总上界（与 telegram / feishu / qq / wecom 一致）；每次 `load` 各自计时，不是整条消息 |
| `UPLOAD_MAX_BYTES` | 20 MiB（20 971 520） | bot 默认单文件上限 [S85]；`stat.size` 超过即占位，不发请求、不读文件；0 字节同样占位（lead 拍板）。加成服务器可能放宽到 25 MiB（单请求上限 [S82]），本 backend 不探测 |
| `UPLOAD_TIMEOUT_MS` | 120 000 | 单个 `createMessageWithFile` 请求的超时上界（即 `attempt` 的 `timeoutCap`）：现有 `HTTP_TIMEOUT_MS = 15 s` 对 20 MiB 太短；dsh-im 取 120 s（研究 §9.4） |
| `MEDIA_BUDGET_MS` | 120 000 | 每个媒体部件给本次 `send` 追加的截止时间（wecom 同值；telegram 取 60 s）；拍板点 3 |

`SEND_DEADLINE_MS`（60 s）仍是纯文字气泡的总预算；带媒体时按 §11.6 追加。入站图片 / 文件不设本地大小上限：图片受 DSH 单图 50 MiB 兜底，
文件流式、受 60 s 超时兜底（与 feishu / wecom / qq 一致）。

### 11.3 入站：消息形状 → 气泡

`normalizeInbound` 第 1–4 步不变（§3.4：形状、`type`、bot / webhook、私聊或 `@bot`）；第 5–6 步改为：

```ts
if (typeof message.content !== 'string') return null            // 不变（Discord 总是发字符串，纯附件时为 ''）
const body = (direct ? message.content : stripBotMention(message.content, botId)).trim()
const media = mediaRefs(message.attachments)                   // 纯函数，只看字段形状；不是数组 → []
const quote = quoteOf(message.referenced_message)              // 载荷自带，判空之前先算
if (body === '' && media.length === 0 && quote === null) return null // 纯贴纸 / 纯 embed / 纯语音视频 / 只 @bot 且无引用 / 空消息
return { messageId, channelId, senderId, direct, body, media, quote }
```

`mediaRefs(attachments)` 逐项、按顺序：

| 附件 | → `MediaRef` |
|---|---|
| 不是对象，或 `url` 不是非空字符串 | 跳过（`url` 是必填字段 [S82]，缺失属畸形载荷；qq 那种「`url: null` 留占位」在这里用不到） |
| `content_type`（小写、去掉 `;` 参数）以 `image/` 开头 | `{ kind:'image', url, mediaType: <处理后的 content_type>, name?: filename }`（`filename` 是非空字符串时才有） |
| 以 `audio/` 或 `video/` 开头 | 跳过——语音 / 视频不进输入（拍板点 1） |
| 其它（含 `content_type` 缺失） | `{ kind:'file', url, name: filename ?? 'file' }` |

Discord 把正文放 `content`、附件放 `attachments[]`，**没有交错信息**，所以气泡固定为「文字在前、附件按 `attachments[]` 顺序在后」。
文字在前的理由与 qq §12.3 / telegram §11.3 相同：`bubble[0]` 是 text 才能让 `/pending add 看看这个` + 图走 `/pending` 的投递路径
（media.md §4.5），`/status` + 图得到 `[错误] 命令不接受附件。`。`content_type` 缺失的图片会按文件处理（dsh-im 另按扩展名兜底，研究 §9.8；
本设计不做，见 §11.9）。

| 消息形状 | `body` | `media` | `input` 的气泡 | 备注 |
|---|---|---|---|---|
| 纯文本 | `content` | `[]` | `[text]` | 与今天相同 |
| 私聊纯图片（`image/png`） | `''` | `[image]` | `[image]`（`data` 是 CDN 字节，`mediaType` 取 `content_type`，`name` 取 `filename`） | 纯图片是有效输入（合同 §5），固定窗口 |
| 文字 + 图片 | 字 | `[image]` | `[text, image]` | 文字在前（见上） |
| 文字 + 文件（`application/pdf`） | 字 | `[file]` | `[text, file]`（`path` 来自 `stage`，`name` = `filename`） | |
| 图 + 文件（无正文） | `''` | `[image, file]` | `[image, file]` | 顺序 = `attachments[]`；各自下载，一个失败只占位该个 |
| 群里 `@bot` + 图 | 剔除后的 `content`（可为空） | `[image]` | `[image]` / `[text, image]` | `mentions` 判定不变（§3.3） |
| 语音消息（`IS_VOICE_MESSAGE`，附件 `audio/*`） | `''` | `[voice]` | `[text('[语音]')]` | 拍板点 1 取 B；官方：语音消息没有 content [S82] |
| 视频（`video/mp4`）+「看看这个」 | 字 | `[video]` | `[text('看看这个\n[视频]')]` | 不下载，留一行占位 |
| 纯视频 / 纯音频 | `''` | `[video]` | `[text('[视频]')]` | 纯语音 / 纯视频也是一次输入（拍板点 1 取 B） |
| 贴纸（`sticker_items`）/ embed（链接预览） | `''` 或字 | 本条附件 | `[text]`（有正文时）/ 忽略 | 贴纸与 embed 不进输入 |
| 图片下载失败 / `stage` reject | 字 | `[image]` | `[text('字\n[图片: 平台不支持下载]')]` | 占位与相邻文字合并（`toBubble`）；原因只进日志 |
| 纯图下载失败 | `''` | `[image]` | `[text('[图片: 平台不支持下载]')]` | 仍调用 `input`、仍固定窗口（用户确实发了东西） |
| 文件下载失败 | `''` | `[file]` | `[text('[文件 <name>: 平台不支持下载]')]` | |
| 正文恰为 `/set-window-here`（可带图） | 命令 | — | 不调 `input`，附件不下载 | §3.6 同步段截获 |
| 引用一张图 +「这是什么」 | 字 | `[]` | `input([text], [image])` | §11.5：quote 气泡就是被引用的图 |
| 引用「字 + 文件」+「对比下」 | 字 | `[]` | `input([text], [text(引用字), file])` | §11.5 |
| 转发（`message_reference.type = 1`） | 字 | 本条附件 | `[text, …]` | `referenced_message` 不附带 → 没有 quote；`message_snapshots` 不展开 |

### 11.4 入站：到达序链与下载 / stage

**到达序 Promise 链。** 今天 `onMessage` 从入口到 `input()` 全程同步（`runtime.ts:124-162`）。下载是异步的，合同 §2 要求「异步处理仍按到达序
调用 `input`」，所以把「下载 → stage → input」放进一条链。`onMessage` 本身**仍同步**（Gateway 在 WebSocket 的 `message` 回调里同步调它，§3.1）：
去重、`allowedUsers`、`/set-window-here` 截获、窗口过滤 / bootstrap 都留在这个同步段里，只有已接受的消息才进链。

```ts
let inboundTail: Promise<void> = Promise.resolve()      // createRuntime 体内建一次
const inboundAbort = new AbortController()               // stop() 时 abort

function onMessage(message: DiscordMessage): void {     // 同步，签名不变
  if (stopped || botId === null) return
  // 去重 → normalizeInbound → allowedUsers → /set-window-here 截获 → 窗口过滤 / bootstrap —— 与 §3.6 第 1–3 步完全相同
  log.info(`accepted ${inbound.direct ? 'DM' : 'guild'} message from user ${inbound.senderId}`)
  inboundTail = inboundTail
    .then(() => processInput(inbound))                   // 全部过滤已通过，这里才下载（合同 §16）
    .catch((error) => log.warn(`inbound message failed (${reasonOf(error)})`))
}

async function processInput(inbound: Inbound): Promise<void> {
  const media = await materialize(inbound.media)
  const quoteMedia = inbound.quote === null ? [] : await materialize(inbound.quote.media)
  if (stopped) return                                   // stop 之后不再 input
  const quote = inbound.quote === null ? [] : toBubble(inbound.quote.text, quoteMedia)
  try {
    void input(toBubble(inbound.body, media), quote)
  } catch (error) {
    log.warn(`core input threw (${reasonOf(error)})`)    // 与今天相同
  }
}
```

链保证一条处理完（含下载、`stage`、`input`）才处理下一条；代价是 media.md §2.1 已接受的：一个大文件的下载会推迟同一 backend 之后的输入
（含 `/status`）。`/set-window-here` 的截获与回执在同步段，不经链：正在下载的那条消息在到达时就已被接受（窗口判定用的是当时的 `pin`），照常进 `input`。
「accepted …」日志移到同步段末尾，语义仍是「通过了全部过滤」。

**段 → 气泡**（与 wecom §11.4 / telegram §11.4 同形）：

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
      log.warn(`inbound ${ref.kind} download failed (${reasonOf(error)})`)   // 原因只进日志
      parts.push({ type: 'text', text: ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? '未命名'}: 平台不支持下载]` })
    }
  }
  return parts
}

/** CDN 下载 → 部件。不带任何请求头：签名 URL 本身就是凭据（研究 §9.2）。 */
async function load(ref: MediaRef): Promise<BubblePart> {
  if (ref.url === null) throw new Error(`${ref.kind} attachment has no download URL`)
  if (new URL(ref.url).protocol !== 'https:') throw new Error(`${ref.kind} download URL is not https`)
  const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])   // 每个附件各自计时，覆盖整个正文
  const response = await fetch(ref.url, { method: 'GET', signal, redirect: 'follow' })
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`download failed with HTTP ${response.status}`) }
  if (response.body === null) throw new Error('download returned no body')
  if (ref.kind === 'image') {
    // 图片整读：字节进内存可接受（media.md §4.1）；不设本地上限，受 DSH 单图 50 MiB 约束
    const data = new Uint8Array(await response.arrayBuffer())
    return { type: 'image', data, ...(ref.mediaType === undefined ? {} : { mediaType: ref.mediaType }), ...(ref.name === undefined ? {} : { name: ref.name }) }
  }
  const path = await stage(ref.name ?? 'file', response.body)          // Web ReadableStream 即 AsyncIterable<Uint8Array>，原样交核心落盘，不聚合
  return { type: 'file', path, name: ref.name ?? 'file' }
}
```

- **超时覆盖整个正文**：`AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)` 与 `inboundAbort.signal` 合成后交给 `fetch`；超时或 `stop()` 让 `arrayBuffer()`
  抛错、或让 `response.body` 流报错 → `stage` 以流错误 reject（合同 §16：核心不留半写文件）→ `load` 抛 → 占位。每次 `load` 各自建计时器，
  上限是「每个附件 60 s」，不是整条消息。
- `stage` reject（磁盘满、核心已关闭）与平台下载失败同一条路径：`load` 抛 → 占位。
- **`stop()`**：`stopped = true` → `inboundAbort.abort()` → 在途下载随之中止；`processInput` 在 `input` 前再查一次 `stopped`。`stop` 不等链；
  已 `stage` 的文件由核心在 shutdown 时随进程目录删除。`stop` 的其余行为（§4.5）不变。
- `redirect: 'follow'`（与 feishu / wecom / qq 一致；dsh-im 是 `manual` + 拒绝 3xx，研究 §9.2），只认初始 `https:`。不做 host 白名单
  （官方没有把附件 host 写成承诺）、不做 Range 分片、不重试、不按 `size` 预判。真机验证项：下载 URL 是否会 3xx。
- 下载用的是 runtime 的 `fetch` 注入，不是 `api.ts`：`api.ts` 的每个请求都带 `Authorization: Bot …`，而 CDN 不需要也不该带 token。

### 11.5 入站：引用带图

- `quoteOf(referenced)`：不是对象 → `null`；否则 `{ text: quotedText(referenced), media: mediaRefs(referenced.attachments) }`（`quotedText` 与 §3.5
  相同：换行归一、去尾空行、1000 截断、不加 `> `）；`text === '' && media.length === 0` → `null`（合同 §6：引用内容缺失时省略）。
  `referenced_message` 为 `null`（已删除 / 不可见）或缺失（Discord 没去取）都是 `null`，不记日志。
- quote 气泡 = `toBubble(quote.text, quoteMedia)`：引用纯文字 → `[text]`（与今天一致）；引用一张图 → `[image]`；引用「字 + 图」→ `[text, image]`；
  引用文件 → `[file]`；引用里的媒体下载失败 → quote 气泡里留占位（模型看到 `> [图片: 平台不支持下载]`）。附件映射与正文同一套 `mediaRefs`：
  语音 / 视频 / 贴纸在引用里同样不进输入。
- 快照里的 `attachments[]` 与正文同形、URL 同样是签名 CDN URL，收到载荷时有效（研究 §9.2）；链在回调被接受时就开始处理，没有 dsh-im 的
  排队延迟（研究 §9.3），不额外预取。
- **不调 `GET /channels/{id}/messages/{id}` 补取**（拍板点 2，推荐 A）：它需要 `READ_MESSAGE_HISTORY`（本 backend 的最小权限没有它，README §3
  只要求 View Channel + Send Messages），多一次请求与失败点；官方说快照对 REPLY 会返回，缺失是「Discord 没去取、状态未知」的少数情形；
  合同 §6 允许引用内容缺失时省略。真机验证项：回复消息的 `referenced_message` 是否总带、`attachments` 是否完整。
- 下载顺序：正文附件 → 引用附件，串行，各自 60 s。引用里的媒体是**被引用消息**的内容，不与本条的附件合并。
- **转发**（`message_reference.type === 1`，`message_snapshots[]`）：不是回复，`referenced_message` 不附带（研究 §9.3）；本条的 `content` / `attachments`
  照常处理，快照不展开。
- **出站引用不做**（§3.5 的理由不变：需要 `READ_MESSAGE_HISTORY`，带 `message_reference` 的请求缺权限时整个被拒 [S56]）。

### 11.6 出站：`send(bubble)` 逐部件

签名改为 `send(bubble: Bubble): Promise<boolean>`（仍不是 `async`，与前半段的同步检查一致）；`!Array.isArray(bubble)` → `false`，
`bubble.length === 0` → `true`（对应今天的空字符串）。输出点快照与 §4.1 相同（`channelId = pin`，开始时读取一次）。
截止时间在 §4.4 的 60 s 之上按媒体数追加，`launch` 多一个预算参数：

```ts
send(bubble: Bubble): Promise<boolean> {
  if (!started || stopped || pin === null || !Array.isArray(bubble)) return Promise.resolve(false)
  if (bubble.length === 0) return Promise.resolve(true)
  const mediaCount = bubble.filter((part) => part.type !== 'text').length
  return launch(bubble, pin, SEND_DEADLINE_MS + MEDIA_BUDGET_MS * mediaCount)    // 输出点在这里读取；拍板点 3
}

function launch(bubble: Bubble, channelId: string, budgetMs: number): Promise<boolean>   // 其余与 §4.4 相同，只是 60 s 换成 budgetMs
function sendReceipt(channelId: string): void {
  void launch(textBubble(WINDOW_RECEIPT_TEXT), channelId, SEND_DEADLINE_MS).then(…)     // 回执仍是纯文字
}

/** 逐部件：文字分段；媒体上传后各成一条；失败原位占位。 */
async function deliver(bubble: Bubble, channelId: string, deadline: number, signal: AbortSignal): Promise<boolean> {
  for (const part of bubble) {
    if (stopped || signal.aborted || clock.now() >= deadline) return false
    if (part.type === 'text') { if (!(await deliverText(part.text, channelId, deadline, signal))) return false; continue }
    const outcome = await sendMedia(part, channelId, deadline, signal)              // 'sent' | 'placeholder' | 'gave-up'
    if (outcome === 'gave-up') return false
    if (outcome === 'placeholder' && !(await sendChunk(mediaPlaceholder(part), channelId, deadline, signal))) return false
  }
  return true
}

/** §4.2 的 deliver 改名：segmentText + 逐段 sendChunk，逻辑不变；回执也用它。 */
async function deliverText(text: string, channelId: string, deadline: number, signal: AbortSignal): Promise<boolean>
/** 一段文字：attempt 的布尔包装。 */
function sendChunk(chunk: string, channelId: string, deadline: number, signal: AbortSignal): Promise<boolean> {
  return attempt((timeoutMs) => api.createMessage({ channelId, content: chunk, signal, timeoutMs }), deadline, signal).then((o) => o === 'sent')
}

type Outcome = 'sent' | 'failed' | 'gave-up'   // failed = 平台拒绝 / 网络错误；gave-up = 停止 / 中止 / 截止 / 429 等不到

/** §4.3 sendChunk 的循环体：发前查 stopped / aborted / 剩余时间，只有 429 等待后重调 request（媒体由此重建 body）。 */
async function attempt(request: (timeoutMs: number) => Promise<void>, deadline: number, signal: AbortSignal,
                       timeoutCap = HTTP_TIMEOUT_MS): Promise<Outcome> {
  for (;;) {
    if (stopped || signal.aborted) return 'gave-up'
    const left = deadline - clock.now()
    if (left <= 0) { log.warn('send deadline exceeded'); return 'gave-up' }
    try { await request(Math.min(timeoutCap, left)); return 'sent' }
    catch (error) {
      if (stopped || signal.aborted) return 'gave-up'
      if (statusOf(error) !== 429) { logSendFailure(error); return 'failed' }
      const waitMs = Math.max(MIN_RATE_LIMIT_WAIT_MS, retryAfterMsOf(error) ?? DEFAULT_RATE_LIMIT_WAIT_MS)
      if (clock.now() + waitMs >= deadline) { log.warn('rate limited; the wait would exceed the send deadline'); return 'gave-up' }
      log.warn(`rate limited; retrying in ${waitMs}ms`)
      await clock.sleep(waitMs, signal)
    }
  }
}
```

- **不合并**（lead 第 3 条）：每个媒体部件各成一条物理消息，前后的 text 部件各自按 §4.2 分段发送；`[text, image, text, file]` → `text`、`image`、
  `text`、`file` 四条，顺序不变（合同 §1）。气泡以媒体结尾时 footer 是最后一个 text 部件，照常单独发（media.md §5.3）。
  Discord 其实在 `payload_json.content` 里可以带 caption（≤ 2000），本设计不用——与 feishu / qq 一致，少一条规则。
- **媒体失败 ≠ 逻辑消息失败**（合同 §1）：`sendMedia` 返回 `'placeholder'` 时占位文本走普通文字路径，占位自身发不出去才返回 `false`；
  `'gave-up'`（停止、截止、429 等不到）直接 `false`，与文字段一致。占位文案来自 shared `mediaPlaceholder(part)`。
- **429**：媒体消息与文字走同一个 `attempt`——按 `retry_after` 等待后重发；`request` 每次重新调用 `createMessageWithFile`，body 现拼、
  `open()` 重新打开文件（ReadableStream body 只能消费一次）。Discord 对带附件的消息是否有独立的限速 bucket 官方未说明（研究 §9.6），
  本 backend 不预设，只响应 429（§4.3 的取舍不变）。

**`sendMedia`**：

```ts
type MediaPart = Extract<BubblePart, { path: string }>                  // 出站的 image / file 部件只有 path 变体

async function sendMedia(part: MediaPart, channelId: string, deadline: number, signal: AbortSignal): Promise<Outcome> {
  try {
    const file = await uploadFile(part)                                 // stat：读不到 / 超平台上限 → 抛 → 占位，不发请求
    const outcome = await attempt(
      (timeoutMs) => api.createMessageWithFile({ channelId, file, signal, timeoutMs }),
      deadline, signal, MEDIA_TIMEOUT_MS)
    return outcome === 'failed' ? 'placeholder' : outcome               // sent 原样；gave-up 由 deliver 返回 false
  } catch (error) {
    if (stopped || signal.aborted || clock.now() >= deadline) return 'gave-up'   // 只有 stop / 截止 → 整体 false
    log.warn(`send ${part.type} ${part.path} failed (${reasonOf(error)}); sending a placeholder instead`)
    return 'placeholder'
  }
}

const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' }
async function uploadFile(part: MediaPart): Promise<UploadFile> {
  const { size } = await stat(part.path)                                // node:fs/promises；ENOENT 等直接抛
  if (size > UPLOAD_MAX_BYTES) throw new Error(`file is ${size} bytes, Discord accepts at most ${UPLOAD_MAX_BYTES}`)
  const name = part.name ?? basename(part.path)
  return { name, size, contentType: IMAGE_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream', open: () => createReadStream(part.path) }
}
```

- **流式上传**（[backends/README](../../../README.md) §5.2）：`multipartBody` 的 body 在首个 `pull` 才 `open()`，逐 chunk 吐出；`stat` 一次得到 `size`，请求带显式 `Content-Length`
  （研究 §9.7：不依赖 Discord 是否接受 chunked）。文件在上传中被改写时 undici 抛 `Request body length does not match content-length header`
  → 一次上传失败 → 占位。
- **大小预检**：`stat.size > UPLOAD_MAX_BYTES`（20 MiB）→ 占位，不发请求、不读文件。0 字节同样占位（lead 拍板）。
  加成服务器里平台可能接受更大的文件，本 backend 恒按 20 MiB，超限的用户看到 `[文件 <name> 未发送]`（README 写明）。
- **文件名与类型**：`part.name ?? basename(path)`；`files[0]` 的 `filename` 与 `payload_json.attachments[0].filename` 用同一个值。部件的
  `Content-Type` 按扩展名映射四种图片类型，其它（含 `.svg`）用 `application/octet-stream`——这个头对结果的影响官方未说明（研究 §9.4），
  坏图 / 超限由平台以 400 / 413 拒绝 → 占位。不按扩展名改判类型：`image.path` 一律作图片发（Discord 不区分「图片消息」与「文件消息」，
  都是 `files[0]`），`file.path` 一律作文件（不把图片扩展名的文件升级，media.md §5.2）。文件名不消毒、不截断：Discord 会修剪某些字符
  （如开头的下划线，研究 §9.4 的 issue #4847），不处理。
- **权限**：guild 频道需要 `ATTACH_FILES`（缺时 403 → `attempt` 记 warn → 占位）；README 的安装链接权限要加上它。

**`api.ts` 的改动**（JSON 与 multipart 共用请求管线，与 telegram §11.6 同形）：

```ts
// 第一个参数仍是相对 REST_BASE_URL 的路径；init 由调用方给（JSON 或 multipart）
async function sendRequest(path: string, label: string, init: { headers: Record<string, string>; body: BodyInit; duplex?: 'half' },
                           params: RequestParams): Promise<Response>     // 现 request 的 :75-94：超时 / 中止 / redirect: 'error' / 错误归一不变
async function readResult(label: string, response: Response): Promise<unknown>   // 现 request 的 :96-110：读 JSON、非 2xx 抛 DiscordApiError（429 带 retryAfterMs）
const request = (path, label, init, params) => sendRequest(path, label, init, params).then((r) => readResult(label, r))

createMessage: ({ channelId, content, ...params }) =>
  request(`channels/${encodeURIComponent(channelId)}/messages`, 'createMessage',
          { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content, allowed_mentions: { parse: [] } }) }, params)

async createMessageWithFile({ channelId, file, ...params }) {
  const payload = { allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: file.name }] }
  const { body, contentType, length } = multipartBody([['payload_json', JSON.stringify(payload)]], { field: 'files[0]', ...file })
  await request(`channels/${encodeURIComponent(channelId)}/messages`, 'createMessageWithFile',
    { headers: { 'content-type': contentType, 'content-length': String(length) }, body, duplex: 'half' }, params)
}
```

`multipartBody` 每次调用现拼（boundary 随机、`open()` 首个 `pull` 才打开），所以 429 重试天然重建 body。`User-Agent`、`Authorization` 仍在
`sendRequest` 里统一加；`readResult` 的错误信息只含 label 与状态码，不含请求体。

**multipart 请求形状**（研究 §9.4；字段顺序无关）：

| 部件 | 内容 | 出现条件 |
|---|---|---|
| `payload_json` | `JSON.stringify({ allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename }] })`——**没有 `content`** | 总是 |
| `files[0]` | `Content-Disposition: form-data; name="files[0]"; filename="<转义后>"`、`Content-Type: <按扩展名>`，字节来自 `open()` | 总是 |

请求头：`Content-Type: multipart/form-data; boundary=…`、`Content-Length: <精确字节数>`、`duplex: 'half'`、`redirect: 'error'`（与 JSON 相同）。
`allowed_mentions.parse` 为空的原因同 §4.2（`content` 为空时它其实无事可做，带着是为了与文字消息同一形状）。

### 11.7 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | 附件 `content_type` 为 `audio/*` / `video/*`（含语音消息） | 不下载，原位留一行 `[语音]` / `[视频]`（拍板点 1 取 B） | 模型看到占位文字 |
| 入站 | 贴纸 / embed | 同上 | 同上 |
| 入站 | 附件 `url` 缺失 / 非 `https:` | 不下载，占位 | `[图片: 平台不支持下载]` / `[文件 <name>: 平台不支持下载]` |
| 入站 | 下载非 2xx、网络错误、超过 60 s（响应头或正文）、空 body | 占位 + warn（含 HTTP 状态 / 原因） | 同上 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | 图片不是 PNG / JPEG / GIF / WEBP（核心嗅探不出） | 作 image 交给核心；核心按声明值试 `saveImage`，DSH 拒 | `[图片 #k: 未入库]` + `[附件] N 个附件未入库…` |
| 入站 | `referenced_message` 缺失 / `null` / 无文字无附件 | quote 为 `[]`，不记日志 | 与没有引用相同 |
| 入站 | 引用的附件下载失败 | quote 气泡里留占位 | 模型看到 `> [图片: 平台不支持下载]` |
| 入站 | 转发消息（`message_reference.type = 1`） | 没有 quote；本条正文 / 附件照常 | 与普通消息相同 |
| 入站 | `stop` 时在途下载 | abort，不再 `input`，不记 warn；已 `stage` 的文件由核心 shutdown 时随进程目录删除 | 无 |
| 出站 | `stat` 读不到、> 20 MiB | 占位，不发请求、不读文件 | `[图片 未发送]` / `[文件 <name> 未发送]`；warn |
| 出站 | 平台拒绝（413 / `40005` / `50045` 超限、400 坏文件、403 缺 `ATTACH_FILES`）、5xx | `attempt` 记 warn（含状态码 / Discord 错误码）→ `'failed'` → 占位继续，`send` 返回 `true` | 同上 |
| 出站 | 上传超时（120 s）、网络错误、上传中文件被改写（长度不符 → `fetch failed`） | 同上 | 同上 |
| 出站 | 媒体 429 | 等 `retry_after` 后重发（重建 body、重新 `open()`）；等待超出截止 → `'gave-up'` | 通常无感；失败时 `[发送失败] 消息未送达。` |
| 出站 | 占位文字自身发送失败、任何文字段失败 | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | 截止 / `stop` 时在途上传 | `send` 立即 `false`，**不再发占位**；fd 随 undici 排空 body 后释放（telegram §11.6 的实测） | 无 |

### 11.8 测试清单

**`tests/helpers.ts` 的扩展**（fake 不碰网络；出站用例只读本文件，`stat` 预检用例写 `os.tmpdir()` 临时文件）：

- `createFakeApi` 新增 `createMessageWithFile`：记录 `{ channelId, file: UploadFile, signal, timeoutMs }` 进 `state.mediaCalls`，按
  `media?: (call, index) => Promise<void>` 脚本化（默认 `ok`；可 `rateLimited(ms)` / `fail(status)` / `hangUntilAborted`）。脚本可以
  `for await (… of call.file.open())` 统计字节数、chunk 数与 `open()` 被调次数。
- `makeFixture` / `startRuntime` 多 `stage?: StageFn`、`fetch?: FetchLike`、`downloadTimeoutMs?`、`mediaTimeoutMs?`、`mediaBudgetMs?` 注入：默认 fake
  `stage` 收集 `{ name, chunks: Uint8Array[] }` 进 `stageCalls`，返回 `/fake/inbound/<n>-<name>`；默认 fake `fetch` 按
  `downloads: Record<url, Uint8Array | Response | Error>` 返回 `Response`（把字节切成两个 chunk，证明流式透传），记录每次请求的 `url` /
  `init` 进 `fetchCalls`。`Fixture` 新增 `bubbles: Bubble[]` / `quoteBubbles: Array<Bubble | undefined>`（原始气泡；现有 `inputs` / `quotes`
  的文本形式由它们经 `bubbleToText` 派生）、`stageCalls`、`fetchCalls`、`nextInput()`（`input` 被调用时 resolve）。
- 下载链多了几层 `await`：`gateway.message(...)` 之后 `input` 不再同步发生——现有用例加 `await settle()` 或 `until(() => bubbles.length === N)`；
  `runtime.send('x')` → `runtime.send(textBubble('x'))`，`send('')` → `send([])`。帧构造器新增 `attachment({ url, contentType?, filename? })`、
  `voiceMessage()`、`stickerMessage()`；`dmMessage` / `guildMessage` 已能透传任意字段。

| 文件 | 用例 |
|---|---|
| `inbound.test.ts` | §11.3 表逐行：`image/png` + filename → `[{ kind:'image', url, mediaType:'image/png', name }]`；`content_type: 'image/jpeg; charset=…'` → `mediaType: 'image/jpeg'`；无 `content_type` 的 `.png` → `file`（不按扩展名兜底）；`application/pdf` → `[{ kind:'file', url, name }]`，无 filename → `name: 'file'`；`video/mp4` / `audio/ogg` → `[]`；`url` 缺失 / 非字符串 / 非对象 → 跳过；顺序 = `attachments[]`；`body === ''` 且有附件 → 不是 `null`；`body === ''` 且 `attachments` 只有视频 / `sticker_items` 非空 / `embeds` 非空 → `null`；`/set-window-here` + 图 → `body` 恰为命令（命令截获在 runtime 测）；`quoteOf`：对象带 `content` + `attachments` → `{ text, media }`（映射同正文），只有图 → `text: ''` + `[image]`，只有文字 → `media: []`，都没有 / `null` / 缺失 → `null`，1000 截断保留；引用里的视频 → `media: []` |
| `runtime-inbound.test.ts` | 私聊图片 → `bubbles[0]` 为 `[{ type:'image', data, mediaType:'image/png', name }]`，`data` 等于 fake 两个 chunk 拼接，`fetchCalls[0].url` 等于附件 url、`init.headers` 为 undefined（不带鉴权头）、`init.redirect === 'follow'`；私聊文件 → `stageCalls[0].name` 等于 filename、chunks ≥ 2、拼接后等于原字节、`bubbles[0]` 为 `[{ type:'file', path:'/fake/inbound/1-x.pdf', name:'x.pdf' }]`，`input` 在 `stage` resolve 之后才调用；字 + 图 → `[text, image]`；字 + 图 + 文件 → `[text, image, file]`；纯图 → `[image]` 且**固定窗口**；语音 / 视频 / 贴纸 / embed → 不调用 input、`fetchCalls` 为空；视频 + 字 → `[text]`；`url` 非 https → 占位且不请求；图下载 HTTP 404 / fetch 抛错 / `stage` reject → `[text('看这个\n[图片: 平台不支持下载]')]` 且 warn 含原因；纯图下载失败 → `[text('[图片: 平台不支持下载]')]`（仍调用 input、仍固定窗口）；文件下载失败 → `[text('[文件 x.pdf: 平台不支持下载]')]`；两张图第二张失败 → `[image, text('[图片: 平台不支持下载]')]`；下载挂起超过 `downloadTimeoutMs`（设短）→ 占位、`fetchCalls[0].signal.aborted`、warn 含原因；引用图片 → `quoteBubbles[0]` 为 `[image]`，`fetchCalls` 含 quote 的 url 且在正文附件之后；引用「字 + 文件」→ `[text, file]`；引用图下载失败 → `[text('[图片: 平台不支持下载]')]`；`referenced_message: null` / 缺失 / 只有文字 → 无 quote / `[text]`；转发（`message_reference.type: 1` + `message_snapshots`）→ 无 quote、正文照常；到达序：第一条带文件且 fake fetch deferred、第二条纯文本 → `bubbles` 顺序仍是到达序；非白名单 / bot 自己 / 其它窗口 / `/set-window-here` + 图 → `fetchCalls` 与 `stageCalls` 为空；下载期间另一聊天 `/set-window-here` 照常截获；`stop` 时在途下载 → `fetchCalls[0].signal.aborted`、不再 `input`、不记 warn；现有文字用例全部保留 |
| `runtime-send.test.ts` | `[text, image, text, file]` → 四次调用：`createMessage(text)`、`createMessageWithFile(image)`、`createMessage(text)`、`createMessageWithFile(file)`，顺序不变；`mediaCalls[i].file.size` 等于测试文件自身的 `stat`（用 `helpers.ts` 的路径，不写磁盘），脚本 `open()` 读到的字节数等于 `size`、chunk ≥ 1；`file.name` = `part.name`，缺省 basename；`contentType` 按扩展名（`.png` → `image/png`，`.bin` → `application/octet-stream`）；`createMessageWithFile` 抛 413 / 400 / 403 / 网络错误 → 下一条 `createMessage` 的 `content` 为 `[图片 未发送]` / `[文件 <name> 未发送]` 且 `send` 返回 `true`；`stat` ENOENT → 占位且 `mediaCalls` 为空；稀疏文件 20 MiB + 1 字节 → 占位、不读文件（`open()` 未被调用）；20 MiB 整 → 上传；媒体 429 → 虚拟时钟推进后重发且 `open()` 被再次调用、`retry_after` 超出截止 → `false`；`createMessageWithFile` 永不返回 → `mediaTimeoutMs`（设短）到点后占位继续、`send` 为 `true`；`timeoutMs` 传给 `createMessageWithFile` 的是 `min(MEDIA_TIMEOUT_MS, 剩余)`；占位文字自身发送失败 → `false`；截止时间随媒体数增加（虚拟时钟推进 60 s 后带一个媒体的在途 `send` 仍未放弃）；`stop` 中止在途上传 → `send` 立即 `false`、不记 warn、不发占位；气泡以媒体结尾时 footer 文本单独一条；`send([])` → `true`，`send('x')` / `send(7)` → `false`；回执仍是 `createMessage`；现有文字用例全部保留 |
| `api.test.ts` | `createMessageWithFile`：`init.method === 'POST'`、URL 为 `channels/<id>/messages`、`init.duplex === 'half'`、`init.headers['content-type']` 以 `multipart/form-data; boundary=` 开头、`init.headers['content-length']` 等于 body 实际字节数、`init.redirect === 'error'`、鉴权头与 User-Agent 同 JSON 请求；`new Response(init.body, { headers: init.headers }).formData()` 解析出 `payload_json`（`JSON.parse` 后为 `{ allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename }] }`，**没有 `content`**）和 `files[0]`（`name` / `size` / `type` 与传入的 `UploadFile` 一致）；中文文件名原样、`"` 转义为 `%22`；`open()` 只被调用一次；413 / 429 在这条路径同样归一化为 `status` / `code` / `retryAfterMs`；错误信息不含 token；现有 JSON 用例全部保留 |
| `index.test.ts` | 缺 `stage` 抛错（已有）；`imi_backend_send` 对非数组返回 `false`；源码检查：`stage` 传给 runtime、`runtime.send(bubble)` 原样转发、无 `bubbleToText` 的 import |

真机验证（不入 `node --test`）：私聊发图片 / GIF / PNG 无 `content_type`？/ PDF / 20 MB 文件 / 30 MB 文件（确认平台的拒绝形态）；发语音、视频、贴纸、
链接（确认忽略）；回复一张图问「这是什么」；回复一个文件；群里 `@bot` + 图；`/pending add 看看这个` + 图；转发一条消息给 bot（确认没有 quote）；
回复消息的 `referenced_message` 是否总带、`attachments` 是否完整；下载 URL 是否会 3xx；模型输出 `![](/tmp/x.png)` 与 `present` 一个 15 MB 文件；
`![](/tmp/x.svg)`（确认平台的拒绝形态）；缺 `ATTACH_FILES` 的频道（确认 403 → 占位）；慢链路上传 20 MB 不被 120 s 截断。

### 11.9 不做什么

- 语音 / 视频 / 音频附件、贴纸、embed 的下载与发送（语音 / 视频只留一行占位，贴纸 / embed 连占位也不留）。
- 一条消息多附件（`files[1..]`）、caption（`content` + `files[0]` 合并）、embed 内嵌图（`attachment://`）、`description` / `title` / `is_spoiler`。
- `GET /channels/{id}/messages/{id}` 补取引用（拍板点 2）、`message_snapshots` 展开、出站引用。
- `nonce` / `enforce_nonce`、重试（429 之外）、断点续传、进度、清理、本地缓存。
- 入站 host 白名单、按 `size` 预判、Range 分片、图片格式 / 尺寸校验、文件名消毒 / 截断、`content_type` 缺失时按扩展名判图。
- 探测加成服务器的更高上限（恒按 20 MiB）；chunked 上传（显式 `Content-Length` 已足够，不依赖平台是否接受）。

### 11.10 待 lead 拍板

1. **语音 / 视频附件。** lead 第 1 条有两句话：「`content_type` 以 `image/` 开头 → image；其它 → file」与「语音 / 视频不进输入」。
   `audio/*` / `video/*` 附件按后者处理，具体两种做法：
   - **B（lead 拍板）**：留一行 `[语音]` / `[视频]`，纯语音 / 纯视频也算一次输入（与 qq / wechat / wecom 同向）。
   - A（原稿）：跳过，不留占位——纯视频 / 语音整条忽略，带正文的只取正文。未采纳。
   - **B（qq §12.10 拍板 1 的做法）**：气泡里留一行 `[语音]` / `[视频]`，纯语音 / 视频也算一次输入。多 ≈ 6 行（`MediaRef.kind` 多两种 +
     一个 `noticeOf`），换来模型知道用户发了视频。
2. **`referenced_message` 缺失时是否 `GET` 补取。**
   - **A（推荐，本文按此写）**：不补取，缺失即无 quote。理由见 §11.5：需要 `READ_MESSAGE_HISTORY`（README 的安装链接权限整数要从 3072 改成
     98304）、多一次请求与失败点；官方说快照对 REPLY 会返回，缺失是少数情形；合同 §6 允许省略。
   - **B**：补取一次（dsh-im 的做法，研究 §9.3）：`api` 多 `getMessage`，超时 `HTTP_SHORT_TIMEOUT_MS`，失败即无 quote；补到的消息附件同样下载。
3. **时间预算与上限常量**（§11.2 末表）：`DOWNLOAD_TIMEOUT_MS = 60 s`、`MEDIA_TIMEOUT_MS = 120 s`、`MEDIA_BUDGET_MS = 120 s`（每媒体部件）、
   `UPLOAD_MAX_BYTES = 20 MiB`。慢链路上 20 MiB 在 120 s 内传不完 → 占位（README 写明）；要放宽只改常量。
4. **README 的落地时机。** README 已按本节写成最终行为（含 `ATTACH_FILES` 权限与 35840 的权限整数）。若实现晚于本次文档合入，需要决定是否
   先保留「图片 / 文件暂不处理」的旧说明、等实现时再切换。

### 11.11 实现偏离

实现与上文伪码的出入（均已与 lead 对齐）：

| # | 偏离点 | 代码位置 | 原因 |
|---|---|---|---|
| 1 | 拍板点 1 取 **B**：`audio/*` → `{kind:'voice'}`、`video/*` → `{kind:'video'}`，`materialize` 产出一行 `[语音]` / `[视频]`；纯语音 / 纯视频也算一次输入并固定窗口；quote 同套映射 | `inbound.ts` `mediaRefs`；`runtime.ts` `materialize` | lead 拍板（§11.1 / §11.3 / §11.7 / §11.10 已同步） |
| 2 | 拍板点 2 取 **A**：不补取 `GET /channels/{id}/messages/{id}`，缺失 / `null` 时 quote 为 `[]` | `inbound.ts` `quoteOf` | 与 §11.5 一致 |
| 3 | `uploadFile` 检查 **0 字节** → 占位不发请求 | `runtime.ts` `uploadFile` | lead 拍板 |
| 4 | `MediaRef.url: string`、file 的 `name: string`（`mediaRefs` 已保证），`load` 不再判 null | `inbound.ts`、`runtime.ts` `load` | lead 拍板：被调用方不检查 |
| 5 | `sendMedia` catch 去掉 `clock.now() >= deadline` | `runtime.ts` `sendMedia` | 冗余：截止由 `launch` 定时器 abort，`signal.aborted` 已覆盖 |
| 6 | `api.ts` 的 `init` 形状 `{ method, headers?, body?, duplex? }`；`sendRequest` / `readResult` 拆分，`request` 是唯一调用方 | `api.ts` | lead 拍板（与 telegram 同形） |
| 7 | 新增 `DownloadRef` 类型别名与 `PLACEHOLDER_IMAGE` 常量 | `runtime.ts` | 可读性 |
| 8 | 测试缝只留 `downloadTimeoutMs`；不加 `mediaTimeoutMs?` / `mediaBudgetMs?` | `runtime.ts` `RuntimeOptions` | lead 拍板：上传超时由 api 层 `AbortSignal.timeout` 实现，截止在假时钟上推进 |
| 9 | helpers 加 `waitFor(condition)`；两个时序敏感用例（挂起上传的截止 / stop）用 `waitFor` 等上传真正发起再推时钟，不用固定轮数 `settle()` | `helpers.ts`；`runtime-send.test.ts` | `stat` / `readFile` 是真实 I/O，并行负载下固定轮数偶发 |
| 10 | 「上传永不返回 → 占位继续 `true`」改为 → 截止 → `false` 不发占位；「上传超时 → 占位」用 reject `timed out` 错误覆盖 | `runtime-send.test.ts` | 无 `mediaTimeoutMs` 缝（见 8） |
| 11 | §11.8 按 A 写的用例改为 B：视频 + 字 → `看看这个\n[视频]`；语音 / 视频 → 调 `input`（贴纸 / embed 仍不调）；引用里的视频 → `{kind:'video'}` | `runtime-inbound.test.ts`、`inbound.test.ts` | 偏离 1 |
| 12 | `index.ts` 把 `context?.stage` 取成局部变量再校验、传入 `createRuntime` | `index.ts` | 与 `logger` / `input` 同写法 |

测试：**137**（基线 95，+42：api 8→11、inbound 10→15、index 8→10、runtime-inbound 13→35、runtime-send 21→31）；`tsc` 零错误。真实 undici 本地验证：显式 `Content-Length` 原样发出、无 chunked、字节数精确相等（3 MiB 文件 + 370 字节开销）。
