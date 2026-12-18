// WeCom inbound normalization as pure functions: one frame becomes "ignore",
// "command" or "input"; the bot mention is stripped from group text and the
// quote block is assembled (design §3.3–§3.5). No I/O, no state.

export type ChatType = 'single' | 'group'

/** A conversation. Single chat: the sender's userid; group: the chatid. */
export interface Target {
  chatId: string
  chatType: ChatType
}

export type IgnoreReason = 'unsupported' | 'bot' | 'missing-fields' | 'not-allowed'

export type Parsed =
  | { kind: 'ignore'; reason: IgnoreReason; senderId?: string }
  | { kind: 'command'; target: Target }
  | { kind: 'input'; target: Target; senderId: string; text: string }

/** The only command this backend owns (backends/README.md §4). */
const SET_WINDOW_HERE = '/set-window-here'
/** Longest quote block, in UTF-16 code units. */
const MAX_QUOTE_UNITS = 2000

const CALLBACK_CMD = 'aibot_msg_callback'

function ignore(reason: IgnoreReason, senderId?: string): Parsed {
  return senderId === undefined ? { kind: 'ignore', reason } : { kind: 'ignore', reason, senderId }
}

function bodyOf(frame: unknown): Record<string, unknown> | null {
  if (typeof frame !== 'object' || frame === null) return null
  const { cmd, body } = frame as { cmd?: unknown; body?: unknown }
  if (cmd !== CALLBACK_CMD || typeof body !== 'object' || body === null || Array.isArray(body)) return null
  return body as Record<string, unknown>
}

/** The string field `key` of `value`, or null when it is missing or not a string. */
function stringField(value: unknown, key: string): string | null {
  const field = (value as Record<string, unknown> | null | undefined)?.[key]
  return typeof field === 'string' ? field : null
}

/** Text of a message or quote body: the `text` content, or the text items of `mixed` joined with newlines. */
export function extractText(source: unknown): string | null {
  if (typeof source !== 'object' || source === null) return null
  const body = source as Record<string, unknown>
  if (body.msgtype === 'text') return stringField(body.text, 'content')
  if (body.msgtype === 'mixed') {
    const items = (body.mixed as { msg_item?: unknown } | undefined)?.msg_item
    if (!Array.isArray(items)) return null
    const parts: string[] = []
    for (const item of items) {
      if (typeof item === 'object' && item !== null && (item as { msgtype?: unknown }).msgtype === 'text') {
        const text = stringField(item.text, 'content')
        if (text !== null) parts.push(text)
      }
    }
    return parts.length > 0 ? parts.join('\n') : null
  }
  return null
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Remove the bot's own mention from group text; other users' `@` stay.
 * With `botName` set, every `@botName` is removed, except where a letter or a
 * digit follows directly (`@RobotA` is not `@Robot` when botName is `Robot`).
 * Without a hit the leading `@word` is removed instead.
 */
export function stripBotMention(text: string, botName: string | null): string {
  if (botName !== null) {
    const mention = new RegExp(`@${escapeRegExp(botName)}(?![\\p{L}\\p{N}])`, 'gu')
    const stripped = text.replace(mention, '')
    if (stripped !== text) return stripped
  }
  return text.replace(/^\s*@\S+\s*/u, '')
}

/** Cut at `max` code units without splitting a surrogate pair. */
function truncate(text: string, max: number): string {
  let end = Math.min(max, text.length)
  const last = text.charCodeAt(end - 1)
  if (end > 0 && end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end)
}

/** `> ` quote block ending with a newline, or '' when the quote has no usable text. */
export function buildQuote(quote: unknown): string {
  const raw = extractText(quote)
  if (raw === null) return ''
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop()
  if (lines.length === 0) return ''
  const text = lines.join('\n')
  const clipped = text.length > MAX_QUOTE_UNITS ? `${truncate(text, MAX_QUOTE_UNITS)}…` : text
  // Blank lines become "> " too, so every line of the block starts with "> ".
  return `${clipped.split('\n').map((line) => `> ${line}`).join('\n')}\n`
}

export function sameTarget(a: Target, b: Target): boolean {
  return a.chatType === b.chatType && a.chatId === b.chatId
}

/**
 * Classify one `aibot_msg_callback` frame (design §3.3). `frame` is `unknown`
 * on purpose: the shape is checked here, so this file depends on nothing else.
 */
export function parseInbound(frame: unknown, allowedUsers: readonly string[], botName: string | null): Parsed {
  const body = bodyOf(frame)
  if (body === null) return ignore('unsupported')
  // Present only on messages that do not come from an ordinary user.
  if (body.compat_info !== undefined && body.compat_info !== null) return ignore('unsupported')

  const chatType = body.chattype
  if (chatType !== 'single' && chatType !== 'group') return ignore('unsupported')

  const senderId = stringField(body.from, 'userid') ?? ''
  // Defensive: the bot's own messages, should the platform ever push them back.
  if (senderId !== '' && senderId === body.aibotid) return ignore('bot')
  if (senderId === '') return ignore('missing-fields')

  let chatId = senderId
  if (chatType === 'group') {
    chatId = typeof body.chatid === 'string' ? body.chatid : ''
    if (chatId === '') return ignore('missing-fields', senderId)
  }
  const target: Target = { chatId, chatType }

  if (allowedUsers.length > 0 && !allowedUsers.includes(senderId)) return ignore('not-allowed', senderId)

  const raw = extractText(body)
  if (raw === null) return ignore('unsupported', senderId)

  // Group text carries the bot mention; DM text is not treated as a mention.
  const text = (chatType === 'group' ? stripBotMention(raw, botName) : raw).trim()
  if (text === '') return ignore('unsupported', senderId)
  if (text === SET_WINDOW_HERE) return { kind: 'command', target }
  return { kind: 'input', target, senderId, text: `${buildQuote(body.quote)}${text}` }
}
