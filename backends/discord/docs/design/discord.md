# Discord backend 设计（`discord`）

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
5. `content` 不是字符串 → `null`。群聊里剔除 `@bot`，私聊原样保留；`trim()` 后为空 → `null`
   （纯图片、文件、贴纸，或只发了一个 `@bot`）。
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
| `SEND_DEADLINE_MS` | 60 000 | 一次 `send` 或一条回执的总预算 |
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
| 入站过滤 | DM 进 `input`；群里 `mentions` 含 bot 进 `input`；正文里有 `<@bot>` 字样但 `mentions` 不含的不进；回复 bot 但不 @ 的不进；bot 自己（`author.bot`）、ephemeral 消息、webhook、系统消息（其它 `type`）不进；非白名单用户不进且记 warn；纯图片（`content` 为空）不进；只发 `<@bot>` 时不进；READY 之前到达的消息不进 |
| 引用拼装 | 回复文本消息得到 `> 引用\n正文`；引用里的 `<@bot>` 保留、正文的 `<@bot>` 被剔除；`referenced_message` 为 `null`、缺失、无文字时没有引用块；超过上限的引用被截断且不切代理对；多行引用每行以 `> ` 开头 |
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
