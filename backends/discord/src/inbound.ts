// Discord inbound normalization (docs/design/discord.md §3.3–§3.5, §11.3, §11.5).
//
// Pure functions: shape/type/sender filtering, DM vs guild handling, the
// `@bot` decision from the `mentions` array, bot mention stripping, quote
// assembly and the attachment → media mapping. Deduplication, allowedUsers,
// window pinning, downloads and core delivery belong to runtime.ts.

/** The subset of the Gateway message object this backend reads (all optional). */
export interface DiscordMessage {
  id?: unknown
  channel_id?: unknown
  guild_id?: unknown
  type?: unknown
  author?: unknown
  webhook_id?: unknown
  content?: unknown
  mentions?: unknown
  message_reference?: unknown
  referenced_message?: unknown
  /** Attached files (research §9.1). Stickers (`sticker_items`) and `embeds` are never input and never read. */
  attachments?: unknown
  [key: string]: unknown
}


/** One entry of a message's `attachments[]` (research §9.1); only url / filename / content_type are read. */
export interface DiscordAttachment {
  url?: unknown
  filename?: unknown
  content_type?: unknown
  [key: string]: unknown
}

/**
 * A media of one message that the runtime turns into a bubble part, in `attachments[]` order:
 * images and files are downloaded; voice and video are not downloaded and a
 * line of text stands in for them.
 */
export type MediaRef =
  | { kind: 'image'; url: string; mediaType: string; name?: string }
  | { kind: 'file'; url: string; name: string }
  | { kind: 'voice' }
  | { kind: 'video' }

/** The quoted message: `text` is normalised and capped as in §3.5 (may be ''), `media` is its attachments. */
export interface Quote {
  text: string
  media: MediaRef[]
}

export interface Inbound {
  messageId: string
  /** Window identity and send target. */
  channelId: string
  senderId: string
  /** True for a DM. */
  direct: boolean
  /** Body with the bot mention removed (guild only), trimmed; used for command matching. */
  body: string
  /** The attachments to download, in `attachments[]` order. */
  media: MediaRef[]
  /** The quoted message, or null when there is none (the core quotes it with `> ` as its own bubble). */
  quote: Quote | null
}

/** Message types that carry user text: default, reply, thread starter message. */
const ACCEPTED_TYPES: ReadonlySet<unknown> = new Set([0, 19, 21])

/** Maximum quote length in UTF-16 code units (docs/design/discord.md §5.3). */
export const MAX_QUOTE_LENGTH = 1000

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A snowflake as a string; Discord sends them as strings, integers are tolerated. */
export function idString(value: unknown): string | null {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return null
}

function mentionsBot(mentions: unknown, botId: string): boolean {
  if (!Array.isArray(mentions)) return false
  return mentions.some((entry) => isRecord(entry) && idString(entry.id) === botId)
}

/** Remove every `<@botId>` / `<@!botId>` mention from a guild message body. */
export function stripBotMention(text: string, botId: string): string {
  return text.split(`<@${botId}>`).join('').split(`<@!${botId}>`).join('')
}

/** Truncate to `max` UTF-16 code units without splitting a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = max - 1
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1
  return `${text.slice(0, cut)}…`
}

/**
 * Text of a referenced message snapshot (newlines normalised, trailing blank lines dropped, capped) — the
 * core quotes it with `> ` as its own bubble (contract §6). Returns '' when the snapshot has no usable text.
 */
export function quotedText(referencedMessage: unknown): string {
  const content = isRecord(referencedMessage) ? referencedMessage.content : undefined
  if (typeof content !== 'string' || content.trim() === '') return ''
  const text = truncate(content.replace(/\r\n?/g, '\n'), MAX_QUOTE_LENGTH)
  const lines = text.split('\n')
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
  return lines.join('\n')
}

/** The media type of an attachment: lower-case, without parameters; undefined when absent or not a string. */
function mediaTypeOf(contentType: unknown): string | undefined {
  return typeof contentType === 'string' ? contentType.toLowerCase().split(';')[0]!.trim() : undefined
}

/**
 * `attachments` (anything; a non-array is empty) → media references in order
 * (docs/design/discord.md §11.3): `image/*` → image, `audio/*` / `video/*` →
 * voice / video notices, anything else (including a missing content_type) →
 * file. An entry without a usable `url` is skipped.
 */
export function mediaRefs(attachments: unknown): MediaRef[] {
  if (!Array.isArray(attachments)) return []
  const refs: MediaRef[] = []
  for (const entry of attachments) {
    if (!isRecord(entry) || typeof entry.url !== 'string' || entry.url === '') continue
    const url = entry.url
    const name = typeof entry.filename === 'string' && entry.filename !== '' ? entry.filename : undefined
    const mediaType = mediaTypeOf(entry.content_type)
    if (mediaType?.startsWith('image/')) {
      refs.push({ kind: 'image', url, ...(name === undefined ? {} : { name }), mediaType })
    } else if (mediaType?.startsWith('audio/')) {
      refs.push({ kind: 'voice' })
    } else if (mediaType?.startsWith('video/')) {
      refs.push({ kind: 'video' })
    } else {
      refs.push({ kind: 'file', url, name: name ?? 'file' })
    }
  }
  return refs
}

/**
 * A `referenced_message` snapshot (object / null / missing) → Quote | null
 * (docs/design/discord.md §11.5): both the text and the attachments count;
 * neither usable means no quote.
 */
export function quoteOf(referencedMessage: unknown): Quote | null {
  if (!isRecord(referencedMessage)) return null
  const text = quotedText(referencedMessage)
  const media = mediaRefs(referencedMessage.attachments)
  return text === '' && media.length === 0 ? null : { text, media }
}

/**
 * Normalize one MESSAGE_CREATE payload into what may enter the core: the body
 * text, the attachments to download and the quoted message. Returns null for
 * every filtered message.
 */
export function normalizeInbound(message: unknown, botId: string): Inbound | null {
  if (!isRecord(message)) return null
  const messageId = idString(message.id)
  const channelId = idString(message.channel_id)
  const author = message.author
  const senderId = isRecord(author) ? idString(author.id) : null
  if (messageId === null || channelId === null || senderId === null) return null

  if (!ACCEPTED_TYPES.has(message.type)) return null
  // Bots (including this bot and ephemeral interaction responses) and webhooks
  // are not user input.
  if ((isRecord(author) && author.bot === true) || senderId === botId) return null
  if (message.webhook_id !== undefined && message.webhook_id !== null) return null

  const direct = message.guild_id === undefined || message.guild_id === null
  if (!direct && !mentionsBot(message.mentions, botId)) return null

  if (typeof message.content !== 'string') return null
  const body = (direct ? message.content : stripBotMention(message.content, botId)).trim()
  const media = mediaRefs(message.attachments)
  const quote = quoteOf(message.referenced_message)
  // Nothing to say: stickers, embeds only, a bare @bot without a quote, an empty message.
  if (body === '' && media.length === 0 && quote === null) return null

  return {
    messageId,
    channelId,
    senderId,
    direct,
    body,
    media,
    quote,
  }
}
