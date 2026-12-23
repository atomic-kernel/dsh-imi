// 入站事件的过滤与加工（设计 §4.4、§4.5、§13.3、§13.5）。纯函数：不做网络调用，不调用核心。
//
// SDK 交给 handler 的是 header 与 event 扁平合并后的对象，这里只读其中的 message 与 sender。

import { isRecord, nonEmpty, prop } from './util.js'

/** 进输入的消息类型；卡片（interactive）与语音、视频、表情、名片、合并转发等一律忽略。 */
const SUPPORTED_TYPES: ReadonlySet<string> = new Set(['text', 'post', 'image', 'file'])

/** 一条消息里需要下载的媒体：来自 image / file 消息，或 post 的 img 节点。 */
export interface MediaRef {
  readonly kind: 'image' | 'file'
  readonly key: string
  /** 文件的显示名（file 消息的 file_name，缺省 'file'）。 */
  readonly name?: string
}

/** 消息按出现顺序切成的段：文字或媒体引用。 */
export type Seg = { readonly kind: 'text'; readonly text: string } | MediaRef

/** 一条通过过滤、可以进入后续处理的用户消息。 */
export interface Inbound {
  readonly chatId: string
  /** 话题 id；普通聊天为 null。 */
  readonly threadId: string | null
  readonly messageId: string
  /** 话题根消息 id（事件带 root_id 时）；没有为 null。 */
  readonly rootId: string | null
  /** 文字段以 \n 连接、已剔除机器人的 @ 占位符、已 trim：只供命令识别。 */
  readonly text: string
  /** 按出现顺序的段（文字段与媒体引用交错）；正文为空（只 @bot + 引用）时为空数组，此时 quoteId 非 null，是否有效由 runtime 回读引用后决定。 */
  readonly segments: readonly Seg[]
  /** 被引用消息的 id；没有引用为 null。 */
  readonly quoteId: string | null
}

export type RejectReason =
  | 'malformed'
  | 'unsupported'
  | 'not-user'
  | 'missing-ids'
  | 'not-addressed'
  | 'not-allowed'
  | 'empty'

export type ParseResult =
  | { readonly ok: true; readonly inbound: Inbound }
  | { readonly ok: false; readonly reason: RejectReason; readonly senderId: string | null }

/** content 是 JSON 字符串（或已解析的对象）；解析失败返回 undefined。 */
function parseContent(content: unknown): unknown {
  if (typeof content !== 'string') return content
  try {
    return JSON.parse(content)
  } catch {
    return undefined
  }
}

function mentionsBot(mentions: readonly unknown[], botOpenId: string): boolean {
  return mentions.some((mention) => nonEmpty(prop(prop(mention, 'id'), 'open_id')) === botOpenId)
}

/**
 * 处理正文里的 @ 占位符（飞书把 @ 写成 `@_user_N`，身份在 mentions[].key）。
 *
 * - 机器人的占位符删除（所有出现）；
 * - 其他人的占位符替换成 `@名字`，没有名字时保留原占位符；
 * - `@所有人`（key 为 `@_all` 或 mentioned_type 为 `all`）固定替换成 `@所有人`。
 *
 * 替换按占位符长度降序进行，避免 `@_user_1` 吃掉 `@_user_10` 的前缀。
 */
export function stripMentions(text: string, mentions: readonly unknown[], botOpenId: string): string {
  if (mentions.length === 0) return text
  const rules: { key: string; value: string }[] = []
  for (const mention of mentions) {
    const key = nonEmpty(prop(mention, 'key'))
    if (key === null) continue
    let value: string
    if (key === '@_all' || prop(mention, 'mentioned_type') === 'all') {
      value = '@所有人'
    } else if (nonEmpty(prop(prop(mention, 'id'), 'open_id')) === botOpenId) {
      value = ''
    } else {
      const name = nonEmpty(prop(mention, 'name'))
      value = name === null ? key : name.startsWith('@') ? name : `@${name}`
    }
    rules.push({ key, value })
  }
  rules.sort((a, b) => b.key.length - a.key.length)
  let result = text
  for (const { key, value } of rules) {
    result = result.split(key).join(value)
  }
  return result
}

/** 被引用消息的 id：优先 parent_id，否则 root_id（且不等于消息本身）。 */
function quoteIdOf(message: Record<string, unknown>, messageId: string): string | null {
  const parent = nonEmpty(message.parent_id)
  if (parent !== null) return parent
  const root = nonEmpty(message.root_id)
  return root !== null && root !== messageId ? root : null
}

/** 文字段的统一处理：剔除 @bot（mentions 为空时原样）、trim；非字符串视为空。 */
function cleanText(value: unknown, mentions: readonly unknown[], botOpenId: string): string {
  return typeof value === 'string' ? stripMentions(value, mentions, botOpenId).trim() : ''
}

/** 文字段以 \n 连接（只有媒体时为 ''）。 */
export function joinText(segments: readonly Seg[]): string {
  return segments
    .filter((seg): seg is { readonly kind: 'text'; readonly text: string } => seg.kind === 'text')
    .map((seg) => seg.text)
    .join('\n')
}

/**
 * 把一条消息的 content（JSON 字符串或已解析的对象）按出现顺序切成段；解析失败或没有内容时返回空数组。
 * 文字段剔除 @bot 并 trim；媒体只产出引用，下载在 runtime 里、全部过滤通过之后。
 */
export function contentSegments(type: string, content: unknown, mentions: readonly unknown[], botOpenId: string): Seg[] {
  const parsed = parseContent(content)
  switch (type) {
    case 'text': {
      const text = cleanText(prop(parsed, 'text'), mentions, botOpenId)
      return text === '' ? [] : [{ kind: 'text', text }]
    }
    case 'image': {
      const key = nonEmpty(prop(parsed, 'image_key'))
      return key === null ? [] : [{ kind: 'image', key }]
    }
    case 'file': {
      const key = nonEmpty(prop(parsed, 'file_key'))
      return key === null ? [] : [{ kind: 'file', key, name: nonEmpty(prop(parsed, 'file_name')) ?? 'file' }]
    }
    case 'post':
      return postSegments(parsed, mentions, botOpenId)
    default:
      return []
  }
}

/** post 的内容在事件里位于顶层；读取接口可能按语言包一层 zh_cn / en_us / ja_jp（研究 §9.2）。 */
function unwrapPost(parsed: unknown): Record<string, unknown> | null {
  if (!isRecord(parsed)) return null
  if (Array.isArray(parsed.content)) return parsed
  for (const lang of ['zh_cn', 'en_us', 'ja_jp']) {
    const wrapped = prop(parsed, lang)
    if (isRecord(wrapped) && Array.isArray(wrapped.content)) return wrapped
  }
  for (const value of Object.values(parsed)) {
    if (isRecord(value) && Array.isArray(value.content)) return value
  }
  return null
}

function textOf(node: unknown): string {
  const text = prop(node, 'text')
  return typeof text === 'string' ? text : ''
}

/**
 * 一个 post 节点贡献的文字：text / md / code_block 及未知节点取 text（code_block 不加围栏）；
 * a 有 href 时写成 `[text](href)`；at 保留 `@_user_N` 占位符，之后由 stripMentions 处理；其它节点没有 text 就跳过。
 */
function postNodeText(node: unknown, tag: unknown): string {
  if (tag === 'a') {
    const href = nonEmpty(prop(node, 'href'))
    const label = textOf(node)
    return href === null ? label : `[${label}](${href})`
  }
  if (tag === 'at') {
    const id = prop(node, 'user_id')
    return typeof id === 'string' ? id : ''
  }
  return textOf(node)
}

/**
 * 富文本（post）→ 段：标题是第一段文字；每个段落（content[] 的一项是一个节点数组）按节点顺序处理——
 * 文字类节点追加到当前文字段，img 结束当前文字段并推入一个图片引用，段结束则结束当前文字段。
 * 剔除 @bot 后为空的文字段丢弃（群里「只 @bot + 一张图」只剩图片）。
 */
function postSegments(parsed: unknown, mentions: readonly unknown[], botOpenId: string): Seg[] {
  const post = unwrapPost(parsed)
  if (post === null) return []
  const segments: Seg[] = []
  let text = ''
  const flush = (): void => {
    const cleaned = cleanText(text, mentions, botOpenId)
    text = ''
    if (cleaned !== '') segments.push({ kind: 'text', text: cleaned })
  }

  const title = cleanText(prop(post, 'title'), mentions, botOpenId)
  if (title !== '') segments.push({ kind: 'text', text: title })
  const paragraphs = Array.isArray(post.content) ? post.content : []
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue
    for (const node of paragraph) {
      const tag = prop(node, 'tag')
      if (tag === 'img') {
        flush()
        const key = nonEmpty(prop(node, 'image_key'))
        if (key !== null) segments.push({ kind: 'image', key })
        continue
      }
      text += postNodeText(node, tag)
    }
    flush()
  }
  return segments
}

const QUOTE_MAX_CHARS = 2000

/** 截到 `max` 个 UTF-16 code unit，不拆开代理对。 */
function cut(line: string, max: number): string {
  const last = line.charCodeAt(max - 1)
  const next = line.charCodeAt(max)
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
  return splitsPair ? line.slice(0, max - 1) : line.slice(0, max)
}

/** 引用文字：换行归一、去掉尾部空行、整体不超过 2000 个字符（截断处加 …）。 */
function truncateQuote(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  if (lines.length === 0) return ''

  const out: string[] = []
  let length = 0
  for (const line of lines) {
    if (length + line.length + 1 > QUOTE_MAX_CHARS) {
      const remaining = QUOTE_MAX_CHARS - length - 2
      if (remaining > 0) out.push(`${cut(line, remaining)}…`)
      else if (out.length === 0) out.push('…')
      break
    }
    out.push(line)
    length += line.length + 1
  }
  return out.join('\n')
}

/**
 * 把回读到的被引用消息（`message.get` 返回的 items[] 中的一项）变成段：文字段（在前）与媒体引用（在后）。
 * 原样返回，不加 `> `——核心给 quote 气泡自己加前缀（合同 §6）；引用不做 mention 剔除。
 * 被引用消息已撤回、类型不支持（卡片、合并转发、语音…）或没有内容时返回 null，调用方据此省略 quote。
 */
export function quoteSegments(item: unknown): readonly Seg[] | null {
  if (!isRecord(item) || item.deleted === true) return null
  const type = item.msg_type
  if (typeof type !== 'string' || !SUPPORTED_TYPES.has(type)) return null
  const body = prop(item, 'body')
  const segments = contentSegments(type, isRecord(body) ? body.content : prop(item, 'content'), [], '')
  const quote: Seg[] = []
  const text = truncateQuote(joinText(segments))
  if (text !== '') quote.push({ kind: 'text', text })
  const media = segments.filter((seg) => seg.kind !== 'text')
  if (quote.length === 0 && media.length === 0) return null
  return [...quote, ...media]
}

/**
 * 过滤一条 `im.message.receive_v1` 事件。
 *
 * 只接受用户发来的文本 / 图片 / 文件 / 富文本消息：私聊全部接受；其它聊天类型要求 mentions 里包含机器人
 * （未确认的 `chat_type` 取值按群处理）。然后按 allowedUsers 过滤，最后把 content 切成段；既没有文字、媒体也没有引用则拒绝。
 * 只 @bot 加引用（段为空但带 quoteId）也放行，是否有效由 runtime 回读引用后决定。
 *
 * @returns 通过时带一条 Inbound；否则带拒绝原因（白名单外时附发送者 open_id，便于记日志）。
 */
export function parseInbound(
  event: unknown,
  botOpenId: string,
  allowedUsers: readonly string[],
): ParseResult {
  const message = prop(event, 'message')
  const sender = prop(event, 'sender')
  if (!isRecord(message) || !isRecord(sender)) return { ok: false, reason: 'malformed', senderId: null }
  const type = message.message_type
  if (typeof type !== 'string' || !SUPPORTED_TYPES.has(type)) return { ok: false, reason: 'unsupported', senderId: null }
  if (sender.sender_type !== 'user') return { ok: false, reason: 'not-user', senderId: null }

  const senderId = nonEmpty(prop(prop(sender, 'sender_id'), 'open_id'))
  const chatId = nonEmpty(message.chat_id)
  const messageId = nonEmpty(message.message_id)
  if (senderId === null || chatId === null || messageId === null) {
    return { ok: false, reason: 'missing-ids', senderId }
  }

  const mentions = Array.isArray(message.mentions) ? message.mentions : []
  if (message.chat_type !== 'p2p' && !mentionsBot(mentions, botOpenId)) {
    return { ok: false, reason: 'not-addressed', senderId }
  }
  if (allowedUsers.length > 0 && !allowedUsers.includes(senderId)) {
    return { ok: false, reason: 'not-allowed', senderId }
  }

  const segments = contentSegments(type, message.content, mentions, botOpenId)
  const quoteId = quoteIdOf(message, messageId)
  // 既没有文字也没有媒体也没有引用：拒绝。
  if (segments.length === 0 && quoteId === null) return { ok: false, reason: 'empty', senderId }

  return {
    ok: true,
    inbound: {
      chatId,
      threadId: nonEmpty(message.thread_id),
      messageId,
      rootId: nonEmpty(message.root_id),
      text: joinText(segments),
      segments,
      quoteId,
    },
  }
}
