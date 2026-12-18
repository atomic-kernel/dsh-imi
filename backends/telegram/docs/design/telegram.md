# Telegram backend 设计（`telegram`）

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
4. 正文取 `text ?? caption`；群聊里剔除 `@bot`（§3.4）；`trim()` 后为空 → `null`
   （纯图片、贴纸、服务消息、只发了 `@bot`）。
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
- 剔除 `@bot` 后为空、没点到 bot、非白名单的消息既不调用 `input` 也不固定窗口。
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
| 入站过滤 | 私聊消息进 `input`；群里 `mention`、`text_mention`、`/cmd@bot`、回复 bot 各自进 `input`；正文含 `@botname` 字样但无实体的不进；bot 自己（`is_bot`、`from.id === me.id`）不进；`edited_message`、`channel_post` 不进；非白名单用户不进且记 warn；纯图片不进，带 caption 的图片以 caption 为正文进；只发 `@bot` 时不进；`@bot` 夹在多行文本里时剔除后为空不进 | fake api 推送构造的 update |
| 引用拼装 | 回复文本消息得到 `> 引用\n正文`；引用里的 `@bot` 保留、正文的 `@bot` 被剔除；回复无字图片时没有引用块；超过 2000 的引用被截断且不切代理对 | 同上 |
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
