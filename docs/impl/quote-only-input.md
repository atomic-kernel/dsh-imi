# 引用即输入（quote-only input）：正文为空但引用有内容时照常调用 input（实现设计）

> 依据：[backend-contract](../design/backend-contract.md)（下称「合同」）§2 / §5 / §6、
> [messages-and-output](../requirements/messages-and-output.md) §1、
> [media](../requirements/media.md) §1。
> 状态：已拍板（2026-12-23）。拍板项见 §0 的「空白定义」「交互模态」「投递形态」。
> 已审核：发现 4 项、已修正（2026-12-23）——feishu 局部变量遮蔽导入函数（§4.2）、测试清单的助手参数名与
> 文本形态（§6.2）、补 `admitBubble` 单元用例（§6.1）、补核心注释同步与暂存文件措辞（§0 / §3.4）。
> v2：两参必填、`[]` 统一（2026-12-23 用户要求）——`input(bubble, quote)` 不再有「省略 quote」形态；两者都空是合同违规，
> 核心 warn + 丢弃（§0 / §3.1 / §4 / §5 / §6 已同步，合同 / README / 各 backend 设计文档由 lead 刷新）。
> 硬约束：事件架构（queue / loop / send actor）零改动；不往 `backends/shared` 抽共享判定
> （各 backend 的正文 / 引用数据结构不同，各改一处即可，抽象是过度设计）。

## 0. 冻结规格

| 项 | 规格 |
|---|---|
| 签名 | `input(bubble: Bubble, quote: Bubble)`：两参必填，`[]` = 空（数组零值，`isBubble` / `admitBubble` 展开 / `mergeTextParts` 都不用特判，不用 null）。没有引用传 `[]`，正文空传 `input([], quote)`；backend 不得省略第二参 |
| 丢弃条件 | 正文**与**引用都没有可见部件（非空白文字、图片 / 文件）才不调用 `input`；任一有内容就调用。只有正文没有可见部件时 `bubble` 传 `[]`（合同 §2：此时 `quote` 必须有内容）。两者都空到了核心是合同违规：`logger.warn('[dsh-imi:input] empty bubble and quote; ignored')` 后 `discardStaged` 丢弃（v2 起不再静默） |
| 空白定义 | 原生 `trim()`（ECMAScript WhiteSpace + LineTerminator）：U+2005、U+3000、U+00A0 等都算空白；**零宽字符 U+200B / 200C / 200D / 2060 不算**（不是 White_Space，保持 `trim()` 语义，不引入自定义正则） |
| 引用的空白处理 | 引用不做 mention 剔除（合同 §6 不变）；判空与正文同一把尺：trim 后为空且无媒体 = 没有内容。各 backend 既有的 `quoteOf` / `quotedText` 已经是这个语义（去尾部空行、全空白归空），只有 fake-tui 要补 |
| 投递形态 | 正文为空（`bubble.length === 0`）时引用**不加 `> `**：引用文字（`trimEnd`）与媒体原样作为用户消息投递——引用就是用户要说的话。正文非空时引用每行加 `> `（现状不变） |
| 交互模态 | 审批 / 问卷激活时正文为空的输入**静默丢弃**（丢弃两个气泡的暂存文件），不当无效答案、不回提示（与现状一致） |
| 命令 | `[]` 不是命令（`bubble[0]` 是 undefined），自然落到投递；`/set-window-here` 由 backend 在正文上识别，正文为空不命中 |
| 窗口固定 | 「正文空 + 引用有内容」是有效输入：照常固定窗口、创建会话、投递；「正文空 + 引用无内容」不固定、不记日志（与其它被忽略的消息一致） |
| 暂存文件 | 本次不新增删除点：两个气泡都空的丢弃（先 warn）、交互模态丢弃都是 `discardStaged(bubble, quote)`；投递路径由 `admitBubble` 入库后删，命令路径现状不变。`lifecycle.inputCallback` 里 quote 缺失 / 非数组走既有的 warn + discard 分支 |
| 不改的 backend | slack（无引用功能）、manual（透传、不过滤），见 §5 |

## 1. 根因

空判有两层，两层都只看正文：

| 层 | 位置 | 现状 |
|---|---|---|
| 核心 | `src/input/index.ts:171` | `if (!hasVisibleParts(bubble)) { discardStaged(bubble, quote); return }`，注释「quote 不参与」 |
| backend | 各自的入站纯函数（或 fake-tui / wechat 的 runtime） | 「正文剔除 @bot + `trim()` 后为空且无媒体 → 忽略」，判定发生在算出引用**之前** |

只改任何一层都没有端到端效果：backend 不调 `input`，核心收不到；backend 放行 `input([], quote)`，核心连 quote 的暂存文件一起删掉。dingtalk / wechat 还有第二道门 `bubble.length === 0` 把空正文连引用一起丢。

## 2. 总体设计

两层各改判空一处，判据统一为「正文空 **且** 引用空」：

- **核心**（§3）：`handleInput` 的空判看 quote，正文没有可见部件时规范化为 `[]`，这样下游只用 `bubble.length === 0` 这一个事实判定「正文为空」；`admitBubble` 据此决定引用不加 `> `；交互模态分支空正文静默丢弃。
- **backend**（§4）：引用同步可得的 8 个，把引用计算提到判空之前、条件加一项；dingtalk / wechat 的第二道门同时看引用；feishu 的引用要异步回读，正文为空时把回读提前到窗口固定之前，回读为空就不固定。

不抽共享函数：discord 的 `Quote | null`、telegram 的 `string + MediaRef[]`、whatsapp 的两道闸、fake-tui 的 `string`——形状各异，共享判定带不来代码减少，只带来一层间接。

## 3. 核心改动

### 3.1 `handleInput`（`src/input/index.ts:168-177`）

改前：

```ts
  async function handleInput(bubble: Bubble, quote: Bubble = []): Promise<void> {
    if (closed) return
    // 空判：没有非空 text 且没有媒体（quote 不参与）；暂存文件一并删掉。
    if (!hasVisibleParts(bubble)) {
      discardStaged(bubble, quote)
      return
    }
    await handleOne(bubble, quote)
  }
```

改后：

```ts
  async function handleInput(bubble: Bubble, quote: Bubble): Promise<void> {
    if (closed) return
    // 正文没有可见部件（只 @bot + 引用）时规范化为 []：下游只用 bubble.length === 0 判定「正文为空」
    // （admitBubble 据此不给引用加 `> `）。此时 bubble 里只有空白 text，没有暂存文件可丢。
    const body = hasVisibleParts(bubble) ? bubble : []
    // 合同违规：正文与引用都没有可见部件。warn 后丢弃，暂存文件一并删掉。
    if (body.length === 0 && !hasVisibleParts(quote)) {
      logger.warn('[dsh-imi:input] empty bubble and quote; ignored')
      discardStaged(bubble, quote)
      return
    }
    await handleOne(body, quote)
  }
```

v2：`InputController.handleInput(bubble, quote)` 与 `BackendContext.input` 去掉 `?` / 默认参数；`lifecycle.inputCallback(bubble: unknown, quote: unknown)` 的判非法改为 `!isBubble(bubble) || !isBubble(quote)`（quote 缺失即 `undefined`，同样 warn + discard），入队不再 `?? []`。

为什么规范化：`admitBubble` 把 `[...quote, ...bubble]` 逐部件推进 content，`mergeTextParts` 只丢 `''` 不丢 `'  '`——不规范化的话投递内容会多出 `\n  `。规范化后 `hasVisibleParts(bubble) === false` 蕴含 bubble 没有媒体部件，`[]` 不丢任何信息。

### 3.2 交互模态分支（`src/input/index.ts:180-195`）

改前：

```ts
    if (interactions.isActive()) {
      // 只看 bubble、无视 quote；带媒体或多段文字 → 无效答案（''，审批重发提示 / 问卷回指导）；两个气泡的媒体都不入库。
      discardStaged(bubble, quote)
      const answer = singletonText(bubble) ?? ''
      let consumed = false
```

改后（插入一行）：

```ts
    if (interactions.isActive()) {
      // 只看 bubble、无视 quote；带媒体或多段文字 → 无效答案（''，审批重发提示 / 问卷回指导）；两个气泡的媒体都不入库。
      discardStaged(bubble, quote)
      // 正文为空（只 @bot + 引用）没有答案可言：静默丢弃，不当无效答案。
      if (bubble.length === 0) return
      const answer = singletonText(bubble) ?? ''
      let consumed = false
```

不加这一行，审批模态下「只 @bot + 引用」会从静默丢弃变成回「无效答案」提示，是行为变化。`discardStaged` 已在上面执行，直接 `return`。

### 3.3 命令分支（`src/input/index.ts:197-212`）：不改

`bubble` 为 `[]` 时 `head` 是 undefined，三元取 null，`parseSlash` 根本不会被调用（它自己对非字符串也返回 null）；不是命令 → 落到投递。

### 3.4 `admitBubble`（`src/input/media.ts:59-105`）

改前（`:69-72`）：

```ts
  for (const [index, part] of [...quote, ...bubble].entries()) {
    if (part.type === 'text') {
      // 引用文字每行加 `> `；backend 的旧 quote 可能带尾换行，先 trimEnd。
      raw.push(text(index < quote.length ? blockquote(part.text.trimEnd()) : part.text))
```

改后：

```ts
  // 正文为空（只 @bot + 引用）时引用就是用户要说的话，不加 `> `；有正文时引用每行加 `> `。
  const quoted = bubble.length === 0 ? (line: string) => line : blockquote
  for (const [index, part] of [...quote, ...bubble].entries()) {
    if (part.type === 'text') {
      // 引用文字按 quoted 处理；backend 的旧 quote 可能带尾换行，先 trimEnd（两种形态都去）。
      raw.push(text(index < quote.length ? quoted(part.text.trimEnd()) : part.text))
```

- 判据是 `bubble.length === 0`，与 §3.1 的规范化是同一个事实，不在 `admitBubble` 里重复 `hasVisibleParts`。
- 不加 `> ` 时仍 `trimEnd()`：去尾换行是既有的防御，不改变语义；尾部换行留在 content 里没有任何用处。
- `/pending add` 调 `admitBubble(attachments, [], [{ type: 'text', text }, ...media])`：quote 为空、bubble 非空，`bubble.length === 0` 为 false，不受影响。
- `inputBegin`（`src/output/machine.ts:1119`）不看 content，空正文投递无障碍。
- 同步注释：`src/input/index.ts` 头部分流注释第 0 条补「正文为空静默丢弃」；`src/input/media.ts` 头部 `text →` 映射与
   `Admitted.content` 的注释补「正文为空时引用原样、不加 `> `」。

## 4. 各 backend 改法

| backend | 判空位置 | 引用可得性 | 改法 | 第二道门 |
|---|---|---|---|---|
| discord | `src/inbound.ts:184-187` | 同步：`message.referenced_message`（content + attachments） | `quoteOf` 提到判空前，条件加 `&& quote === null`，返回处复用 | 无（`toBubble('', [])` → `[]`） |
| telegram | `src/inbound.ts:208-217` | 同步：`reply_to_message` / `external_reply` / `quote.text` | `quoted` / `quote` / `quoteMedia` 提到判空前，条件加 `&& quote === '' && quoteMedia.length === 0` | 无 |
| whatsapp | `src/inbound.ts:300-332` | 同步：`contextInfo.quotedMessage` 快照 | `contextInfoOf` / `quoteOf` 提到闸 1 之前，两道闸各加 `&& quote === null` | 无 |
| qq | `src/inbound.ts:151-157` | 同步：`refMsgIdx` + `message_type: 103` 元素 | `quoteOf` 提前，条件加 `&& quote === null` | 无 |
| wecom | `src/inbound.ts:208-214` | 同步：`body.quote` | `quoteOf` 提前，条件加 `&& quote === null` | 无 |
| fake-tui | `src/runtime.ts:96-97`、`:110-111` | 同步：`message.replyTo` | `quotedText` 空白归 `''`；两处判空加引用项；`dispatch` 空正文传 `[]` 而不是 `textBubble('')` | 无 |
| dingtalk | `src/inbound.ts:105-106` | 同步：`text.isReplyMsg` + `text.repliedMsg` | `quoteOf` 提前，条件加 `&& quote === null` | **`src/runtime.ts:397`** `bubble.length === 0` 改为同时看 quote |
| wechat | `src/runtime.ts:366-367` | 同步：`ref_msg` + 本地 `sentTexts`（只有文字） | `quoteText` 提到判空前，条件加 `&& quote === ''` | **`src/runtime.ts:374`** 同上 |
| feishu | `src/inbound.ts:303` | **异步回读**：事件只带 `quoteId`，内容要 `message.get` | §4.2 单独一节 | pin 在回读前 → 正文空时提前回读 |

### 4.1 引用同步可得的 backend

每处都是同一个模式：引用计算上移一行，条件加一项，返回处复用变量。下面只列改后片段（`// ←` 标出改动行）。

**discord `src/inbound.ts:183-197`**

```ts
  if (typeof message.content !== 'string') return null
  const body = (direct ? message.content : stripBotMention(message.content, botId)).trim()
  const media = mediaRefs(message.attachments)
  const quote = quoteOf(message.referenced_message) // ← 上移
  // Nothing to say: stickers, embeds only, a bare @bot without a quote, an empty message.
  if (body === '' && media.length === 0 && quote === null) return null // ← 加引用项

  return { messageId, channelId, senderId, direct, body, media, quote } // ← 复用
```

**telegram `src/inbound.ts:206-222`**

```ts
  const text = typeof message.text === 'string' ? message.text : message.caption
  const entities = typeof message.text === 'string' ? message.entities : message.caption_entities
  const body = (group && typeof text === 'string' ? stripBotMentions(text, entities ?? [], me) : text ?? '').trim()
  const media = mediaOf(message)
  const quoted = message.reply_to_message ?? message.external_reply // ← 上移
  const quote = quotedText(message) // ← 上移
  const quoteMedia = mediaOf(quoted) // ← 上移
  if (body === '' && media.length === 0 && quote === '' && quoteMedia.length === 0) return null // ← 加引用项

  return { body, media, quote, quoteMedia, target: { chatId, chatType, threadId: threadIdOf(message) }, ... }
```

群里「回复 bot 的消息即算被 @」（`isAddressed`，`inbound.ts:85-90`），所以「回复 bot、正文空」是 addressed 但现在死在判空——改后成为 `input([], quote)`，正是本特性的典型场景。

**whatsapp `src/inbound.ts:300-332`**（两道闸都要改：私聊里回复某消息、正文 `'   '` 死在闸 1，此时还没读 `contextInfo`；群里只 @ + 引用死在闸 2）

```ts
  const content = unwrapContent(raw.message)
  const rawBody = extractText(content)
  const media = mediaKind(content)
  const contextInfo = contextInfoOf(content) // ← 上移到闸 1 之前
  const quote = quoteOf(contextInfo) // ← 上移
  // 既没有正文也没有媒体也没有引用：协议消息、表情回应、投票、模板按钮等，不是输入。
  if (rawBody === '' && media.length === 0 && quote === null) return IGNORE // ← 闸 1 加引用项
  ...
  body = body.trim()
  // 剔除 @ 后正文为空且没有媒体、引用也没内容（只 @ 了一条）：不是输入。
  if (body === '' && media.length === 0 && quote === null) return IGNORE // ← 闸 2 加引用项
  ...
  return { action: 'accept', ..., body, media, quote } // ← 复用
```

协议消息 / 表情回应 / 投票没有 `CONTEXT_KEYS` 上的 `contextInfo` → `quoteOf` 为 null → 仍被忽略，不会误放。

**qq `src/inbound.ts:151-157`**

```ts
  const body = (typeof msg.content === 'string' ? msg.content : '').trim()
  const attachments = mediaRefs(msg.attachments)
  const quote = quoteOf(msg) // ← 上移
  if (body === '' && attachments.length === 0 && quote === null) return { action: 'ignore', reason: 'empty' } // ← 加引用项

  const chat: Chat = { scope, targetId }
  if (body === SET_WINDOW_HERE) return { action: 'command', chat, msgId }
  return { action: 'input', chat, msgId, sender, text: body, attachments, quote } // ← 复用
```

**wecom `src/inbound.ts:208-214`**

```ts
  const raw = extractText(body)
  const media = mediaRefs(body)
  // Group text carries the bot mention; DM text is not treated as a mention.
  const text = (chatType === 'group' ? stripBotMention(raw ?? '', botName) : raw ?? '').trim()
  const quote = quoteOf(body.quote) // ← 上移
  if (text === '' && media.length === 0 && quote === null) return ignore('unsupported', senderId) // ← 加引用项
  if (text === SET_WINDOW_HERE) return { kind: 'command', target }
  return { kind: 'input', target, senderId, text, media, quote } // ← 复用
```

**fake-tui**

`src/inbound.ts:22-25`——`quotedText` 现在只归一 CRLF，空白引用会以 `'  '` 传给核心；改成空白归 `''`：

```ts
/** Text of a replied-to message as the core expects a quote bubble (newlines normalised, no `> ` prefix). '' when there is nothing to quote. */
export function quotedText(text: string | null | undefined): string {
  const normalised = text ? text.replace(/\r\n/g, '\n') : ''
  // 空白也归 ''：引用与正文同一把尺判空（合同 §5），空白引用省略。
  return normalised.trim() === '' ? '' : normalised
}
```

`src/runtime.ts:95-98`、`:110-112`、`:124-126`：

```ts
    if (!message.mentions.includes(account.id)) return // only a real @bot counts
    const body = stripMention(message.text, account.username).trim()
    if (body === '' && quotedText(message.replyTo?.text) === '') return // ← 加引用项：只 @bot 不说话且引用也没内容
    dispatch({ kind: 'group', groupId: message.groupId }, body, message.replyTo)
...
    const body = message.text // DMs are not mention-processed and not trimmed
    if (body.trim() === '' && quotedText(message.replyTo?.text) === '') return // ← 加引用项
    dispatch({ kind: 'dm', conversationId: conversation.id }, body, message.replyTo)
...
    const quote = quotedText(replyTo?.text)
    // 正文没有可见部件时传 []（合同 §2：此时 quote 必须有内容），核心据此不给引用加 `> `。
    callInput(body.trim() === '' ? [] : textBubble(body), quote === '' ? [] : textBubble(quote)) // ← 空正文 / 无引用都传 []（v2）
```

**dingtalk** `src/inbound.ts:104-116`：

```ts
  // 只在群聊里剔除 @名字；之后统一去掉首尾空白。
  const body = (group ? stripBotMention(rawBody, botName) : rawBody).trim()
  const quote = quoteOf(message) // ← 上移
  if (body === '' && media.length === 0 && quote === null) return null // 只 @ 不说话、只发表情、无转写的语音（引用也没内容）← 加引用项
  ...
  return { conversationId, senderId, body, media, quote, ... } // ← 复用
```

`src/runtime.ts:394-399`（第二道门）：

```ts
  async function processInput(inbound: Inbound): Promise<void> {
    const quote = inbound.quote === null ? [] : await bubbleOf(inbound.quote.text, inbound.quote.media, inbound.robotCode) // ← 没有引用传 []（v2）
    const bubble = await bubbleOf(inbound.body, inbound.media, inbound.robotCode)
    // 正文为空时引用就是用户要说的话：两个都空才不 input（占位保证有媒体时非空）。
    if (stopped || (bubble.length === 0 && quote.length === 0)) return // ← 同时看 quote
    callCore(bubble, quote)
  }
```

**wechat** `src/runtime.ts:366-375`：

```ts
    const media = mediaRefs(message.item_list)
    // The quote is its own text bubble (contract §6); the core adds `> `. Quoted media is not downloaded (lead decision 6).
    const quote = quoteText(message, sentTexts) // ← 上移
    if (body.trim() === '' && media.length === 0 && quote === '') return // no text, no media and no quote: no input, and no pin ← 加引用项
    acceptFrom(from, message) // pins the window when nothing is pinned yet
    flushPendingNotice()
    log('info', `accepted message from user ${from}`)
    const bubble = await bubbleOf(body, media)
    // after stop nothing reaches the core; an empty body is fine when the quote carries the message
    if (stopped || (bubble.length === 0 && quote === '')) return // ← 同时看 quote
    callInput(bubble, quote === '' ? [] : textBubble(quote)) // ← 无引用传 []（v2）
```

wechat 的引用只有文字（lead decision 6 不下载引用媒体）：引用纯图且没有 `ref.title` 时 `quoteText` 为 `''`，仍忽略。这是既有能力限制，不在本次范围。

v2 的调用点：discord `:279`、telegram `:249`、whatsapp `:326`、qq `:254`、wecom `:260` 把 `? undefined :` 改成 `? [] :`（telegram 直接 `input(toBubble(...), quote)`）；所有 `input` / `callCore` / `callInput` 的类型声明（各 `index.ts` 与 `runtime.ts`）去掉 `quote?`；slack `:359` 改 `input(bubble, [])`。

### 4.2 feishu：引用异步回读

feishu 的事件只带 `quoteId`（`parent_id` / `root_id`），引用内容要 `message.get` 回读。现在的顺序是：`parseInbound` 判空（`segments.length === 0` → `empty`）→ 窗口过滤 → pin → 回读引用 → 下载 → `input`。正文为空时消息是否有效取决于引用，而 pin 在回读之前——不调整顺序，一条「只 @bot + 引用已撤回」的消息会固定窗口。

改法：正文为空时把回读提前到 pin 之前。`loadQuote` 只是读 API、不下载、不留暂存文件，不违反合同 §16「被忽略的消息不该留下暂存文件」；窗口过滤（只读比较）仍在提前回读之前，其它窗口的消息不回读。

**`src/inbound.ts:302-316` `parseInbound` 尾部**

```ts
  const segments = contentSegments(type, message.content, mentions, botOpenId)
  const quoteId = quoteIdOf(message, messageId) // ← 上移
  // 既没有文字也没有媒体也没有引用：拒绝。正文为空但有引用的消息是否有效取决于引用内容，由 runtime 回读后决定。
  if (segments.length === 0 && quoteId === null) return { ok: false, reason: 'empty', senderId } // ← 加「且无引用」

  return {
    ok: true,
    inbound: { chatId, threadId: nonEmpty(message.thread_id), messageId, rootId: nonEmpty(message.root_id), text: joinText(segments), segments, quoteId }, // ← 复用
  }
```

`Inbound` 接口（`inbound.ts:29-34`）两处注释改掉：`text`「只供命令识别与空判」→「只供命令识别」；`segments`「空数组不会出现」→「正文为空（只 @bot + 引用）时为空数组，此时 `quoteId` 非 null，是否有效由 runtime 回读引用后决定」。

**`src/runtime.ts:393-426` `deliver`**（`// ←` 标出改动）

```ts
  async function deliver(event: unknown): Promise<void> {
    const openId = await identity()
    if (openId === null || stopped) return
    const parsed = parseInbound(event, openId, config.allowedUsers)
    if (!parsed.ok) {
      if (parsed.reason === 'not-allowed') log('info', `忽略白名单外的消息（open_id: ${parsed.senderId ?? 'unknown'}）`)
      return
    }
    const inbound = parsed.inbound
    const target: Window = { chatId: inbound.chatId, threadId: inbound.threadId }

    // ---- 同步段：媒体不下载 ----
    if (inbound.text === SET_WINDOW_HERE) {
      pin = target
      routeMessageId = anchorOf(inbound)
      log('info', '窗口已由 /set-window-here 固定')
      sendReceipt(target, routeMessageId)
      return
    }
    if (pin !== null && !sameWindow(pin, target)) return // 其它聊天：静默忽略
    // 正文为空（只 @bot + 引用）：这条消息是否有效取决于引用。回读只是读 API、不下载、不留暂存文件（合同 §16 不受影响）；
    // 引用也没有内容（含回读失败、已撤回、stopped）就忽略，且不固定窗口。
    let quoted: readonly Seg[] | null = null // ← 新增（不能叫 quoteSegments：会遮蔽从 inbound.js 导入的同名纯函数）
    if (inbound.segments.length === 0) { // ← 新增：提前回读
      quoted = inbound.quoteId === null ? null : await loadQuote(inbound.quoteId)
      if (quoted === null) return
    }
    if (pin === null) pin = target // 首条有效输入自动固定，不发回执
    routeMessageId = anchorOf(inbound)

    // ---- 全部过滤通过后才回读、下载（合同 §16）----
    let quote: Bubble = [] // ← 没有引用传 []（v2）
    if (inbound.quoteId !== null) {
      const segments = quoted ?? (await loadQuote(inbound.quoteId)) // ← 正文非空时才回读；正文为空时复用提前回读的结果
      if (segments !== null) quote = await bubbleOf(segments, inbound.quoteId)
    }
    const bubble = await bubbleOf(inbound.segments, inbound.messageId)
    if (stopped) return
    callCore(bubble, quote)
  }
```

要点：

- `parseInbound` 保证 `segments.length === 0` 时 `quoteId` 非 null，三元的 null 分支不可达，只为类型完备。
- `loadQuote` 在 stop 时抛 `WaitAbort` 后返回 null，所以 `quoteSegments === null` 已经覆盖 stopped，不另加 `if (stopped)`。
- `quoted ?? (await loadQuote(...))`：正文非空时 `quoted` 为 null，走原来的回读路径；正文为空时复用提前回读的结果，不二次回读。
- 提前回读失败时的 warn 文案（`logQuoteFailure`，「…只发送正文」）沿用：正文为空时这句话不精确，但按 AGENTS.md 原则 3，日志只要求用户知道异常存在。

## 5. 不改的 backend

- **slack**：设计拍板（`docs/design/slack.md` §3.5 / §11.5，2026-12-20「2 选 A：维持不拼引用」）不拼引用——Slack events 载荷不含被回复消息的正文，取它要新增 `conversations.history` 调用和 `channels:history` scope。没有 quote → 「只 @bot」在新旧规则下都忽略，现状正确（v2 调 `input(bubble, [])`）。支持引用是独立新功能。
- **manual**：透传 backend，`onInput` 对任何气泡都调 `coreInput`、不做过滤，两参原样透传（v2 必填），空判由核心负责（§3）。

## 6. 测试清单

### 6.1 核心（`tests/input-routing-media.test.ts`）

| 用例 | 输入 | 断言 |
|---|---|---|
| **反转** L61 "empty check: a whitespace-only bubble with no media is dropped and its quote's files are discarded" | `handleInput([text('  ')], [image('q.png')])`（不用 `staged('/tmp/q.pdf')`：FakeHost 的 `saveFileStream` 真读流，不存在的路径会走占位路径，断言不确定） | 投递 1 条，`message.content` 恰为 `[{ type: 'image', attachment: { attachmentId: 'sha256:echo', mediaType: 'image/png', bytes: 9, width: 1, height: 1 } }]`（无 text、无 `> `）；`admissions(host)` 为 `['saveImage']`；`discards(host)` 为空 |
| 新增 quote-only：文字引用原样投递 | `handleInput([text('\u2005')], [text('引用')])` | `content` 恰为 `[text('引用')]` |
| 新增 quote-only：文字 + 图片的引用按序投递 | `handleInput([], [text('引用'), image('q.png')])` | `content` 为 `[text('引用'), { type: 'image', attachment }]` |
| 新增 丢弃：正文空 + 空白引用 | `handleInput([], [text(' \n')])`、`handleInput([text('  ')], [text('\u2005')])` | `host.calls` 为空，`host.warnings` 恰为一条 `[dsh-imi:input] empty bubble and quote; ignored`（v2：两空不再静默）。注：quote 有暂存文件就意味着有媒体、不会走到丢弃，所以丢弃路径没有文件可删 |
| **反转**（v2）`tests/input-slash.test.ts:171` "empty and whitespace-only input are ignored" | `handleInput('')`、`handleInput('   \n ')`（测试壳省略 quote，归一为 `[]`） | `host.calls` 仍为空；`host.warnings` 由 0 反转为 2 条 `empty bubble and quote; ignored` |
| 新增 模态：正文空 + 引用静默丢弃 | `createHost({ state: { interactionsActive: true } })`，`handleInput([], [text('引用'), file('/tmp/q.pdf')])` | `host.calls` 恰为 `discardStaged('/tmp/q.pdf')`，无 `interactionInput`、无投递、无 `sendRealtime` |
| 新增 单元（`tests/input-media.test.ts` "quote 合并" 段） | `admitBubble(attachments, [text('引用\n第二行\n')], [], logger)`；`admitBubble(attachments, [text('引用'), image(PNG)], [], logger)` | `[text('引用\n第二行')]`（不加 `> `、尾部换行去掉）；`[text('引用'), image]` |
| 不变 | `tests/input-routing-media.test.ts:68`（正文非空时 quote 仍加 `> `）、`:30`（模态下单段文字是答案）；`tests/input-slash.test.ts:171`（无 quote 的空白输入仍丢弃）；`tests/render-format.test.ts:64`（`hasVisibleParts` 不变） | |

### 6.2 各 backend

每个 backend 既有「只 @bot 不带引用 → 忽略」的用例都**不带引用**，全部保持成立、0 反转；只新增。

v2 反转（仅断言形态，行为不变）：`quotes[N]` / `quoteBubbles[N]` 为 `undefined` 的断言改为 `''` / `[]`——dingtalk `runtime-media:353`、discord `runtime-inbound:421/438`、qq `runtime:160/634`、telegram `runtime-inbound:287`、wechat `runtime-inbound:317/327`、wecom `runtime:155`、feishu `runtime:370`；各测试助手的 fake `input` 签名改必填、`quotes` 恒记录 `bubbleToText(quote)`；slack / manual 测试里的单参 `input(bubble)` 改为 `input(bubble, [])`，核心 `tests/foundation-lifecycle.test.ts` 的 `inputCallback(bubble)` / `input(bubble)` 同理。

| backend | 纯函数用例（`tests/inbound.test.ts` 或 `tests/text.test.ts`） | runtime 用例（`tests/runtime-inbound.test.ts` / `tests/runtime.test.ts`） |
|---|---|---|
| discord | 群 `content: MENTION`、`mentions: [BOT]`、`referenced_message: { content: 'q' }` → 非 null、`body ''`、`quote.text 'q'`；`referenced_message: { content: ' \n\u2005' }` → null；`referenced_message: { content: '', attachments: [attachment()] }` → 非 null | 同第一条 → `bubbles` 得 `[]`、`quotes` 得 `['q']`，窗口固定 |
| telegram | 群 bare @ + `reply_to_message.text: 'q'` → 非 null、`body ''`、`quote 'q'`；`reply_to_message.text: '\u2005'` → null；`reply_to_message: { photo: [...] }` → 非 null、`quoteMedia` 非空 | 同第一条 → `[]` + `['q']`；L210 "empty after stripping the bot mention does not pin"（无 reply）仍不 pin |
| whatsapp | 群 `groupMessage(CONTACT, '@…', { quoted: 'q' })` → accept、`body ''`、`quote.text 'q'`（闸 2）；`selfMessage('', { message: { extendedTextMessage: { text: '   ', contextInfo: { quotedMessage: { conversation: 'q' } } } } })` → accept（闸 1）；`quoted: '   '` → ignore；`quotedMessage: { imageMessage: {...} }` → accept 且 `quote.media` 非空 | 群 bare @ + quoted → `[]` + `['q']` |
| qq | `GROUP_AT_MESSAGE_CREATE`、`content: ''`、103 元素 `content: 'q'` → `action: 'input'`、`text ''`、`quote.text 'q'`；103 元素 `content: '  '` 且无 attachments → `ignore 'empty'` | 同第一条 → `[]` + quote，固定窗口 |
| wecom | 群 `text: { content: '@RobotA' }` + `quote: { msgtype: 'text', text: { content: 'q' } }` → `kind: 'input'`、`text ''`、`quote.text 'q'`；`quote` 空白文字 → `ignore 'unsupported'`；`quote: { msgtype: 'image', image: {...} }` → input 且 `quote.media` 非空 | 同第一条 → `[]` + quote，固定窗口 |
| fake-tui | `quotedText('  \n')` → `''`、`quotedText(' q ')` → `' q '` | 群 `text: '@dshbot'`、`mentions: ['bot-1']`、`replyTo: { id: 'q', text: 'x' }` → `[]` + `['x']`，固定窗口（助手的 `core` 是 `bubbleToText` 文本形态，`[]` 记成 `''`；原始气泡用 `setupRuntime({ input })` 覆盖断言）；`replyTo: { id: 'q', text: '  ' }` → 忽略；L16 "empty body are ignored"（无 `replyTo`）仍忽略 |
| dingtalk | 群 `content: '@bot'`、`text: { isReplyMsg: true, repliedMsg: { msgType: 'text', content: { text: 'q' } } }` → 非 null、`body ''`、`quote.text 'q'`；`repliedMsg` 空白文字且无媒体 → null | 同第一条 → `[]` + quote，固定窗口；L99 "only the mention"（无 `isReplyMsg`）仍忽略且不固定 |
| wechat | —（判空在 runtime） | `ref_msg.text_item.text: 'q'`、正文 `''` → `[]` + `['q']`，固定窗口；`ref_msg` 空白文字 → 不 input、不 pin |
| feishu | `groupEvent({ mentions: [mention()], text: '@_user_1', parentId: 'om_q' })`（助手参数是 `parentId`）→ `ok: true`、`segments []`、`quoteId 'om_q'`；同消息无 parentId / rootId → `empty`（不变） | 正文空 + `message.get` 返回文字 → `[]` + `[text]`，固定窗口；正文空 + 回读为已撤回 / 卡片 / 失败 → 不 input、**不 pin**（随后另一聊天的消息仍能 bootstrap）；正文空 + 其它窗口 → `message.get` 不被调用；正文非空 + 引用 → `message.get` 恰好一次 |

## 7. 文档同步清单

> 已落地（2026-12-23，由 lead 按 doc-reviewer 的审核意见统一刷新；下表的行号是刷新前的位置，内容以实际文档为准）。

| 文件 | 位置 | 改什么 |
|---|---|---|
| `docs/design/backend-contract.md` | §2 L88-96 | `bubble` 可为空数组，此时 `quote` 必须有内容；「一次用户气泡 = 一次调用」补「只 @bot + 引用」 |
| 同上 | §5 L173 | 「剔除 @bot 后正文为空且没有媒体不调用 input」→ 「正文与引用都没有内容才不调用；空白按 `trim()`（含 U+2005 等）；正文为空但引用有内容照常调用，`bubble` 为 `[]`」 |
| 同上 | §6 L198、L202-203 | 核心如何消费引用：正文为空时不加 `> `，引用原样作为用户消息 |
| `backends/README.md` | §6 L154-156 | 同合同 §5 措辞 |
| `docs/requirements/messages-and-output.md` | §1 L11、L14-16 | 忽略规则改写；引用回复补「正文为空时引用原样、不加 `> `」 |
| `docs/requirements/media.md` | §1 L11、L27 | 「纯图片 / 纯文件也是有效输入」补「只 @bot + 有内容的引用」；引用回复补 `> ` 的例外 |
| `backends/dingtalk/docs/design/dingtalk.md` | L195、L216、L543 | 「结果为空就丢弃」→ 加「且引用无内容」；测试表 |
| `backends/dingtalk/docs/design/dingtalk-env-credentials.md` | L58、L116 | 同上 |
| `backends/wechat/docs/design/wechat.md` | L241、L249、L267、L444、L751、L823、L985、L1063 | 第 7 步「正文为空则忽略」→ 「正文为空且引用无文字才忽略」；代码示例同步 |
| `backends/feishu/docs/design/feishu.md` | §11 L557；§4.4（`parseInbound` 过滤）；§4.5（引用拼装）；§13.4（过滤顺序）；§13.5（引用带图） | 测试表「只 @bot 均为空」→ 「只 @bot 无引用为空；只 @bot + 有内容的引用为输入」；§4.4 的「既没有文字也没有媒体则拒绝」→ 「且无引用」；§13.4 的过滤顺序补「正文空时先回读、空则不固定」 |
| `backends/wecom/docs/design/wecom.md` | L657、L1111 | 「只发了 @RobotA 的群消息」→ 补「且无引用」 |
| `backends/discord/docs/design/discord.md` | L554、L699 | 「只发 `<@bot>` 时不进」→ 补「无引用时」；代码示例同步 |
| `backends/qq/docs/design/qq.md` | L526 | 「只 @ 了机器人 → 不调用 input」→ 补「且无引用」 |
| `backends/whatsapp/docs/design/whatsapp.md` | L293、L716 | 第 7 步；测试表「只 @ 登录账号时不进入」→ 补「无引用时」 |
| `backends/fake-tui/docs/design/fake-tui.md` | L256、L594 | 代码示例 `if (body === '') return` 同步；测试表 |
| `backends/telegram/docs/design/telegram.md` | L205、L564 | 第 4 步「trim 后为空 → null」→ 「且引用无内容」；测试表「只发 @bot 时不进」→ 补「无引用时」，并注明「回复 bot + 正文空」现为输入 |
