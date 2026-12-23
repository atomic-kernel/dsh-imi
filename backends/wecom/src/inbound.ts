// WeCom inbound normalization as pure functions: one frame becomes "ignore",
// "command" or "input"; the bot mention is stripped from group text, the quote
// is split into its text and its media, and the download's file name is parsed
// from `Content-Disposition` (design §3.3–§3.5, §11.3, §11.4). No I/O, no state.

export type ChatType = 'single' | 'group'

/** A conversation. Single chat: the sender's userid; group: the chatid. */
export interface Target {
  chatId: string
  chatType: ChatType
}

export type IgnoreReason = 'unsupported' | 'bot' | 'missing-fields' | 'not-allowed'

/** An image or file the platform offers for download; `url` / `aesKey` are null when unusable (the runtime leaves a placeholder). */
export interface MediaRef {
  kind: 'image' | 'file'
  /** The download URL; null unless it is an `https:` URL. */
  url: string | null
  /** The callback's `aeskey` (Base64) as given; decoded in crypto.ts. */
  aesKey: string | null
}

/** The quoted message: its text normalised and clipped (§3.5), plus its images and files. */
export interface Quote {
  text: string
  media: MediaRef[]
}

export type Parsed =
  | { kind: 'ignore'; reason: IgnoreReason; senderId?: string }
  | { kind: 'command'; target: Target }
  | { kind: 'input'; target: Target; senderId: string; text: string; media: MediaRef[]; quote: Quote | null }

/** The only command this backend owns (backends/README.md §4). */
const SET_WINDOW_HERE = '/set-window-here'
/** Longest quote text, in UTF-16 code units. */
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Text of a message or quote body: the `text` content, the text items of `mixed` joined with newlines, or the `voice` transcript. */
export function extractText(source: unknown): string | null {
  if (!isRecord(source)) return null
  if (source.msgtype === 'text') return stringField(source.text, 'content')
  if (source.msgtype === 'voice') return stringField(source.voice, 'content')
  if (source.msgtype === 'mixed') {
    const items = (source.mixed as { msg_item?: unknown } | undefined)?.msg_item
    if (!Array.isArray(items)) return null
    const parts: string[] = []
    for (const item of items) {
      if (isRecord(item) && item.msgtype === 'text') {
        const text = stringField(item.text, 'content')
        if (text !== null) parts.push(text)
      }
    }
    return parts.length > 0 ? parts.join('\n') : null
  }
  return null
}

/** `value` when it is an `https:` URL, else null. The platform's presigned COS links are the only source (research §9.1). */
function httpsOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    return new URL(value).protocol === 'https:' ? value : null
  } catch {
    return null
  }
}

function mediaRefOf(kind: MediaRef['kind'], content: unknown): MediaRef {
  return { kind, url: httpsOf(isRecord(content) ? content.url : undefined), aesKey: stringField(content, 'aeskey') }
}

/** The images and files of a message or quote body, in order: an `image` message, the image items of `mixed`, a `file` message. */
export function mediaRefs(source: unknown): MediaRef[] {
  if (!isRecord(source)) return []
  if (source.msgtype === 'image') return [mediaRefOf('image', source.image)]
  if (source.msgtype === 'file') return [mediaRefOf('file', source.file)]
  if (source.msgtype === 'mixed') {
    const items = (source.mixed as { msg_item?: unknown } | undefined)?.msg_item
    if (!Array.isArray(items)) return []
    return items.filter((item) => isRecord(item) && item.msgtype === 'image').map((item) => mediaRefOf('image', (item as { image?: unknown }).image))
  }
  return []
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

/** Text of the quoted message (newlines normalised, trailing blank lines dropped, clipped), or '' when the quote has no usable text.
 *  Returned raw: the core quotes it with `> ` as its own bubble (contract §6). */
export function quotedText(quote: unknown): string {
  const raw = extractText(quote)
  if (raw === null) return ''
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop()
  if (lines.length === 0) return ''
  const text = lines.join('\n')
  return text.length > MAX_QUOTE_UNITS ? `${truncate(text, MAX_QUOTE_UNITS)}…` : text
}

/** The quoted message as the core gets it (contract §6); null when it has neither text nor media. */
export function quoteOf(quote: unknown): Quote | null {
  if (!isRecord(quote)) return null
  const text = quotedText(quote)
  const media = mediaRefs(quote)
  return text === '' && media.length === 0 ? null : { text, media }
}

function decodeName(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value // a literal "%" in a name is not an escape
  }
}

/** The file name of a download response's `Content-Disposition`: `filename*=UTF-8''…` first, then `filename="…"`; undefined without one. */
export function contentDispositionName(header: string | null): string | undefined {
  if (header === null) return undefined
  const extended = /filename\*\s*=\s*UTF-8''([^;]*)/i.exec(header)
  if (extended !== null) return decodeName(extended[1].trim()) || undefined
  const plain = /filename\s*=\s*"?([^";]*)"?/i.exec(header)
  return plain === null ? undefined : decodeName(plain[1].trim()) || undefined
}

export function sameTarget(a: Target, b: Target): boolean {
  return a.chatType === b.chatType && a.chatId === b.chatId
}

/**
 * Classify one `aibot_msg_callback` frame (design §3.3, §11.3). `frame` is
 * `unknown` on purpose: the shape is checked here, so this file depends on
 * nothing else. A message without text and without media (video, stream,
 * unknown types) and without a quote is ignored; with any of them it is input.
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
  const media = mediaRefs(body)
  // Group text carries the bot mention; DM text is not treated as a mention.
  const text = (chatType === 'group' ? stripBotMention(raw ?? '', botName) : raw ?? '').trim()
  const quote = quoteOf(body.quote)
  if (text === '' && media.length === 0 && quote === null) return ignore('unsupported', senderId)
  if (text === SET_WINDOW_HERE) return { kind: 'command', target } // its media is never downloaded
  return { kind: 'input', target, senderId, text, media, quote }
}
