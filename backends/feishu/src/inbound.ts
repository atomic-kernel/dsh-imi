// 入站事件的过滤与加工（设计 §4.4、§4.5）。纯函数：不做网络调用，不调用核心。
//
// SDK 交给 handler 的是 header 与 event 扁平合并后的对象，这里只读其中的 message 与 sender。

import { isRecord, nonEmpty, prop } from './util.js'

/** 一条通过过滤、可以进入后续处理的用户消息。 */
export interface Inbound {
  readonly chatId: string
  /** 话题 id；普通聊天为 null。 */
  readonly threadId: string | null
  readonly messageId: string
  /** 话题根消息 id（事件带 root_id 时）；没有为 null。 */
  readonly rootId: string | null
  /** 已剔除机器人的 @ 占位符、已 trim 的正文。 */
  readonly text: string
  /** 被引用消息的 id；没有引用为 null。 */
  readonly quoteId: string | null
}

export type RejectReason =
  | 'malformed'
  | 'not-text'
  | 'not-user'
  | 'missing-ids'
  | 'not-addressed'
  | 'not-allowed'
  | 'empty-text'

export type ParseResult =
  | { readonly ok: true; readonly inbound: Inbound }
  | { readonly ok: false; readonly reason: RejectReason; readonly senderId: string | null }

/** 从 content（JSON 字符串或已解析的对象）里取 text 字段；取不到返回空串。 */
function contentText(content: unknown): string {
  let parsed: unknown = content
  if (typeof content === 'string') {
    try {
      parsed = JSON.parse(content)
    } catch {
      return ''
    }
  }
  const text = prop(parsed, 'text')
  return typeof text === 'string' ? text : ''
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

/**
 * 过滤一条 `im.message.receive_v1` 事件。
 *
 * 只接受用户发来的文本消息：私聊全部接受；其它聊天类型要求 mentions 里包含机器人
 * （未确认的 `chat_type` 取值按群处理）。然后按 allowedUsers 过滤，最后取正文。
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
  if (message.message_type !== 'text') return { ok: false, reason: 'not-text', senderId: null }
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

  const text = stripMentions(contentText(message.content), mentions, botOpenId).trim()
  if (text === '') return { ok: false, reason: 'empty-text', senderId }

  return {
    ok: true,
    inbound: {
      chatId,
      threadId: nonEmpty(message.thread_id),
      messageId,
      rootId: nonEmpty(message.root_id),
      text,
      quoteId: quoteIdOf(message, messageId),
    },
  }
}

const QUOTE_MAX_CHARS = 2000

/** 截到 `max` 个 UTF-16 code unit，不拆开代理对。 */
function cut(line: string, max: number): string {
  const last = line.charCodeAt(max - 1)
  const next = line.charCodeAt(max)
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
  return splitsPair ? line.slice(0, max - 1) : line.slice(0, max)
}

/**
 * 把回读到的被引用消息（`message.get` 返回的 items[] 中的一项）变成引用块：
 * 每行以 `> ` 开头，整体不超过 2000 个字符，末尾带一个换行。
 * 被引用消息不是文本或没有文字时返回空串（调用方据此省略引用块）。
 */
export function quoteBlock(item: unknown): string {
  const body = prop(item, 'body')
  const raw = contentText(isRecord(body) ? body.content : prop(item, 'content'))
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop()
  if (lines.length === 0) return ''

  const out: string[] = []
  let length = 0
  for (const line of lines) {
    const rendered = `> ${line}`
    if (length + rendered.length + 1 > QUOTE_MAX_CHARS) {
      const remaining = QUOTE_MAX_CHARS - length - 4
      if (remaining > 0) out.push(`> ${cut(line, remaining)}…`)
      else if (out.length === 0) out.push('> …')
      break
    }
    out.push(rendered)
    length += rendered.length + 1
  }
  return `${out.join('\n')}\n`
}
