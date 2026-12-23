# Telegram backend 设计（`telegram`）

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 经 `backends/shared/src/bubble.ts` 的 `bubbleToText` 降级发送（媒体暂以占位文本代替，不记日志）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法。**真实媒体收发的设计在 [§11](#11-媒体与引用设计2026-12-20-追加)（2026-12-20 追加）**；§11 落地后，§1 / §3 / §4 / §8 / §9 中与媒体相关的描述以 §11 为准。

> 状态：已定稿并按本文件实现（`src/*.ts`、`tests/*.test.ts`、`README.md`）。
> 依据：合同 `docs/design/backend-contract.md`、公共约定 `backends/README.md`、平台事实
> `docs/research/telegram.md`（下文用 [S*n*] 指它的出处编号）、共享分段
> `backends/shared/src/segment.ts`。写本文时（2026-12-17）另外核对了官方机器可读页面的
> Message、getUpdates、sendMessage、MessageEntity、ResponseParameters 条目，与调研一致。
> 调研里标“未确认”的事项，本文在 §8.2 逐条给出取舍；没有把握的事实不写成定论。

## 0. 三个关键决定

1. **走 Bot API 长轮询**（§1.3）：一个 BotFather token 就能工作，HTTP 请求用 Node 自带的
   `fetch`，没有 SDK、没有会话持久化、不新增依赖。
2. **渠道状态只放内存**（§3.1、§4.1）：不持久化长轮询游标，启动时跳过积压更新；重启后窗口
   回到未固定状态，与合同“输出点不持久化”一致。
3. **不渲染 Markdown**（§7.3）：出站一律是不带 `parse_mode` 的纯文本；核心的 `markdown`
   配置对本 backend 没有作用，README 会建议保持 `markdown: false`。

## 1. 目标与范围

### 1.1 支持

- **私聊**：用户发给 bot 的每条文本消息；媒体消息只取 caption 文字。
- **群聊**（`group` / `supergroup`）：只响应“点到 bot”的消息，判定见 §3.3。
- **引用**：用户回复某条消息时，被引用的文本拼成 `> ` 引用块放在正文前（§3.6）。
- **话题**：forum 超级群的话题，以及 bot 私聊里开启的话题，都是窗口身份的一部分（§3.7）。
- **窗口固定**：首条有效输入自动固定；`/set-window-here` 在任何聊天重新固定并发回执。
- **出站**：纯文本，按平台上限无损分段、顺序发送；可选引用最后一条输入
  （`outboundQuote: last-input`）。

### 1.2 不支持

- 图片、文件、语音的收发（入站只取文字），贴纸，inline keyboard 与 callback query，
  消息编辑与撤回，流式草稿，频道（`channel`）里的消息。
- Markdown 渲染（§7.3）。
- 自建 Bot API 服务器与代理配置（§5.3）；一个进程仍然只登录一个 bot（合同 §0）。
- 进程离线期间收到的消息不会补处理（§3.1）。

### 1.3 接入路线：Bot API 长轮询

两条路线里选 **Bot API + `getUpdates` 长轮询**，不选 MTProto：

| | Bot API 长轮询 | MTProto |
|---|---|---|
| 凭据 | BotFather 发放的 token，一个环境变量 | `api_id` + `api_hash` + token，还要持久化会话授权 [S3][S12] |
| 依赖 | 无：HTTPS POST JSON，用 Node 自带的 `fetch` | 需要 `@mtcute/core` 与 wasm 加密等第三方包 [S2][S13] |
| 状态 | 游标在内存即可 | 授权与游标必须落盘，否则重启会触发平台 flood wait [S12][S16] |
| 满足合同 | 收发文本、引用、话题、限流处理都够用 | 没有本设计用得上的额外能力 |

MTProto 的优势（user 账号、单连接、更大的文件额度）都不在合同需求里，而它的代价——
新依赖和一个必须持久化的会话——与“不新增依赖、状态不落盘”直接冲突。长轮询也不需要
公网回调地址，与 webhook 互斥的问题在 §8.1 处理。

## 2. 模块划分

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | 合同的三个导出；模块级保存当前 runtime；校验 `context` | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send` |
| `src/config.ts` | 校验 backend 自己的配置键，从环境变量读 token | `parseBackendConfig(raw, env)` |
| `src/api.ts` | Bot API 的 HTTP 客户端：URL、JSON、超时、中止、错误归一化 | `createBotApi({ token, fetchImpl? })` |
| `src/inbound.ts` | 入站归一化的纯函数：过滤、`@bot` 判定、剔除 `@bot`、引用拼装、话题 id | `normalizeInbound(update, me)`、`isAddressed`、`stripBotMentions`、`threadIdOf`、`buildQuote`，以及类型 `Inbound`、`Target`、`ChatType` |
| `src/runtime.ts` | 轮询循环、窗口固定、发送节奏、分段发送、停止 | `createRuntime({ config, logger, input, api, clock? })` |

依赖方向：`index` → `config`、`api`、`runtime`；`runtime` → `inbound` 与
`../shared/src/segment.js`。Bot API 的线上类型（`TelegramUser`、`TelegramMessage`、
`TelegramUpdate`）声明在 `api.ts`，`inbound.ts` 与 `runtime.ts` 只用 `import type` 引用它们，
没有运行时依赖：`runtime` 不 import `api` 的实现，只接收一个满足
`{ getMe, getUpdates, sendMessage }` 形状的对象，测试借此注入替身。

- **实现时清理旧文件**：删除旧的 `src/*.mjs`、`tests/*.mjs`、`login/`、`docs/protocol.md`、
  `docs/README.md`；用户文档写到 `backends/telegram/README.md`（按 README §7 的八项），
  `docs/research/` 保留。仓库根 `README.md` 里指向旧文档的链接不在本 backend 范围内，由集成
  阶段统一处理。
- **不需要 `login/`**：token 就是凭据，没有扫码或交互式登录；凭据检查在 `start` 里完成（§6）。
- **没有 `state.ts`**：不持久化（§3.1）。
- **没有 `segment.ts`**：直接用共享的 `segmentText`。
- 没有任何平台 SDK，模块顶层只有 Node 内置模块，所以核心测试在没有 SDK 的环境里也能
  import 它。

各文件导出的形状：

```ts
// config.ts
parseBackendConfig(raw: unknown, env = process.env): {
  token: string            // 已去掉首尾空白
  allowedUsers: readonly string[]   // 数字 user id 的字符串形式
  outboundQuote: 'none' | 'last-input'
}

// api.ts
createBotApi({ token, fetchImpl? }): {
  getMe(): Promise<User>
  getUpdates({ offset?: number, timeout: number, signal?: AbortSignal }): Promise<Update[]>
  sendMessage({ chatId, text, messageThreadId?, replyToMessageId?, signal?, timeoutMs? }): Promise<Message>
}
// 失败时抛出带 status（HTTP 状态或 Bot API error_code）与 retryAfter（秒，仅 429 有）属性的 Error；
// 消息里只有方法名、状态码和平台 description，从不含 URL、请求体或 token。

// inbound.ts
normalizeInbound(update, me): null | {
  body: string             // 已剔除 @bot（仅群聊）、已 trim 的正文
  quote: string            // 引用块，以换行结尾；没有引用时为 ''
  target: { chatId: number, chatType: 'private' | 'group' | 'supergroup', threadId: number | null }
  senderId: string
  senderIsChat: boolean    // 消息是以群/频道身份发出的（有 sender_chat）
  messageId: number | null   // 平台没有给出可用 id 时为 null
}

// runtime.ts（clock 是测试注入点 { now, sleep }，默认真实时钟；截止计时也走 clock.sleep）
createRuntime({ config, logger, input, api, clock? }): {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}
```

## 3. 入站数据流

### 3.1 连接：一条直白的轮询循环

`imi_backend_start` 校验配置后创建 `api` 与 `runtime`，`await runtime.start()`，然后把
runtime 存进模块变量。`start()` 做两件事：

1. 调一次 `getMe`（超时 10 s）。被平台拒绝（`status` 为 401 或 404）就抛错，让插件加载失败，
   错误信息提示用 @BotFather 的 `/token` 重新生成；返回的身份不合法（见下面的
   `identityOf`）同样抛错。网络错误或超时只记一条 warn，不阻塞启动，由循环在后台重试。
2. 置 `started = true`，启动后台循环（不等待它）。

循环是单个 async 函数，一个 `try` 包住全部网络调用：

```ts
async function runLoop(signal: AbortSignal) {
  let failures = 0
  let me = startMe                         // start() 拿到的身份；没拿到就是 null
  let bootstrapped = false
  let offset: number | undefined           // 不传 = 从最早的未确认更新开始
  while (!stopped) {
    try {
      if (!me) me = identityOf(await api.getMe())
      if (!bootstrapped) {
        // 跳过进程不在线期间积压的更新：只取最后一条，之前的全部作废
        const last = await api.getUpdates({ offset: -1, timeout: 0 })
        offset = last.length > 0 ? last[last.length - 1].update_id + 1 : undefined
        bootstrapped = true
      }
      const updates = await api.getUpdates({ offset, timeout: 25, signal })
      failures = 0
      if (updates.length === 0) continue
      offset = updates[updates.length - 1].update_id + 1   // 先确认，再处理，保证有进展
      for (const update of updates) {
        if (stopped) break
        try { handleUpdate(update, me) }                   // 同步，内部调用 input
        catch (error) { warn(`inbound update failed (${reason(error)})`) }
      }
    } catch (error) {
      if (stopped || signal.aborted) return
      failures += 1
      const delay = Math.min(30_000, 1_000 * 2 ** (failures - 1))
      warn(`polling failed (${describe(error)}); retrying in ${delay}ms`)
      await sleep(delay, signal)
    }
  }
}
```

要点：

- `api.ts` 的 `getUpdates` 固定带 `allowed_updates: ['message']`，HTTP 超时 35 s（长轮询 25 s
  加余量，与 dsh-im 的做法一致 [S19]）。该参数对调用前已产生的更新不生效 [S27]，所以仍以
  `update.message` 为准过滤。
- `offset: -1` 是官方定义的“从队列末尾倒数”，并忘掉之前的全部更新；队列空时返回空数组，
  此时下一次不传 `offset`，只会拿到之后到达的新更新。
- **游标只在内存**。重启后不恢复游标，而是跳过积压：进程不在线期间的消息不进核心，用户需要
  重发。这是有意为之——重启后窗口也是未固定状态，补发旧消息会把窗口固定到用户此刻不一定
  想要的聊天，并把过期输入灌进新会话。即使持久化游标也无济于事：平台只保留更新 24 小时
  [S50]，更早的本来就拿不回来。
- **不做 update_id 去重**。每次调用都带上新的 `offset`，平台不会重发已确认的更新 [S27][S46]；
  没有持久化就没有“状态回退导致重复”的场景，所以不需要旧实现里的 seen 列表。
- 循环里任何失败（含 `getMe`、`getUpdates`）统一指数退避 1 s → 30 s，每次都记 warn；
  成功一次后计数归零。
- 401/404 是 token 被拒绝时的常见返回码，官方文档没有逐条列出（**未确认**）；其它状态码一律
  当作暂时性错误重试。
- `getMe` 成功后记一条 info：`connected as @<username>`。`start` 阶段拿到身份时记一次；
  没拿到、由循环重试拿到时再记一次，用户据此确认已经连上（§6）。

`identityOf(me)` 要求 `is_bot === true` 且 `username` 非空，否则抛错（Bot API token 只属于
bot，拿到的身份不合法说明平台响应异常）。

### 3.2 事件形态

只处理 `update.message`。`edited_message`、`channel_post`、`callback_query` 等一律忽略
（`allowed_updates` 之外的不请求，请求到的也按字段过滤）[S54]。

用到的 `Message` 字段 [S29]：`message_id`、`from`（`id`、`is_bot`）、`sender_chat`、
`chat.id`、`chat.type`、`text` / `entities`、`caption` / `caption_entities`、
`is_topic_message`、`message_thread_id`、`reply_to_message`、`quote`。

`normalizeInbound` 依次做：

1. 没有 `message`，或 `chat.type` 不是 `private` / `group` / `supergroup` → `null`。
2. 没有 `from`、`from.is_bot === true`、`from.id === me.id` → `null`（bot 自己和其它 bot）。
3. 私聊视为点到；群聊按 §3.3 判定，没点到 → `null`。
4. 正文取 `text ?? caption`；群聊里剔除 `@bot`（§3.4）；`trim()` 后为空、没有媒体、引用块（§3.6）也没有
   内容 → `null`（贴纸、服务消息、只发了 `@bot` 而没有回复任何消息）；只 `@bot` 回复
   一条消息时正文为空、引用照常交给核心（`input([], quote)`）。
5. 组装 `target`、引用块（§3.6）并返回。

### 3.3 群聊里怎样算“@ 了机器人”

Telegram 没有 mentions 数组，只有 `entities` 里的三种实体能指向一个 bot [S30]。bot 自己的
身份来自启动时的 `getMe()`：`me.id` 用于比对 `text_mention` 与“回复 bot 的消息”，
`me.username` 用于比对 `mention` 与 `bot_command` 的文本。实体文本用
`text.slice(offset, offset + length)` 取，`offset` / `length` 按 UTF-16 code unit 计，与 JS
字符串下标一致。

群消息满足以下任一条即视为点到 bot（`text`/`entities` 与 `caption`/`caption_entities` 都查）：

| 实体 | 判定 |
|---|---|
| `mention` | 实体文本（不区分大小写）等于 `@<me.username>` |
| `text_mention` | `entity.user.id === me.id` |
| `bot_command` | 实体文本（不区分大小写）以 `@<me.username>` 结尾，即 `/cmd@botname` 形式 |
| 不是实体 | `message.reply_to_message.from.id === me.id`，即回复的是 bot 发的消息 |

最后一条是本 backend 对合同 §5“`@` 判定由具体 backend 定义”的选择：隐私模式（群 bot 的
默认设置）下平台本来就会把“回复 bot 的消息”投递给 bot [S48]，把它当作触发方式与平台投递
规则一致，群里的后续对话不必每条都重新 `@`。正文里出现 `@botname` 字样但平台没有生成
`mention` 实体的，不算。

### 3.4 剔除 `@bot`

群聊里，把指向 bot 的实体覆盖的文本删掉，其它内容原样保留：

- `mention`（指向本 bot）与 `text_mention`（指向本 bot）：删掉整个实体覆盖的文本。
- `bot_command`（指向本 bot）：只删掉末尾的 `@<username>`，命令名保留，`/status@botname`
  变成 `/status`。
- 其它用户的 `@` 与其它实体不动。

按 `offset` 顺序遍历实体，把未被删除的片段依次拼接，再 `trim()`；删除后留下的空格不合并，
例如 `hey @botname please` 变成 `hey  please`。引用块里的 `@bot` 不在正文里，自然不会被删。
私聊不做任何剔除（合同 §5“DM 文本不按 mention 处理”）。

### 3.5 话题 id

`threadId = message.is_topic_message === true && Number.isSafeInteger(message.message_thread_id)`
? `message.message_thread_id` : `null`。

官方对 `message_thread_id` 的描述是“消息所属的消息线程或论坛话题；仅超级群与私聊”，并没有
说它只在话题里出现（**未确认**普通超级群是否也会返回该字段）；`is_topic_message` 则明确
表示“发到论坛超级群或 bot 私聊的话题”。只在后者为 true 时才把线程 id 当作话题，普通群里
即使带了该字段也不会被误判成另一个窗口。

### 3.6 引用拼装

被引用文本按以下顺序取第一个非空的：`reply_to_message.text`、`reply_to_message.caption`、
`external_reply.text`、`external_reply.caption`、`message.quote.text`（用户选中一段回复时的
局部引文 [S31]）。被回复的消息来自另一个聊天或另一个话题时只有 `external_reply` [S29]，所以
也把它列为来源。都没有（例如回复的是一张没有 caption 的图片）就不拼引用块，只送正文。

引用块：统一换行为 `\n`，超过 2000 个 UTF-16 code unit 时截断并加 `…`（不切在代理对中间），
去掉末尾空行，每行前加 `> `，最后以一个换行结尾。引用里的 `@bot` 不剔除。

### 3.7 `/set-window-here`、窗口固定与过滤

`handleUpdate` 是同步函数，顺序固定：

```ts
function handleUpdate(update, me) {
  if (stopped) return
  const inbound = normalizeInbound(update, me)
  if (!inbound) return

  // 1. allowedUsers：非空时 senderId 必须在名单里；以群/频道身份发出的消息无法归属到用户，一律拒绝
  if (config.allowedUsers.length > 0
      && (inbound.senderIsChat || !config.allowedUsers.includes(inbound.senderId))) {
    warn(`ignored message from ${inbound.senderIsChat ? 'a chat' : `user ${inbound.senderId}`}: not in allowedUsers`)
    return
  }

  // 2. 截获命令：剔除 @bot 之后、拼引用之前的正文恰好等于命令
  if (inbound.body === '/set-window-here') {
    pin = inbound.target
    sendReceipt(inbound)            // 异步发送，不等待，不调用 input
    return
  }

  // 3. 窗口过滤：已固定时其它窗口静默忽略；未固定时把本条所在窗口固定
  if (pin && !sameWindow(pin, inbound.target)) return
  if (!pin) pin = inbound.target

  // 4. 送入核心：先固定窗口再调用，核心若同步回复，输出点已经就位
  lastInput = { target: inbound.target, messageId: inbound.messageId }
  info(`accepted ${inbound.target.chatType} message from user ${inbound.senderId}`)
  input(`${inbound.quote}${inbound.body}`)   // 一次气泡一次调用，不 await
}
```

- **窗口身份**：`chatId` 加 `threadId`（没有话题时为 `null`）。同一个群的两个话题是两个窗口；
  私聊里开启话题后同理。
- **命令识别**：按 README §4，剔除 `@bot` 后、拼引用之前的正文去首尾空白后恰好是
  `/set-window-here`。群里的命令同样要点到 bot（`/set-window-here@botname`，或回复 bot 的
  消息），隐私模式下裸命令不会投递给 bot。
- **日志**：每条进入 `input` 的消息记一条 info，含聊天类型与发送者 id。它既是排查线索，也是
  用户确认“已连上”和查自己 user id 的办法（§6）。
- **放行顺序**：`allowedUsers` 过滤先于截获；截获先于窗口过滤，所以任何聊天里的命令都能重新
  固定；同一窗口重复执行也固定并发回执。
- 剔除 `@bot` 后为空且引用块也没有内容、没点到 bot、非白名单的消息既不调用 `input` 也不固定窗口。
- `lastInput` 只跟随进入 `input` 的消息；命令消息只作为固定回执自身的引用对象。

## 4. 出站数据流

### 4.1 输出点

输出点就是 `pin`（§3.7），只在内存里。`send` 在开始执行时读取它的快照：目标 `chatId`、
`chatType`、`threadId`，以及 `lastInput`（仅当它与 `pin` 是同一窗口且
`outboundQuote === 'last-input'` 时取其 `messageId`）。重新固定后，在途的 `send` 仍发往旧
目标，之后的 `send` 发往新目标。没有 `pin`、未 `started`、已 `stopped`，或者参数不是字符串时，
`send` 直接返回 `false`。

### 4.2 分段与逐条发送

`send(text)` 与固定回执共用一个 `deliver`：

```ts
async function deliver(text, target, replyToMessageId, deadline, signal): Promise<boolean> {
  for (const [index, chunk] of segmentText(text, TEXT_MAX).entries()) {
    if (stopped || signal.aborted) return false
    if (target.chatType !== 'private' && !(await waitForGroupSlot(target.chatId, deadline, signal))) return false
    if (!(await sendChunk(chunk, target, index === 0 ? replyToMessageId : null, deadline, signal))) return false
  }
  return true
}
```

- `TEXT_MAX = 4000`，按 UTF-16 code unit 计（§7.1）。分段规则由共享模块保证：拼接无损、
  footer 落在最后一段、不拆代理对和 CRLF。
- 每段的请求体（没有 `parse_mode`）：

  ```json
  { "chat_id": 123, "text": "…",
    "link_preview_options": { "is_disabled": true },
    "message_thread_id": 42,
    "reply_parameters": { "message_id": 789, "allow_sending_without_reply": true } }
  ```

  `message_thread_id` 仅当目标带话题时出现（`threadId` 为 `null` 时不传该字段）[S28]；
  `reply_parameters` 只出现在第一段上，且仅在
  `outboundQuote: last-input` 有可用锚点时出现，原消息已删除时 `allow_sending_without_reply`
  让消息照常发出 [S32]。关闭链接预览是为了不让模型输出里的 URL 在聊天气泡里展开成大卡片。
- 核心保证 `send` 串行调用（合同 §1），所以这里没有队列、没有并发控制；调用顺序就是气泡顺序。
- 空字符串不产生气泡，返回 `true`。

### 4.3 发送节奏与 429

官方口径：单个聊天避免超过 1 条/秒，允许短时突发，最终会返回 429；群另有限制每分钟 20 条；
没有“被动回复窗口”的概念，额度按聊天计，不区分回复还是主动发送 [S43]。超额时 Bot API 返回
HTTP 429 与 `parameters.retry_after`（还需等待的秒数）[S33]。本设计的对策分两层：

**第一层：群聊自保预算。** 每个群（按 `chatId`）维护一个 60 秒滑动窗口，最多 15 条新消息，
低于平台的 20 条/分钟。记录时间戳的只有成功创建的消息，`send` 与固定回执都计入。
`waitForGroupSlot`：窗口里的时间戳不满 15 个就放行；满则等待最早一条过期（最多 60 秒），
等待会让本次 `send` 超过截止时间（§4.4）时直接放弃并记 warn。私聊不设自保预算：平台对私聊的
约束只是约 1 条/秒且允许突发，靠第二层按平台的实际反馈调整即可。

**第二层：429 的处理。** `sendChunk`（`send` 与固定回执共用）只有三条规则：

1. 发之前检查 `stopped`、`signal.aborted` 和剩余时间，任一不满足就返回 `false`；单个请求的
   超时取 15 秒与剩余时间中的较小者。成功后把当前时间记进该群的预算窗口。
2. 只有 `status === 429` 且带整数 `retryAfter` 时才重试：等待 `retry_after` 加 1 秒余量后重发
   同一段。这时平台明确没有创建消息，重发不会产生重复气泡。仍是 429 就按新的 `retry_after`
   再等；等待会让本次调用超过截止时间（§4.4）时返回 `false`。
3. 其它失败（400、403、5xx、网络错误、超时、非 JSON 响应）不重试——请求可能已经到达平台，
   重发可能重复——记一条 warn 并返回 `false`。

### 4.4 有限时间返回

- **截止时间**：每次 `send` 从调用起有 60 秒（`SEND_DEADLINE_MS`），覆盖全部分段、预算等待与
  429 等待。每个 HTTP 请求另有 15 秒超时（`HTTP_SEND_TIMEOUT_MS`），所以网络不通时远早于
  60 秒就返回 `false`。
- **放弃只有一种机制**：`send` 为自己建一个 `AbortController` 并登记进 `active`，同时用
  `clock.sleep(SEND_DEADLINE_MS)` 起一个到截止时间的计时；`stop()` 和计时到期做的都是
  `controller.abort()`。中止后 `sendMessage` 的请求真正停下，`send` 返回的
  `Promise.race`（`deliver(...)` 对上“`signal` 中止即 `false`”）立刻变成 `false`，不依赖
  `fetch` 是否响应中止信号。`deliver` 在每次发气泡前检查 `signal.aborted`，即使底层请求稍后
  才返回，也不会在已经报失败之后继续发后面的分段。
- **群聊的段数上限**：预算窗口与截止时间同为 60 秒，而一次 `send` 记下的时间戳都不会早于它
  自己的开始时刻，所以它在群里记满 15 条之后，第 16 段一定等不到截止时间内的槽位。也就是说，
  群聊单条逻辑消息最多 15 段，第 16 段起返回 `false`（名额还要与此前 60 秒内该群的其它消息
  共享）。
- 部分分段已发出、后续分段失败时，`send` 返回 `false`，已发出的气泡不撤回（合同没有要求）。

### 4.5 `stop`

```ts
async function stop() {
  if (stopped) return
  stopped = true
  pollAbort.abort()                      // 在途 getUpdates 立即结束，循环看到 stopped 后退出
  for (const controller of active) controller.abort()   // 在途 send 的 race 变为 false；回执被放弃
  active.clear()
}
```

`stop` 不等待循环退出：循环只会在下一个 `await` 点看到 `stopped`，而 `handleUpdate` 是同步
的，`stop` 返回后不可能再调用 `input`。`imi_backend_stop` 先把模块变量清空再调用
`runtime.stop()`，之后的 `send` 直接返回 `false`。`stop` 可重复调用。

### 4.6 固定回执

`sendReceipt(inbound)` 把一个 `AbortController` 登记进 `active`，然后不等待地调用
`deliver('[窗口] 已固定在此处。', inbound.target, 锚点, now() + SEND_DEADLINE_MS, signal)`，
其中锚点仅在 `outboundQuote === 'last-input'` 时取命令消息的 `messageId`。回执与 `send` 可能
同时调用平台 API，不串行；它计入群聊预算。因为与 `send` 共用 `deliver`，回执只在 429 时按
`retry_after` 等待后重发（等待受回执自己的 60 秒截止时间约束），其它失败不重试；失败只记
warn，不回滚已经完成的固定；`stop` 时在途的回执被中止（README §4）。

## 5. 配置

### 5.1 读取的键

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `botTokenEnv` | 可选 | `DSH_IMI_TELEGRAM_BOT_TOKEN` | 存放 Bot Token 的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许使用的 Telegram 数字 user id 列表；元素可写成数字或数字字符串；空表示不限制 |
| `outboundQuote` | 可选 | `none` | `none`：出站不引用；`last-input`：每条逻辑消息的第一段引用同一窗口里最后一条进入 `input` 的消息 |

未知键与核心键忽略。类型不对时 `imi_backend_start` 抛出带键名的错误，插件加载失败。

### 5.2 凭据

Token 只从环境变量读取（名字由 `botTokenEnv` 指定），不接受写进 YAML。校验：非空，且匹配
`^\d+:[A-Za-z0-9_-]+$`；不满足时抛错，错误信息只含变量名，不含 token。Token 出现在请求 URL
里，所以 `api.ts` 的任何错误信息、日志都不包含 URL、请求体或 token；请求使用
`redirect: 'error'`，避免带着 token 跟随重定向。

### 5.3 写成常量、不做成配置的项

| 常量 | 值 | 说明 |
|---|---|---|
| Bot API 地址 | `https://api.telegram.org/` | 不提供 `baseUrl`，自建 Bot API 服务器不在范围内；代理靠运行环境（§6） |
| `TEXT_MAX` | 4000 | 分段上限（UTF-16 code unit） |
| `SEND_DEADLINE_MS` | 60 000 | 一次 `send` 或一条回执的总预算 |
| `HTTP_SEND_TIMEOUT_MS` | 15 000 | 单个 `sendMessage` 请求的超时 |
| 轮询超时 | 25 s（HTTP 35 s） | `getUpdates` 的 `timeout` |
| `HTTP_SHORT_TIMEOUT_MS` | 10 s | `getMe` 与启动时的 `offset: -1` 请求的超时 |
| 群聊预算 | 15 条 / 60 s | 每个群的自保预算 |
| 退避 | 1 s 起，上限 30 s | 轮询循环失败后的等待 |
| 引用上限 | 2000 | 引用块截断长度 |

旧实现里的 `stateFile`、`sendLimitPerMinute`、`sendTimeoutMs`、`longPollTimeoutMs`、`baseUrl`
都不再是配置项：前者的功能已去掉，其余没有必须可调的理由，出了问题也只需要一个稳妥的固定值。

## 6. 登录

用户要做的步骤（README 按此写）：

1. 在 Telegram 里找 @BotFather，发 `/newbot`，按提示设置显示名和以 `bot` 结尾的用户名，
   得到形如 `110201543:AAH…` 的 token [S47]。
2. `export DSH_IMI_TELEGRAM_BOT_TOKEN='<token>'`。
3. 在 Telegram 里打开与 bot 的私聊，点“开始”或发一条消息——bot 不能主动找用户开聊
   [S49]，用户必须先开口。
4. 要在群里用：把 bot 加进群，消息里 `@botname`、用 `/命令@botname`，或回复 bot 的消息。
   隐私模式可以保持默认开启，因为本 backend 只响应点到的消息 [S48]。
5. 启动 `dsh --profile <name>`，在聊天里发第一条消息：日志出现
   `accepted private message from user <id>` 说明已经连上，收到回复说明链路正常。

没有 `login/` 脚本：凭据是否有效由启动时的 `getMe` 检查（§3.1），无效时插件加载失败并说明
原因。设置 `allowedUsers` 需要自己的数字 user id：从上面那条 info 日志里读出自己的 id，填进
名单后重启。

前置条件（README 写明）：Node 24 起可以设置 `NODE_USE_ENV_PROXY=1` 和 `HTTPS_PROXY`，让全局
`fetch` 走代理（本机 Node 24.22 验证过：不设 `NODE_USE_ENV_PROXY` 时 `HTTPS_PROXY` 对全局
`fetch` 没有作用）；更早的版本按不内建代理支持对待，需要运行环境能直连 `api.telegram.org`。

## 7. 平台限制的应对

### 7.1 单条消息长度

`sendMessage.text` 为 1–4096 个字符 [S28]。官方没有写明按 UTF-16 code unit 还是按码点计数
（**未确认**），按 UTF-16 计的 4000 在两种解释下都不超过 4096。分段用共享的 `segmentText`，
在换行处优先切分、footer 整体落在最后一段、不拆代理对和 CRLF。

### 7.2 回复预算

规则见 §4.3、§4.4。用户看到的结果：群聊里一条逻辑消息最多发出 15 段，第 16 段起返回
`false`；私聊不节流，遇到 429 只是稍慢。返回 `false` 后核心会发 `[发送失败] 消息未送达。`，
它同样占用群聊预算——预算刚被用满时这条提示也要等槽位，可能同样发不出去，这时只有日志里的
warn 能说明原因。

### 7.3 Markdown

Telegram 默认不渲染：不传 `parse_mode` 时文本就是纯文本 [S28]。本 backend **不开启任何
渲染方式**，核心的 `markdown` 配置（只改变核心输出的文本形状）对本 backend 没有作用。

| 开启方式 | 为什么不用 |
|---|---|
| `parse_mode: MarkdownV2` | 普通位置上 `_*[]()~>#+-=\|{}.!` 都必须转义 [S34]；核心与模型的输出是 GFM 风格（粗体 `**x**`、`---`、围栏代码块），与 MarkdownV2 的 `*x*` 不通用，需要写一个完整的转换器；任何一处转义错了整条消息都会被拒绝，回复直接丢失 |
| `parse_mode: HTML` | 同样需要一个 GFM → 受限 HTML 的转换器，问题相同 |
| Rich Messages（`sendRichMessage` 的 `rich_message.markdown`） | 语法接近 GFM，但要增加第二条发送路径：上限 32768 与 4000 两套分段，共享分段模块不感知代码围栏，在围栏中间切开会导致渲染错乱；`<` `>` 的转义在代码块里如何显示、旧客户端如何显示富消息，调研都没有确认 [S21][S35][S36] |

README 会明确写：本 backend 不渲染 Markdown，请保持 `markdown: false`；设为 `true` 只会在聊天
里看到原始的 Markdown 符号，不会导致发送失败。

## 8. 错误处理

尺度：记日志（只用 `logger.info` / `logger.warn`，合同注入的 logger 只保证这两个方法）、
返回 `false`、让插件加载失败；不做重试框架或恢复机制。日志前缀 `[dsh-imi:backend:telegram]`。

### 8.1 各失败路径

| 路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context` 缺 `logger` 或 `input` | `start` 抛错 | 插件加载失败 |
| 配置键类型错误、环境变量里没有 token、token 格式不对 | `start` 抛错，信息含键名或变量名 | 插件加载失败 |
| `getMe` 被 401/404 拒绝 | `start` 抛错，提示用 `/token` 重新生成 | 插件加载失败 |
| `getMe` 网络错误或超时 | 记 warn，继续启动；循环里重试 | 日志 |
| 轮询失败（网络、5xx、401、409 等） | 指数退避重试，每次记 warn；409 的日志提示“另一个进程在用同一 token 轮询，或该 bot 设置了 webhook” | 日志，间隔不超过 30 秒 |
| 单条更新处理时抛异常 | 记 warn，继续处理同批其它更新 | 日志 |
| 非白名单用户的消息 | 忽略，记 warn（含发送者 id，方便设置白名单） | 日志 |
| 其它窗口的普通消息 | 静默忽略 | 无（README 约定） |
| `send`：预算等待超出截止时间 | 返回 `false`，记 warn | 聊天里的 `[发送失败] 消息未送达。`、日志 |
| `send`：429 | 按 `retry_after` 等待后重发（记 warn）；等待会超出截止时间时不再等待，记 warn 并返回 `false` | 通常无感；失败时同上 |
| `send`：其它 API 错误、网络错误、超时 | 不重试，返回 `false`，记 warn（含方法名、状态码、平台 description） | 同上 |
| `send`：请求不响应中止 | 截止时间到时中止请求并在 60 秒内返回 `false`（§4.4），记 warn | 同上 |
| 固定回执发送失败 | 429 时按 `retry_after` 等待重发，其它失败不重试；只记 warn，窗口固定仍然生效 | 日志 |
| `stop` 时的在途 `send` / 回执 | `send` 返回 `false`，回执放弃 | 无 |

### 8.2 调研中“未确认”事项的取舍

| 未确认项 | 取舍 | 出错时怎样知道 |
|---|---|---|
| 同一 token 有两个 `getUpdates` 消费者时的错误码（常见说法 409） | 不做启动检测；轮询失败一律退避重试，409 的日志附提示 | 日志 |
| token 是否会自动过期 | 不做假设；启动时被拒绝则加载失败，运行中被拒绝则持续退避重试并记日志 | 加载失败 / 日志 |
| 是否存在未公开的按天额度 | 不处理；表现为 429 时按 `retry_after` 等待，其它情况返回 `false` | `[发送失败]`、日志 |
| 4096 的计数单位 | 按 UTF-16 计的 4000 分段 | 不会出错 |
| `parse_mode` 解析失败时的错误码 | 不使用 `parse_mode` | — |
| 富消息在旧客户端上的显示、`<` `>` 转义在代码块里的显示 | 不使用富消息 | — |
| 非话题消息是否也会带 `message_thread_id` | 只在 `is_topic_message` 为 true 时把它当作话题 | 不会误判 |
| 短时突发发送是否一定触发 429 | 不依赖；私聊靠 429 的 `retry_after` 自适应，群聊另有自保预算 | 日志 |
| 回调应答时限、按钮数量上限、群聊额度的付费提升 | 不涉及（没有按钮、不用付费广播） | — |

## 9. 测试计划

全部用 `node:test` + `node:assert/strict`，不访问真实平台。替身与注入点：

- **`tests/helpers.ts`**：`createFakeApi({ me, sendScript })`，形如 `{ getMe, getUpdates, sendMessage }`，
  由 `createRuntime` 的 `api` 参数注入。`getMe` 返回脚本结果或抛出带 `status` 的错误；
  `getUpdates` 记录参数，队列里有批次就立即返回，否则挂起，测试用 `push(batch)` 放行，
  `signal` 中止时抛错；`sendMessage` 记录 `{ chatId, text, messageThreadId, replyToMessageId }`，
  按脚本成功、抛 `{ status: 429, retryAfter }`、抛 `{ status: 500 }`、或挂起（直到被中止或永远
  不返回）。另有 `createClock()`（`now()`、`sleep()`、`advance()`，见下一条）和构造
  `privateUpdate` / `groupUpdate` 的辅助函数；`silentLogger()` 收集日志。
- **`createRuntime` 的 `clock`**（`{ now, sleep }`）：默认真实时钟。测试注入虚拟时钟，
  `sleep(ms)` 返回的 promise 在测试调用 `advance(ms)` 把时间推进过之后才 resolve，用来触发
  429 等待、预算等待和 60 秒的截止时间。
- **`createBotApi({ token, fetchImpl })`**：`api.test.ts` 用脚本化的 `fetchImpl` 检查请求形状与
  错误归一化。

对应 `backends/README.md` §6：

| §6 条目 | 用例 | 替身 |
|---|---|---|
| 入站过滤 | 私聊消息进 `input`；群里 `mention`、`text_mention`、`/cmd@bot`、回复 bot 各自进 `input`；正文含 `@botname` 字样但无实体的不进；bot 自己（`is_bot`、`from.id === me.id`）不进；`edited_message`、`channel_post` 不进；非白名单用户不进且记 warn；纯图片进，带 caption 的图片以 caption 为正文进；只发 `@bot` 且没有回复任何消息时不进，回复一条消息时 `input([], quote)`；`@bot` 夹在多行文本里时剔除后为空不进 | fake api 推送构造的 update |
| 引用拼装 | 回复文本消息得到 `> 引用\n正文`，只 `@bot` 回复时 `input([], quote)`；引用里的 `@bot` 保留、正文的 `@bot` 被剔除；回复无字图片时没有引用块；超过 2000 的引用被截断且不切代理对 | 同上 |
| 窗口固定 | 首条有效消息后 `send` 发往该聊天；其它聊天的消息不进 `input`；`/set-window-here` 在另一个聊天（含带话题的群）重新固定并回执到新窗口；带参数的 `/set-window-here now` 进 `input`；引用回复时的命令也算；同群两个话题是两个窗口；非白名单用户的命令被忽略；在途 `send` 期间用命令重新固定，放行在途分段后旧目标收到剩余分段、新目标收到之后的 `send` | fake api + 检查 `sendMessage` 的目标 |
| 回执 | 文本为 `[窗口] 已固定在此处。`，目标为命令所在聊天与话题；`last-input` 时引用命令消息；`sendMessage` 失败只记 warn，窗口仍已固定；`stop` 时在途回执被放弃（`signal` 已中止，之后不再调用 `sendMessage`）；回执不调用 `input` | `sendScript` 返回失败或挂起 |
| 发送 | 两条逻辑消息按调用顺序发出；9000 字符的消息分成 3 段、顺序不变、`join('')` 等于原文、只有第一段带 `reply_parameters`；没有输出点、未 `start`、已 `stop` 时返回 `false`；`send(42)`、`send(undefined)` 返回 `false`；500、网络错误、超时返回 `false` 且不抛；429 且 `retry_after` 在截止时间内则睡眠后重发并返回 `true`，超出截止时间返回 `false`；群聊发满 15 条后第 16 条等待虚拟时间，等不到则 `false`；请求不响应中止时，虚拟时钟推进到截止时间后 `send` 返回 `false`，替身看到的 `signal` 已中止 | fake api、虚拟时钟 |
| `stop` | `stop` 后推送的 update 不再调用 `input`；挂起的 `sendMessage` 在 `stop` 后立即以 `false` 结束；`imi_backend_stop` 在未 `start` 时是无操作 | 挂起的 `sendMessage` |
| `send` 不调用 `input` | 在 `await send()` 期间置标志，断言 `input` 从未在标志置位期间被调用 | `input` spy |

另外覆盖本设计特有的行为：

- `index.test.ts`：只导出三个合同函数；缺 `logger` / `input` 抛错；缺 token、token 格式错误抛错且不访问网络；重复 `start` 抛错；`send` 在 `start` 前返回 `false`。
- `config.test.ts`：三个键的默认值、类型错误、`allowedUsers` 的数字与字符串形式。
- `api.test.ts`：请求 URL 为 `/bot<token>/<method>`、POST JSON；`ok: true` 返回 `result`；
  `error_code` 与 `parameters.retry_after` 归一化到错误的 `status` / `retryAfter`；非 JSON、
  网络错误、超时、中止都抛 Error；所有错误信息不含 token。
- `runtime` 的启动与轮询：`getMe` 返回 401 时 `start` 抛错；`getMe` 网络错误时 `start` 成功且
  循环重试；启动时先发 `offset: -1` 再带新 `offset` 轮询；`getUpdates` 持续失败时按 1 s、2 s、
  4 s…（上限 30 s）退避且每次记 warn；同一批三条 update 按顺序各调用一次 `input`，且在任何
  `await` 之前完成。

真机验证（需要 BotFather token、一个私聊和一个测试群，不纳入 `node --test`）：私聊、群里
`@`、回复 bot、`/set-window-here@bot`、带话题的群、429 后的等待重发。

## 10. 与 `backends/README.md` 或合同不一致的地方

1. **`allowedUsers` 按数字 user id 匹配。** 合同 §5 规定非空时按该 backend 文档定义的用户标识匹配，
   本 backend 定义的标识是数字 user id，与合同一致：Telegram 的 username 是可选的、可以随时更改，
   冒名风险真实存在；数字 id 稳定且每个用户必有。README 会写明怎么拿到自己的 id（§6）。
2. **群里“回复 bot 的消息”也算点到 bot。** 合同 §5 允许 backend 自行定义，这里按要求在文档里
   写清楚（§3.3）。
3. **固定回执在 429 时会等待重发，其它失败不重试。** 这与 README §4 的规定一致（“遇到平台限流时，
   可以按平台给出的等待时间、在超时范围内重发；其它失败不重试”）：回执与 `send` 共用 `deliver`，
   而 429 是平台明确没有投递的情形，等待重发不会产生重复回执；等待受回执自己的 60 秒截止时间约束。

除以上三处外，其余都与 README 和合同一致；与旧实现相比去掉了游标持久化与去重（§3.1）、去掉了五个配置键
（§5.3）、不再提供 `login/` 脚本（§2），理由都在对应小节。

## 11. 媒体与引用设计（2026-12-20 追加）

> 状态：已定稿并按本节实现（`src/*.ts`、`tests/*.test.ts`，2026-12-20）。lead 已拍板的 7 条列在 §11.1，不再讨论；
> 实现与下文伪码的偏离记在 [§11.11](#11111-实现偏离)。事实依据是
> [研究 §9](../research/telegram.md#9-媒体与引用bot-api-事实与参考2026-12-20-补查)（下文沿用 `[S*n*]` 编号）。
> 合同条款：[backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；总设计
> [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。本节只写 telegram 特有的部分。

### 11.1 已定（lead 拍板）

1. **相册不合并**：media group 的每条消息各是一次 `input`。
2. **入站**：`photo` → 按 `file_size ?? width×height` 取最大尺寸的 `file_id`（官方未承诺数组顺序）→ `getFile` → 字节 → `{ type:'image', data, mediaType:'image/jpeg' }`；
   `document.mime_type` 以 `image/` 开头 → 同样作 image（PNG / JPEG / WEBP / GIF 之外由核心拒）；其它 `document` → `getFile` → 流式下载
   → `context.stage(name, stream)` → `{ type:'file', path, name }`。voice / video / video_note / animation / audio / sticker / 位置 / 联系人
   不进输入：无 caption 整条忽略，有 caption 只用 caption。
3. `caption` 就是正文；群里的 mention 剔除照现有规则（`caption_entities`）。
4. **引用**：被引用消息的 `text` / `caption` 作 quote 的 text；`photo` / `document` 同样下载进 quote 气泡（图片 `data`、文件 `stage`）；
   只展开直接被引用的一条。
5. **出站**：image → `sendPhoto`，file → `sendDocument`；caption 只能取媒体**之后紧邻**的 text 部件且 ≤ 1024 字符，否则媒体单独发、
   文字单独发；文字仍走现有分段与限速；媒体失败原位占位 `[图片 未发送]` / `[文件 <name> 未发送]` 继续、返回 `true`；
   `outboundQuote` 的 `reply_parameters` 只挂第一条真实消息。
6. 全部过滤（`allowedUsers`、窗口、mention）通过后再 `getFile`（合同 §16）。
7. **不做**：相册合并、重试、断点续传、进度、缩略图、文件名去重。

### 11.2 模块与类型

| 文件 | 改动 |
|---|---|
| `src/api.ts` | 线上类型补 `photo` / `document` / `animation` / `media_group_id` 等字段，新增 `TelegramPhotoSize`、`TelegramDocument`、`TelegramFile`、`UploadFile`；`BotApi` 新增 `getFile`、`downloadFile`、`sendPhoto`、`sendDocument`；现有 `call`（`api.ts:118-157`）拆成“发请求”与“读结果”两步，JSON 与 multipart 共用后半 |
| `src/multipart.ts`（新；实现后已上提至 `backends/shared/src/multipart.ts`，与 dingtalk 共用） | `multipartBody(fields, file)`：手工拼 `multipart/form-data`，字节来自 `file.open()`，不碰文件系统（约 40 行，§11.6） |
| `src/inbound.ts` | `Inbound` 新增 `media` / `quoteMedia`（`MediaRef[]`）；新增纯函数 `mediaOf(message)`；丢弃条件从 `body === ''` 改为 `body === '' && media.length === 0 && quote === '' && quoteMedia.length === 0`（`inbound.ts:163`） |
| `src/runtime.ts` | `RuntimeDeps` 新增 `stage`；`handleUpdate` 改为 async 并由到达序 Promise 链驱动（§11.4）；`send(text)` 改为 `send(bubble)`；`deliver` 泛化为逐部件（§11.5）；新增常量（§11.2 末表） |
| `src/index.ts` | `createRuntime({ …, stage })`；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`（`index.ts:45-48`），去掉 `bubbleToText` |
| `backends/shared/src/bubble.ts` | 把私有的 `placeholder(part)`（`bubble.ts:15-17`）导出为 `mediaPlaceholder(part)` 供本 backend 复用（§11.9 拍板点 4） |
| `src/config.ts` | 不变 |

类型（`api.ts`）：

```ts
export interface TelegramPhotoSize { file_id: string; file_unique_id?: string; width?: number; height?: number; file_size?: number }
export interface TelegramDocument { file_id: string; file_unique_id?: string; file_name?: string; mime_type?: string; file_size?: number }
export interface TelegramFile { file_id: string; file_size?: number; file_path?: string }
/** TelegramMessage 新增：photo?: TelegramPhotoSize[]; document?: TelegramDocument; animation?: unknown; media_group_id?: string */

/** 出站上传的文件：size 来自 stat，open() 每次重试重新打开（multipart body 只能消费一次）。 */
export interface UploadFile { name: string; contentType: string; size: number; open(): AsyncIterable<Uint8Array> }
export interface MediaRequest {
  chatId: number; file: UploadFile; caption?: string
  messageThreadId?: number | null; replyToMessageId?: number | null; signal?: AbortSignal; timeoutMs?: number
}
// BotApi 新增
getFile(options: { fileId: string; signal?: AbortSignal }): Promise<TelegramFile>
downloadFile(options: { filePath: string; signal?: AbortSignal; timeoutMs?: number }): Promise<AsyncIterable<Uint8Array>>
sendPhoto(options: MediaRequest): Promise<TelegramMessage>
sendDocument(options: MediaRequest): Promise<TelegramMessage>
```

类型（`inbound.ts`）：

```ts
/** 一条 Telegram 消息里需要下载的媒体：photo 一项，或 document 一项。 */
export interface MediaRef { kind: 'image' | 'file'; fileId: string; name?: string; mediaType?: string }
export interface Inbound {
  body: string            // 不变
  quote: string           // 不变：被引用消息的文字（text ?? caption），没有则 ''
  quoteMedia: MediaRef[]  // 新增：被引用消息里要下载的媒体
  media: MediaRef[]       // 新增：本条消息里要下载的媒体
  // target / senderId / senderIsChat / messageId 不变
}
```

新增常量（`runtime.ts` / `api.ts`，与 §5.3 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `DOWNLOAD_MAX_BYTES` | 20 MiB | `getFile` 的平台上限 [S60]；`file_size` 已知且超限时直接占位，省一次请求 |
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | `getFile` 之后的整个下载（响应头 + 正文流）的上界 [S69 的 dsh-im 取 15 s，这里文件可到 20 MB] |
| `CAPTION_MAX` | 1024 | 媒体 caption 上限 [S42]；按 UTF-16 code unit 计，两种计数解释下都不超（§7.1 同理） |
| `PHOTO_MAX_BYTES` / `DOCUMENT_MAX_BYTES` | 10 MiB / 50 MiB | multipart 上传上限 [S59]；超限直接占位，不发请求 |
| `MEDIA_TIMEOUT_MS` | 60 000 | 单个 `sendPhoto` / `sendDocument` 请求的超时上界（现有 `SEND_TIMEOUT_MS = 15 s` 对 50 MB 太短） |
| `MEDIA_BUDGET_MS` | 60 000 | 每个媒体部件给本次 `send` 追加的截止时间（§11.5，拍板点 2） |

### 11.3 入站：消息形状 → 气泡

`normalizeInbound` 的前 3 步（`inbound.ts:148-157`：消息存在、聊天类型、发送者、群里点到 bot）不变；第 4 步改为：

```ts
const media = mediaOf(message)                 // 纯函数，只看字段形状；入参可为 undefined → []
const body = …现有剔除 @bot + trim…
const quoted = message.reply_to_message ?? message.external_reply   // 只展开直接被引用的一条
const quote = quotedText(message)             // 引用在判空之前先算：正文空但引用有内容也是输入
const quoteMedia = mediaOf(quoted)
if (body === '' && media.length === 0 && quote === '' && quoteMedia.length === 0) return null
return { body, quote, quoteMedia, media, … }
```

`mediaOf(message)` 的规则（顺序即优先级）：

1. `message.animation` 存在 → `[]`（此时 `document` 也会被设置 [S29]，必须先查 animation 才不会把动图当文件）。
2. `photo` 是非空数组 → `[{ kind:'image', fileId: 最大尺寸(file_size ?? width×height).file_id, mediaType:'image/jpeg' }]`；`file_id` 不是字符串则 `[]`。
   不带 `name`（照片没有有意义的文件名；核心的 `saveImage` 允许省略）。
3. `document.file_id` 是字符串：`mime_type.toLowerCase().startsWith('image/')` →
   `[{ kind:'image', fileId, name: file_name, mediaType }]`；否则 `[{ kind:'file', fileId, name: file_name ?? file_unique_id }]`
   （`name` / `mime_type` 缺省时省略字段）。
4. 其它（`voice` / `video` / `video_note` / `audio` / `sticker` / 位置 / 联系人 / 服务消息…）→ `[]`。

| `message` 形状 | `body` | `media` | `input` 的气泡 | 备注 |
|---|---|---|---|---|
| 纯文本 | `text` 剔 `@bot` | `[]` | `[text]` | 与今天相同 |
| 照片，无 caption | `''` | `[image]` | `[image]` | 纯图片是有效输入（合同 §5） |
| 照片 + caption | caption 剔 `@bot` | `[image]` | `[text, image]` | 文字在前，理由见下 |
| 文件（非 `image/*`）+ caption | caption | `[file]` | `[text, file]` | 文件经 `stage` 得 `path` |
| `document` 的 `mime_type` 为 `image/png` 等 | caption | `[image]` | `[text, image]` | 由核心嗅探魔数；`image/svg+xml` 之类核心会拒 → 核心占位 `[图片 #k: 未入库]` |
| 动图（`animation` + `document`），无 caption | `''` | `[]` | 忽略（`null`；带引用时 `input([], quote)`） | |
| 语音 / 视频 / 视频消息 / 音频 / 贴纸，无 caption | `''` | `[]` | 忽略（带引用时 `input([], quote)`） | |
| 以上任一 + caption | caption | `[]` | `[text]` | 只用 caption |
| 相册（`media_group_id` 相同的 N 条） | 每条各自的 caption（通常只有一条有） | 每条各自 | N 次 `input`，按 update 顺序 | 不合并 |
| caption 恰为 `/set-window-here`（可带图） | `/set-window-here` | — | 不调 `input` | 在 `handleUpdate` 第 2 步被截获（§3.7），媒体不下载 |
| 回复一张无 caption 的照片 | `text` | `[image]` | `input([text], [image])` | quote = `[image]`，没有 text 部件 |
| 回复带 caption 的照片 | `text` | `[image]` | `input([text], [text(caption), image])` | `quotedText` 已取 `reply_to_message.caption` |
| 回复另一聊天 / 话题的消息（只有 `external_reply`） | `text` | 本条的媒体 | `input(…, [text?, …quoteMedia])` | `external_reply.photo` / `document` 同样下载；能否下载官方未写（研究 §9.2），失败则占位 |

**文字在前、媒体在后**（`[text(caption), image]`）：Telegram 界面把 caption 画在图片下方，但气泡按文字在前组装——
`bubble[0]` 是 text 才能让 `/pending add 看看这个` + 图片走 `/pending` 的投递路径（media.md §4.5），也让 `/status` + 图片得到明确的
`[错误] 命令不接受附件。`，而不是把 `/status` 当普通文字送给模型。一次 Telegram 消息最多一个媒体部件，所以不变量
“不出现连续 text”只在媒体下载失败变成占位文字时需要处理（§11.4 的 `toBubble` 负责合并）。

群里点到 bot 的判定（§3.3）本来就同时查 `caption_entities`，带 caption 的照片 `@bot` 即可触发；caption 里的 `@bot` 照 §3.4 剔除。

### 11.4 入站：runtime 的串行链与下载流程

**到达序 Promise 链。** 现在 `runLoop` 用同步 `for` 逐条调 `handleUpdate`（`runtime.ts:178-185`）。下载是异步的，合同 §2 要求
“异步处理仍按到达序调用 `input`”，所以改为：

```ts
let inboundTail: Promise<void> = Promise.resolve()       // runtime 内；start 时重建
let inboundAbort: AbortController                        // start 时新建；stop() 时 abort
…
for (const update of updates) {
  if (stopped) return
  inboundTail = inboundTail
    .then(() => handleUpdate(update, me))
    .catch((error) => warn(`inbound update failed (${reasonOf(error)})`))
}
```

轮询循环本身不等链（继续 `getUpdates`）；链保证一条处理完（含下载、`stage`、`input`）才处理下一条。代价是 media.md §2.1
已接受的：一个大文件的下载会推迟同一 backend 之后的输入（含 `/set-window-here` 与它的回执）。

**`handleUpdate`（async）**，前三步与 §3.7 完全相同且保持同步（在第一个 `await` 之前完成，所以窗口固定与过滤顺序不变）：

```ts
async function handleUpdate(update: TelegramUpdate, me: TelegramUser): Promise<void> {
  if (stopped) return
  const inbound = normalizeInbound(update, me)
  if (inbound === null) return
  // 1. allowedUsers   2. /set-window-here 截获（媒体不下载）   3. 窗口过滤 / 固定 —— 与 §3.7 相同

  // 4. 全部过滤通过后才下载（合同 §16）
  const media = await materialize(inbound.media, inboundAbort.signal)
  const quoteMedia = await materialize(inbound.quoteMedia, inboundAbort.signal)
  if (stopped) return                                   // stop 之后不再 input（§4.5 的保证改由这里承担）
  lastInput = { target: inbound.target, messageId: inbound.messageId }
  info(`accepted ${inbound.target.chatType} message from user ${inbound.senderId}`)
  const quote = toBubble(inbound.quote, quoteMedia)     // text 在前 + 媒体；相邻 text 合并
  input(toBubble(inbound.body, media), quote.length === 0 ? undefined : quote)
}
```

**下载 → stage → 部件**：

```ts
/** 逐个下载；任何一个失败只让该部件变成一行占位文字，同消息其它部件与文字照常。 */
async function materialize(refs: MediaRef[], signal: AbortSignal): Promise<BubblePart[]> {
  const parts: BubblePart[] = []
  for (const ref of refs) {
    if (stopped || signal.aborted) break
    try { parts.push(await load(ref, signal)) }
    catch (error) {
      warn(`inbound ${ref.kind} download failed (${reasonOf(error)})`)      // 原因只进日志
      parts.push({ type: 'text', text: ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? '未命名'}: 平台不支持下载]` })
    }
  }
  return parts
}

async function load(ref: MediaRef, signal: AbortSignal): Promise<BubblePart> {
  const file = await api.getFile({ fileId: ref.fileId, signal })
  const filePath = file.file_path
  if (typeof filePath !== 'string' || filePath === '') throw new Error('getFile returned no file_path')
  const body = await api.downloadFile({ filePath, signal })                 // AsyncIterable<Uint8Array>
  if (ref.kind === 'image') {
    // 图片整读：受 getFile 20 MB 上限约束，字节进内存可接受（media.md §4.1）
    const chunks: Uint8Array[] = []; let size = 0
    for await (const chunk of body) { chunks.push(chunk); size += chunk.byteLength }
    const data = new Uint8Array(size); let offset = 0
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength }
    return { type: 'image', data, mediaType: ref.mediaType, ...(ref.name === undefined ? {} : { name: ref.name }) }
  }
  const path = await stage(ref.name ?? 'file', body)                          // 下载流原样交核心落盘，不聚合
  return { type: 'file', path, ...(ref.name === undefined ? {} : { name: ref.name }) }
}

/** 文字（非空时）在前、媒体在后；相邻 text 合并成一个（占位文字紧跟正文时）。 */
function toBubble(text: string, media: BubblePart[]): Bubble {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const part of media) {
    const last = parts.at(-1)
    if (part.type === 'text' && last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${part.text}` }
    else parts.push(part)
  }
  return parts
}
```

- `file_size` 已知且 `> DOWNLOAD_MAX_BYTES`（`PhotoSize.file_size` / `Document.file_size`）时 `load` 直接抛错，不调 `getFile`；
  `getFile` 返回 400 `file is too big`（服务端文案，研究 §9.2）走同一条占位路径——两种来源一个结果，不区分原因。
- `stage` reject（磁盘满、核心已关闭）按平台下载失败处理（合同 §16）：`load` 抛 → 占位文字；核心保证不留半写文件。
- `stop()`：`stopped = true`、`inboundAbort.abort()`，在途 `fetch` 与正文流随即报错；`handleUpdate` 在 `input` 前再查一次 `stopped`。
  此时已 `stage` 的文件由核心在 shutdown 时随进程目录删除（合同 §16）。
- `downloadFile` 的 60 s 超时覆盖整个正文流：超时让 `for await` / `stage` 抛错 → 占位，不会永久挂住链。

### 11.5 出站：`send(bubble)`

签名改为 `send(bubble: Bubble): Promise<boolean>`；`sendReceipt` 继续用 `deliver(textBubble(WINDOW_RECEIPT_TEXT), …)`。
开始时的快照与现状相同（§4.1），多了两件事：

- 形状检查：`!Array.isArray(bubble)` → `false`；`bubble.length === 0` → `true`（对应今天的空字符串）。
- 截止时间：`deadline = now + SEND_DEADLINE_MS + MEDIA_BUDGET_MS × 媒体部件数`；`giveUp` 计时器与 §4.4 同一机制，只是时长换成新的
  `deadline - now`（拍板点 2）。

**逐部件发送**（替代 §4.2 的 `deliver(text)`）：

```ts
type Outcome = 'sent' | 'failed' | 'gave-up'      // attempt 的结果：failed = 平台拒绝 / 网络错误；gave-up = 停止 / 中止 / 截止 / 429 等不到

async function deliver(bubble: Bubble, target: Target, replyToMessageId: number | null, deadline: number, signal: AbortSignal): Promise<boolean> {
  let quoted = false                                   // reply_parameters 只挂第一条真实消息
  const takeReply = () => (quoted || replyToMessageId === null ? null : (quoted = true, replyToMessageId))
  const remaining = () => deadline - clock.now()
  const slot = () => target.chatType === 'private' ? Promise.resolve(true) : waitForGroupSlot(target.chatId, deadline, signal)
  const text = async (body: string): Promise<boolean> => {      // 文字：分段 + 群预算 + attempt；任一段非 sent 即整体失败
    for (const chunk of segmentText(body, TEXT_MAX)) {
      if (!(await slot())) return false
      const reply = takeReply()                                              // 在 attempt 之外取：429 重试时仍带同一个 reply_parameters
      const outcome = await attempt(() => api.sendMessage({ chatId: target.chatId, text: chunk, messageThreadId: target.threadId,
        replyToMessageId: reply, signal, timeoutMs: remaining() }), deadline, signal)   // api 侧封顶 15 s，与今天相同
      if (outcome !== 'sent') return false
    }
    return true
  }
  for (let i = 0; i < bubble.length; i += 1) {
    if (stopped || signal.aborted) return false
    const part = bubble[i]!
    if (part.type === 'text') { if (!(await text(part.text))) return false; continue }
    const next = bubble[i + 1]
    const caption = next?.type === 'text' && next.text.length <= CAPTION_MAX ? next.text : undefined   // 只取紧随其后且 ≤ 1024 的文字
    if (!(await slot())) return false
    const outcome = await sendMedia(part, caption, target, takeReply(), deadline, signal)
    if (outcome === 'gave-up') return false
    if (outcome === 'placeholder') {
      quoted = false                                   // 占位才是第一条真实消息
      if (!(await text(mediaPlaceholder(part) + (caption === undefined ? '' : `\n${caption}`)))) return false
    }
    if (caption !== undefined) i += 1                  // 文字已作 caption 发出
  }
  return true
}
```

- **caption 规则**：媒体之后紧邻的 text 部件，且 `length ≤ CAPTION_MAX`；更长或不相邻 → 媒体单独发，文字按 §4.2 分段单独发。
  核心保证不出现连续 text，所以 `next` 只可能是媒体或结束。`[text, image, text, file, text]` → `sendMessage`、`sendPhoto(caption)`、
  `sendDocument(caption)`，三条物理消息。气泡以媒体结尾时 footer 会成为它的 caption（media.md §5.3 “footer 自然成为最后一个
  text 部件”的直接结果，footer 显示在图下），接受。
- **媒体失败 ≠ 逻辑消息失败**（合同 §1）：`sendMedia` 返回 `'placeholder'` 时，占位文本（加上被吞掉的 caption）走普通文字路径，
  占位自身发不出去才返回 `false`。`'gave-up'`（停止、截止、429 等不到）直接 `false`，与文字段一致。
- **`attempt`**：把现有 `sendChunk`（`runtime.ts:231-265`）的循环体抽成 `attempt(request, deadline, signal): Promise<Outcome>`——发前查
  `stopped` / `aborted` / 剩余时间（→ `'gave-up'`），成功 `recordSent` 后 `'sent'`，只有 `status === 429 && retryAfter` 整数时等待
  `retry_after + 1 s` 再调一次 `request()`（等待超出截止 → `'gave-up'`），其它错误记 `send failed (…)` → `'failed'`。文字段与媒体共用它；
  429 重试时媒体通过 `file.open()` 重新打开文件流（body 只能消费一次）。
- **`sendMedia`**：

```ts
async function sendMedia(part, caption, target, reply, deadline, signal): Promise<'sent' | 'placeholder' | 'gave-up'> {
  try {
    const file = await uploadFile(part)                                   // stat：读不到 / 超平台上限 → 抛 → 占位，不发请求
    const send = part.type === 'image' ? api.sendPhoto : api.sendDocument
    const outcome = await attempt(() => send({ chatId: target.chatId, file, caption, messageThreadId: target.threadId,
      replyToMessageId: reply, signal, timeoutMs: Math.min(remaining(), MEDIA_TIMEOUT_MS) }), deadline, signal)
    if (outcome !== 'failed') return outcome                              // sent 原样；gave-up 由 deliver 返回 false
    warn(`send ${part.type} ${part.path} failed; sending a placeholder instead`)   // 原因已由 attempt 记过
    return 'placeholder'
  } catch (error) {
    warn(`send ${part.type} ${part.path} failed (${reasonOf(error)}); sending a placeholder instead`)
    return 'placeholder'
  }
}

const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' }
async function uploadFile(part: Exclude<BubblePart, { type: 'text' }>): Promise<UploadFile> {
  const { size } = await stat(part.path)                                   // node:fs/promises；ENOENT 等直接抛
  const limit = part.type === 'image' ? PHOTO_MAX_BYTES : DOCUMENT_MAX_BYTES
  if (size > limit) throw new Error(`file is ${size} bytes, Telegram accepts ${limit}`)
  const name = part.name ?? basename(part.path)
  return { name, size, contentType: IMAGE_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream', open: () => createReadStream(part.path) }
}
```

  出站 `image.path` 不带 `mediaType`（合同 §16），部件头的 `Content-Type` 按扩展名映射四种图片类型，其它（含 `.svg`）用
  `application/octet-stream`；这个头对结果的影响官方未说明（研究 §9.3），坏图 / 尺寸超限由 `sendPhoto` 以 400 拒绝 → 占位。
- **预算与节奏**：每条物理消息（文字段、媒体、占位）前都先过 `slot()`（私聊直接放行），成功后 `recordSent`；媒体与 caption
  合并后是 1 条。
- **`reply_parameters`**：`takeReply()` 只在第一条真实消息上取到值；媒体先发时挂在 `sendPhoto` / `sendDocument` 上；媒体失败时
  占位文字接手。`allow_sending_without_reply: true` 与 §4.2 相同 [S32]。

### 11.6 `api.ts`：JSON 与 multipart 共用的请求管线

把 `call`（`api.ts:118-157`）拆成两步，错误分类、`redirect: 'error'`、token 脱敏（`safe`）、超时与中止逻辑一行不改地复用：

```ts
// 第一个参数是完整 URL：JSON 调用是 new URL(`./bot${token}/${method}`, API_ROOT)，下载是 new URL(`./file/bot${token}/${path}`, API_ROOT)
async function sendRequest(url: URL, init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: BodyInit; duplex?: 'half' },
                           options: { signal?: AbortSignal; timeoutMs: number }): Promise<Response>   // 现 call 的 :119-136；redirect: 'error' 不变
async function readResult<T>(method: string, response: Response, options): Promise<T>                           // 现 call 的 :138-156
const call = (method, payload, options) =>
  sendRequest(methodUrl(method), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }, options)
    .then((response) => readResult<T>(method, response, options))

// BotApi 新增
getFile: ({ fileId, signal }) => call<TelegramFile>('getFile', { file_id: fileId }, { signal, timeoutMs: SHORT_TIMEOUT_MS })

async downloadFile({ filePath, signal, timeoutMs = DOWNLOAD_TIMEOUT_MS }) {
  // GET https://api.telegram.org/file/bot<token>/<file_path>；响应不是 Bot API 的 JSON 包装，只看 HTTP 状态
  const response = await sendRequest(new URL(`./file/bot${token}/${encodePath(filePath)}`, API_ROOT), { method: 'GET' }, { signal, timeoutMs })
  if (!response.ok) {
    await response.body?.cancel()
    throw new BotApiError(safe(`telegram file download failed (HTTP ${response.status})`), { status: response.status })
  }
  if (response.body === null) throw new BotApiError('telegram file download returned no body')
  return response.body                  // ReadableStream<Uint8Array>，实现 AsyncIterable<Uint8Array>；signal 中止时流报错
}

sendPhoto:    (o) => sendMedia('sendPhoto', 'photo', o)        // 每次调用都重新 multipartBody()，所以 429 重试天然重建 body
sendDocument: (o) => sendMedia('sendDocument', 'document', o)
```

`sendMedia`（`api.ts` 内部）= 拼 `fields` → `multipartBody(fields, { field, name, contentType, size, open })` → `sendRequest` 带
`'content-type': multipart/form-data; boundary=…`、`'content-length': String(length)`、`body`、`duplex: 'half'` → `readResult`
（`timeoutMs` 取 `min(传入, MEDIA_TIMEOUT_MS)`，与 `sendMessage` 的 `min(…, SEND_TIMEOUT_MS)` 同形，`api.ts:193`）。
`encodePath` 只做与 dsh-im 相同的防御（`telegram-api.mjs:331-345` [S69]）：拒绝以 `/` 开头、含 `\ ? #`、分段 decode 后为 `.` / `..`
的 `file_path`，然后交给 `new URL()` 编码。

**multipart 请求形状**（字段顺序无关，服务端统一收进 `args_` / `files_`，研究 §9.3）：

| 字段 | 值 | 出现条件 |
|---|---|---|
| `chat_id` | `String(chatId)` | 总是 |
| `photo` / `document` | 文件部件：`Content-Disposition: form-data; name="photo"; filename="<转义后>"`、`Content-Type: <按扩展名>` | 总是 |
| `caption` | 紧随其后的 text 部件原文（无 `parse_mode`，纯文本） | `caption !== undefined` |
| `reply_parameters` | `JSON.stringify({ message_id, allow_sending_without_reply: true })`（JSON **字符串**字段，与 dsh-im 同） | `replyToMessageId !== null` |
| `message_thread_id` | `String(threadId)` | 目标带话题 |

没有 `parse_mode`：本 backend 一律纯文本（§7.3），caption 里的 `**粗体**` 原样显示，核心 `markdown` 配置对 caption 同样没有作用。
`link_preview_options` 不是 `sendPhoto` / `sendDocument` 的参数 [S42][S61]——caption 里的 URL 会在客户端生成链接预览，接受。

**`multipartBody`**（`src/multipart.ts`，实现后已上提至 `backends/shared/src/multipart.ts`；研究 §9.5 选项 (b)）：

```ts
export function multipartBody(fields: ReadonlyArray<readonly [string, string]>,
  file: { field: string; name: string; contentType: string; size: number; open(): AsyncIterable<Uint8Array> },
): { body: ReadableStream<Uint8Array>; contentType: string; length: number }
```

- `boundary = '----dshimi' + randomBytes(12).toString('hex')`（24 个十六进制字符，≤ 70 字节的上限 [S68]）。
- 头部：每个字段 `--B\r\nContent-Disposition: form-data; name="k"\r\n\r\nv\r\n`；文件
  `--B\r\nContent-Disposition: form-data; name="photo"; filename="N"\r\nContent-Type: T\r\n\r\n`；尾部 `\r\n--B--\r\n`。
  `N` 按 undici / 浏览器规则转义：`"`→`%22`、`\r`→`%0D`、`\n`→`%0A`，其它 UTF-8 原样（实测 undici 对中文文件名就是这样写的）[S71]。
  字段值里的 CRLF 不需要处理，multipart 只认边界。
- `length = byteLength(头部) + file.size + byteLength(尾部)`；显式 `content-length` 让请求不用 chunked（研究 §9.4）。
  文件在上传中被改写时 undici 抛 `Request body length does not match content-length header` → 一次上传失败 → 占位。
- `body` 在**首个 `pull`** 才调 `open()[Symbol.asyncIterator]()`（没发出去的请求不打开文件），`pull` 依次吐头部、文件 chunk、尾部；
  `cancel()` 调 `iterator.return?.()` 是 ReadableStream 合同的收尾。实测（Node 24 undici）abort 落在正文中途时 undici 不主动调
  `cancel()`，而是在后台把 body 排空、fd 随 EOF 或写错误释放（≈ 数百 ms）——"不漏 fd" 成立，但不依赖 `cancel()`。

### 11.7 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | `getFile` 400 `file is too big`（> 20 MB）；`file_size` 已知超限 | 不下载，该部件占位 | 模型看到 `[文件 <name>: 平台不支持下载]`（图片同理）；日志 warn |
| 入站 | `getFile` / 下载的网络错误、超时（10 s / 60 s）、非 2xx、`file_path` 缺失 | 同上 | 同上 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | `image/*` 但不在 PNG / JPEG / WEBP / GIF（如 `image/svg+xml`） | 作 image 交给核心；核心嗅探不出魔数时按声明值调 `saveImage`，DSH 拒绝 | 核心占位 `[图片 #k: 未入库]` + `[附件] N 个附件未入库…` |
| 入站 | 动图 / 语音 / 视频 / 贴纸…无 caption | 整条忽略 | 无 |
| 入站 | 引用的媒体下载失败 | quote 里一行占位文字 | 模型看到 `> [图片: 平台不支持下载]` |
| 入站 | `stop` 时在途下载 | 中止，不再 `input` | 无 |
| 出站 | `stat` 读不到（ENOENT 等） | 占位，不发请求 | `[图片 未发送]` / `[文件 <name> 未发送]`（+ caption）；日志 warn |
| 出站 | 文件 > 10 MB（photo）/ 50 MB（document） | 占位，不发请求 | 同上 |
| 出站 | `sendPhoto` 400（坏图 / 尺寸 / 比例超限）、`sendDocument` 4xx | 记 warn（含方法名、状态、平台 description），占位继续，`send` 返回 `true` | 同上 |
| 出站 | 上传超时（60 s）、网络错误、上传中文件被改写（长度不符） | 同上 | 同上 |
| 出站 | 媒体 429 | 等 `retry_after + 1 s` 重发（重建 body，重新 `open()`）；等待超出截止 → `'gave-up'` | 通常无感；失败时 `[发送失败] 消息未送达。` |
| 出站 | 占位文字自身发送失败、任何文字段失败 | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | `stop` 中止在途上传 | `send` 立即返回 `false`；fd 随 undici 排空 body 后释放 | 无 |

### 11.8 测试清单

**`tests/helpers.ts` 的扩展**（fake 仍然不碰网络与磁盘）：

- `createFakeApi` 新增脚本项与记录：`files?: Record<fileId, TelegramFile | Error>`（`getFile` 默认返回
  `{ file_id, file_path: 'documents/file_1.bin' }`，可给 `apiError(400)` 模拟 `file is too big`）；
  `downloads?: Record<filePath, Uint8Array | AsyncIterable<Uint8Array>>`（默认把字节切成两个 chunk 的 async generator，用来证明流式
  透传）；`sendMedia?: (call: MediaCall, index) => Promise<TelegramMessage>`（默认 `ok`）。
  `state` 新增 `getFileCalls: string[]`、`downloadCalls: string[]`、`mediaCalls: MediaCall[]`，其中
  `MediaCall = { kind: 'photo' | 'document', chatId, caption, messageThreadId, replyToMessageId, file: UploadFile, signal }`；
  脚本可以 `for await (call.file.open())` 统计字节数与 chunk 数。
- `makeFixture` 新增 `stage?: StageFn` 注入；默认 fake `stage` 收集 `{ name, chunks: Uint8Array[] }` 进 `fixture.stageCalls`，返回
  `/fake/inbound/<n>-<name>`；`fixture.bubbles: Bubble[]` / `fixture.quotes: Bubble[]` 记录原始气泡（现有 `inputs` / `quotes` 的文本
  形式保留，由它们经 `bubbleToText` 派生）。
- 下载链多了几层 `await`：`settle()` 默认轮数够用时不动；不够的用例用 `fixture.nextInput()`（`input` 被调用时 resolve）等待。

| 文件 | 用例 |
|---|---|
| `inbound.test.ts` | §11.3 表格逐行：照片 → `[image]` + `mediaType: 'image/jpeg'`、无 `name`；`photo` 空数组 → `[]`；`document` `image/png` → image 带 `name`/`mediaType`；其它 document → file，`name` 缺省取 `file_unique_id`；`animation` + `document` → `[]`；`voice` + caption → `body` 为 caption、`media: []`；无 caption 的不支持类型 → `null`；caption 的 `@bot` 剔除；`quoteMedia` 取自 `reply_to_message`，其次 `external_reply`；`body === ''` 且有媒体、或引用有内容 → 不是 `null`；只 @机器人 回复一条消息 → `body: ''`、quote 非空 |
| `runtime-inbound.test.ts` | 私聊照片 → `input([{ type:'image', data, mediaType:'image/jpeg' }])`，字节等于 fake 下载内容；文件 → `stageCalls[0]` 有 2 个 chunk、`path` 为 fake 返回值、`input` 在 `stage` resolve 之后才调用；caption + 照片 → `[text, image]`；纯照片 → `[image]`；回复照片 → `quotes[0]` 为 `[image]` 或 `[text, image]`；两条 update，第一条带文件且下载被 deferred 卡住、第二条纯文本 → `input` 顺序仍是到达序；`getFile` 400 / 下载非 2xx / `stage` reject → 占位文字且同消息文字照常、warn 含原因；`file_size` 超限不调 `getFile`；非白名单用户、其它窗口、未点到的群消息、`/set-window-here` + 照片 → `getFileCalls` 为空；`stop` 时在途下载 → 不再 `input` |
| `runtime-send.test.ts` | `[text, image, text, file, text]` → `sendMessage`、`sendPhoto(caption)`、`sendDocument(caption)`，`reply_parameters` 只在第一条（媒体开头时挂在 `sendPhoto` 上）；caption 1025 字符 → 媒体无 caption、文字分段单独发；`sendMedia` 抛 400 → `sendMessage('[图片 未发送]\n<caption>')` 且 `send` 返回 `true`；`stat` ENOENT（路径不存在）→ 占位且 `mediaCalls` 为空；`mediaCalls[0].file.size` 等于测试文件自身的 `stat`（用 `helpers.ts` 的路径，不写磁盘），脚本 `open()` 读到的字节数等于 `size`；媒体 429 → 等 `retry_after` 后重发且 `open()` 被再次调用；群预算：媒体各占一个槽位；截止时间随媒体数增加（虚拟时钟推进 60 s 后带一个媒体的在途 `send` 仍未放弃）；`stop` 中止在途上传（`signal.aborted`）；`send([])` → `true`，`send('x')` → `false`；现有文字用例全部保留 |
| `api.test.ts` | `getFile` POST `{ file_id }` 到 `/bot<token>/getFile`；`downloadFile` GET `/file/bot<token>/<file_path>` 并原样返回 `response.body`，非 2xx → `BotApiError` 带 `status`，错误信息不含 token；`sendPhoto` / `sendDocument`：`init.duplex === 'half'`，`init.headers['content-length']` 等于 body 实际字节数，`new Response(init.body, { headers: init.headers }).formData()` 解析出 `chat_id`、文件（`name` / `size` / `type`）、`caption`、`reply_parameters`（JSON 字符串）、`message_thread_id`，字段名分别是 `photo` / `document`；不带可选字段时不出现；429 在上传路径同样归一化 `status` / `retryAfter`；`open()` 只被调用一次 |
| `multipart.test.ts`（新） | `length` 等于实际字节数；多 chunk `open()` 逐 chunk 吐出、首个 `pull` 前 `open` 未被调用；`cancel()` 后迭代器已关闭（`open()` 返回的生成器的 `finally` 跑过）；中文文件名原样、`"` 转义为 `%22`；字段值含 CRLF 不破坏结构 |
| `index.test.ts` | 缺 `stage` 抛错（已有）；`imi_backend_send` 对非数组返回 `false` |

真机验证（不入 `node --test`）：私聊发照片 / PNG / GIF / PDF / 30 MB 文件 / 相册；回复一张图问“这是什么”；群里 `@bot` + 照片；
`/pending add 看看这个` + 照片；模型输出 `![](/tmp/x.png)` 与 `present` 一个 20 MB 文件。

### 11.9 待 lead 拍板

1. **流式上传方案**：推荐 (b) `fetch` + `ReadableStream` + 手工 multipart + 显式 `Content-Length`（研究 §9.5）；若更想要 (c) 整读 `Blob`，
   需先改合同 §1 / §16 与 `backends/README` §8 的“不得把整个文件读入内存”措辞（平台上限有界时允许整读）。
2. **媒体的时间预算**：`MEDIA_TIMEOUT_MS = 60 s` / 请求、`MEDIA_BUDGET_MS = 60 s` / 媒体部件（§11.2 表）。备选是维持 60 s 总预算——
   实现更少一行，但 50 MB 在慢链路上会把整条回复拖成 `[发送失败]`。
3. **入站气泡顺序**：`[text(caption), image]` 文字在前（§11.3 末），而不是 Telegram 界面显示的媒体在前。
4. **`mediaPlaceholder(part)`**：从 `backends/shared/src/bubble.ts` 导出（lead 已建议），由开发顺手把私有 `placeholder` 改名导出。

### 11.10 不做什么

- 相册合并（`sendMediaGroup` / 定时等待）、重试、断点续传、进度、缩略图（`thumbnail` 字段）、文件名去重。
- voice / video / video_note / animation / audio / sticker / 位置 / 联系人 / 支付 / dice 的收发。
- 出站 `file_id` 复用（出站只有本机路径）、URL 方式发送、`show_caption_above_media`、`has_spoiler`、`protect_content`、
  `disable_content_type_detection`、paid broadcast、caption 的 `parse_mode` / `caption_entities`。
- 把图片扩展名的 `file` 部件升级成 `sendPhoto`（media.md §5.2 允许，但 `present` 的语义是“作为文件交付”，不升级）。
- chunked 上传（显式 `Content-Length` 已足够；服务端虽接受 chunked，不依赖）。
- 入站大小上限之外的校验（MIME 嗅探、图片尺寸）——交给核心 / DSH。

### 11.11 实现偏离

实现与上文伪码的差异（均已与 lead 对齐）：

1. **§11.5 `deliver` 的 reply 锚点**：媒体路径不预先 `takeReply()`，而是传 `quoted ? null : replyToMessageId`，`'sent'` 后置
   `quoted = true`；占位走 `text()` 里的 `takeReply()`。原伪码在占位时 `quoted = false`，会让 `[text, image(失败), text]` 的占位
   再挂一次 `reply_parameters`，违反拍板点 7。
2. **`MediaRef.size?: number`**：承载 `PhotoSize.file_size` / `Document.file_size`，供 §11.4 "已知超限不调 `getFile`"。
3. **§11.6 `encodePath`**：`file_path` 含 `\ ? #`、或有空段 / `.` / `..` 段即拒绝，其余逐段 `encodeURIComponent`；不做"分段 decode"。
4. **`TelegramMediaHost`**（`api.ts`）：`Message` 与 `ExternalReplyInfo` 共用的最小媒体字段形状（`text` / `caption` / `photo` /
   `document` / `animation`），`mediaOf` 接受它，`external_reply` 以它声明。
5. **`stop()` 不等入站链**：靠 `stopped` 守卫（`handleUpdate` 顶部与 `input` 前各一次）+ `inboundAbort.abort()` 保证 stop 后不再 `input`。
6. **`UploadFile` 定义在 `src/multipart.ts`**（它是 multipart 的输入类型；实现后该文件已上提至 `backends/shared/src/multipart.ts`），`api.ts` 再导出；§11.2 把它列在 `api.ts`。
7. **`sendRequest(method, url, init, options)`** 多一个方法名参数：错误信息（`telegram <method> …`）需要它。
8. **群预算与媒体 deadline 的叠加**：带媒体的 `send` 有 120 s 以上预算，预算满时会等槽位（≤ 60 s）再发，而不是像纯文字那样
   直接放弃；§4.4 "群聊单条逻辑消息最多 15 段" 只对纯文字气泡成立。
9. **`inboundTail` / `inboundAbort` 在 `createRuntime` 体内创建一次**（§11.4 伪码写 start 时新建）：`start()` 只调一次
   （`index.ts` 守卫），与 per-start 的 `started` / `pollAbort` 并存，无行为差异。
10. **§11.5 的 `uploadFile(part)` / `remaining()` 内联进 `sendMedia`**（`stat` + 大小预检在 try 块内，deadline 直接相减）；
    `attempt` 的签名是 `(chatId, request, deadline, signal)`。
