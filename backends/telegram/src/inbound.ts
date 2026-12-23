// Telegram inbound normalization (docs/design/telegram.md §3.2–§3.6, §11.3).
//
// Pure functions: one platform update becomes at most one inbound bubble, or
// null when the update must not reach the core. Addressing is decided from
// platform metadata (entities, reply target), never from a literal "@bot" in
// the body. The runtime owns window pinning and delivery to the core.

import type { TelegramEntity, TelegramMediaHost, TelegramMessage, TelegramPhotoSize, TelegramUpdate, TelegramUser } from './api.js'

export type ChatType = 'private' | 'group' | 'supergroup'

/** One media item of a message that has to be downloaded before it can enter a bubble. */
export interface MediaRef {
  kind: 'image' | 'file'
  fileId: string
  name?: string
  mediaType?: string
  /** Platform-declared size in bytes when known: a file over the download limit is refused without a getFile call. */
  size?: number
}

/** Where replies go: a chat, plus the forum topic when the message came from one. */
export interface Target {
  chatId: number
  chatType: ChatType
  threadId: number | null
}

export interface Inbound {
  /** Body with the bot's mentions removed (groups only), trimmed. */
  body: string
  /** Media of this message, to download after every filter has passed. */
  media: MediaRef[]
  /** Text of the quoted message, as the core expects a quote bubble's text (no "> " prefix); '' when there is none. */
  quote: string
  /** Media of the quoted message, downloaded into the quote bubble. */
  quoteMedia: MediaRef[]
  target: Target
  senderId: string
  /** The message was sent on behalf of a chat (anonymous admin, linked channel), not a user. */
  senderIsChat: boolean
  /** null when the platform did not provide a usable message id. */
  messageId: number | null
}

/** A quote longer than this many UTF-16 code units is truncated. */
const QUOTE_MAX = 2000
const CHAT_TYPES: readonly ChatType[] = ['private', 'group', 'supergroup']

function chatTypeOf(type: unknown): ChatType | null {
  return CHAT_TYPES.find((known) => known === type) ?? null
}

/** Text and entity pairs of a message: the body, then the media caption. */
function entityPairs(message: TelegramMessage): Array<[string, TelegramEntity[]]> {
  const pairs: Array<[string, TelegramEntity[]]> = []
  if (typeof message.text === 'string') pairs.push([message.text, message.entities ?? []])
  if (typeof message.caption === 'string') pairs.push([message.caption, message.caption_entities ?? []])
  return pairs
}

/** The text an entity covers, or null when its offset/length are unusable. */
function coveredText(text: string, entity: TelegramEntity): string | null {
  const start = entity?.offset
  const end = start + entity?.length
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > text.length) return null
  return text.slice(start, end)
}

/** Whether an entity points at this bot (docs/design/telegram.md §3.3). */
function pointsAtBot(entity: TelegramEntity, text: string, me: TelegramUser): boolean {
  const covered = coveredText(text, entity)
  if (covered === null) return false
  const mention = `@${me.username!.toLowerCase()}`
  const lower = covered.toLowerCase()
  if (entity.type === 'mention') return lower === mention
  if (entity.type === 'text_mention') return entity.user?.id === me.id
  return entity.type === 'bot_command' && lower.startsWith('/') && lower.endsWith(mention)
}

/**
 * A group message is addressed to the bot when an entity mentions it or when
 * it replies to a message the bot sent. Private chats are always addressed.
 */
export function isAddressed(message: TelegramMessage, me: TelegramUser): boolean {
  for (const [text, entities] of entityPairs(message)) {
    if (entities.some((entity) => pointsAtBot(entity, text, me))) return true
  }
  return message.reply_to_message?.from?.id === me.id
}

/**
 * Remove the bot's own mentions from a group message; everything else stays
 * as is. A `/command@bot` keeps its command name and loses only the suffix.
 */
export function stripBotMentions(text: string, entities: TelegramEntity[], me: TelegramUser): string {
  const spans: Array<{ start: number; end: number }> = []
  for (const entity of entities) {
    if (!pointsAtBot(entity, text, me)) continue
    const end = entity.offset + entity.length
    spans.push(entity.type === 'bot_command' ? { start: end - me.username!.length - 1, end } : { start: entity.offset, end })
  }
  spans.sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = 0
  for (const span of spans) {
    if (span.start < cursor) continue // overlapping spans: the earlier removal wins
    out += text.slice(cursor, span.start)
    cursor = span.end
  }
  return out + text.slice(cursor)
}

/** The forum topic a message belongs to, or null outside topics (§3.5). */
export function threadIdOf(message: TelegramMessage): number | null {
  const id = message.message_thread_id
  return message.is_topic_message === true && typeof id === 'number' && Number.isSafeInteger(id) ? id : null
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Photos are compared by file size, falling back to pixel count when the platform omits it. */
function weightOf(photo: TelegramPhotoSize): number {
  return typeof photo.file_size === 'number' ? photo.file_size : (photo.width ?? 0) * (photo.height ?? 0)
}

/**
 * The media a message carries, judged by field shape alone: one photo (the
 * largest size) or one document. Animations also set `document`, so they are
 * checked first and never count as a file; voice, video, stickers and the rest
 * yield no media. A document whose MIME type is an image becomes an image.
 */
export function mediaOf(message: TelegramMediaHost | undefined): MediaRef[] {
  if (message === undefined || message.animation !== undefined) return []
  const photo = Array.isArray(message.photo) ? message.photo.filter((size) => typeof size?.file_id === 'string') : []
  if (photo.length > 0) {
    const largest = photo.reduce((best, size) => (weightOf(size) > weightOf(best) ? size : best))
    return [
      { kind: 'image', fileId: largest.file_id, mediaType: 'image/jpeg', ...(typeof largest.file_size === 'number' ? { size: largest.file_size } : {}) },
    ]
  }
  const document = message.document
  if (typeof document?.file_id !== 'string') return []
  const name = document.file_name ?? document.file_unique_id
  const named = name === undefined ? {} : { name }
  const sized = typeof document.file_size === 'number' ? { size: document.file_size } : {}
  if (typeof document.mime_type === 'string' && document.mime_type.toLowerCase().startsWith('image/')) {
    return [{ kind: 'image', fileId: document.file_id, ...named, mediaType: document.mime_type, ...sized }]
  }
  return [{ kind: 'file', fileId: document.file_id, ...named, ...sized }]
}

/** Truncate to `max` UTF-16 code units without splitting a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = max - 1
  const before = text.charCodeAt(cut - 1)
  const after = text.charCodeAt(cut)
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
  return `${text.slice(0, splitsPair ? cut - 1 : cut)}…`
}

/**
 * Text of the message a reply refers to (newline-normalised, trailing blank
 * lines dropped, capped at QUOTE_MAX). The core quotes it with "> " itself;
 * '' when the referenced message has no usable text.
 */
export function quotedText(message: TelegramMessage): string {
  const raw = [
    message.reply_to_message?.text,
    message.reply_to_message?.caption,
    message.external_reply?.text,
    message.external_reply?.caption,
    message.quote?.text,
  ].find(nonEmpty)
  if (raw === undefined) return ''
  const lines = truncate(raw.replace(/\r\n?/g, '\n'), QUOTE_MAX).split('\n')
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
  return lines.join('\n')
}

/**
 * Normalize one update into the bubble that may enter the core, or null when
 * it must be dropped: not a message, an unsupported chat, a bot sender, an
 * unaddressed group message, or neither text (once the bot's mentions are
 * removed) nor media nor a quote.
 */
export function normalizeInbound(update: TelegramUpdate, me: TelegramUser): Inbound | null {
  const message = update?.message
  if (message === undefined || typeof message !== 'object') return null

  const chatType = chatTypeOf(message.chat?.type)
  const chatId = message.chat?.id
  if (chatType === null || !Number.isSafeInteger(chatId)) return null

  const fromId = message.from?.id
  if (message.from === undefined || message.from.is_bot === true || !Number.isSafeInteger(fromId) || fromId === me.id) {
    return null
  }
  const group = chatType !== 'private'
  if (group && !isAddressed(message, me)) return null

  // The body is the text, or the caption of a media message.
  const text = typeof message.text === 'string' ? message.text : message.caption
  const entities = typeof message.text === 'string' ? message.entities : message.caption_entities
  const body = (group && typeof text === 'string' ? stripBotMentions(text, entities ?? [], me) : text ?? '').trim()
  const media = mediaOf(message)
  const quoted = message.reply_to_message ?? message.external_reply
  const quote = quotedText(message)
  const quoteMedia = mediaOf(quoted)
  if (body === '' && media.length === 0 && quote === '' && quoteMedia.length === 0) return null

  return {
    body,
    media,
    quote,
    quoteMedia,
    target: { chatId, chatType, threadId: threadIdOf(message) },
    senderId: String(fromId),
    senderIsChat: message.sender_chat !== undefined && message.sender_chat !== null,
    messageId: Number.isSafeInteger(message.message_id) ? message.message_id : null,
  }
}
