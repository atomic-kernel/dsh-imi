// Slack text conversions, both directions, as pure functions.
//
// Inbound: normalizeInbound turns one event_callback payload into the message
// that may enter core (or null): its text plus references to its files, which
// the runtime downloads later. Outbound: neutralizeMentions breaks Slack's
// mention control sequences so that model output cannot ping anyone. The
// runtime owns acks, dedupe, the window, downloads and delivery.

export interface Inbound {
  eventId: string
  /** Slack member id of the sender (event.user). */
  senderId: string
  /** Conversation id: half of the window identity and the send target. */
  channel: string
  /** Thread root ts; null for a top-level message. */
  threadTs: string | null
  /** True for a DM. */
  direct: boolean
  /** Decoded; in a channel the bot mention is removed; trimmed. */
  body: string
  /** The message's files in event.files order; voice and video are listed too, as their own kind. */
  files: readonly InboundFile[]
}

/** One file of a message; its kind is decided here and nothing is downloaded (docs/design/slack.md §11.3). */
export interface InboundFile {
  readonly kind: 'image' | 'file' | 'voice' | 'video'
  /** name, else title, else id, else 'file'. */
  readonly name: string
  /** Lower case; '' when Slack gave none. */
  readonly mimetype: string
  /** url_private_download, else url_private; null for external files and when Slack gave no address. */
  readonly url: string | null
}

/** Only file_share carries user text among the subtypes that are not plain messages. */
const ALLOWED_SUBTYPES: ReadonlySet<string> = new Set(['file_share'])

const FULLWIDTH_LESS_THAN = '＜'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function idString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * Decode the three HTML entities Slack uses for literal `&`, `<` and `>`.
 * `&amp;` is decoded last, which makes this a single pass: text the user
 * typed as `&lt;` arrives as `&amp;lt;` and decodes to `&lt;`, not `<`.
 */
export function decodeSlackText(text: string): string {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
}

/** Remove every `<@botId>` and `<@botId|name>` occurrence (case-insensitive). */
export function stripBotMention(text: string, botUserId: string): string {
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(`<@${escaped}(?:\\|[^>]*)?>`, 'gi'), '')
}

/**
 * Break Slack's control sequences in outbound text by turning their `<` into
 * the full-width `＜`: user mentions `<@U…>` / `<@W…>` (optionally `|name`)
 * and `<!name>` / `<!name^…>` specials such as `<!channel>` or `<!subteam^…>`.
 * Only these exact shapes are touched, so HTML and XML such as
 * `<!DOCTYPE html>` or `<!-- -->` is sent unchanged.
 */
export function neutralizeMentions(text: string): string {
  return text
    .replace(/<(?=@[UW][A-Z0-9]+(?:\|[^>]*)?>)/gu, FULLWIDTH_LESS_THAN)
    .replace(/<(?=![a-z]+(?:\^[^<>]*)?>)/gu, FULLWIDTH_LESS_THAN)
}

/**
 * The files of an event, in array order (docs/design/slack.md §11.3). The kind
 * follows the mimetype prefix only: Slack documents no subtype for clips.
 * External files keep no url: their url_private points wherever the app put
 * it and the token must not follow (research §9.2).
 */
export function fileRefsOf(value: unknown): InboundFile[] {
  if (!Array.isArray(value)) return []
  const files: InboundFile[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const mimetype = typeof item.mimetype === 'string' ? item.mimetype.toLowerCase() : ''
    const kind: InboundFile['kind'] = mimetype.startsWith('image/') ? 'image'
      : mimetype.startsWith('audio/') ? 'voice'
      : mimetype.startsWith('video/') ? 'video'
      : 'file'
    const external = item.mode === 'external' || item.is_external === true || item.filetype === 'remote'
    files.push({
      kind,
      mimetype,
      url: external ? null : idString(item.url_private_download) ?? idString(item.url_private),
      name: idString(item.name) ?? idString(item.title) ?? idString(item.id) ?? 'file',
    })
  }
  return files
}

/**
 * Normalize one event_callback payload into the message it carries, or null
 * when the event is not user input this backend handles. A message with no
 * text is input as long as it has files; a message with neither is dropped.
 *
 * @param payload - the `payload` of an events_api envelope.
 * @param botUserId - the bot's own user id, used to drop its own messages and
 *   to remove its mention from channel messages.
 */
export function normalizeInbound(payload: unknown, botUserId: string): Inbound | null {
  if (!isRecord(payload) || payload.type !== 'event_callback') return null
  const eventId = idString(payload.event_id)
  const event = payload.event
  if (eventId === null || !isRecord(event)) return null

  let direct: boolean
  if (event.type === 'app_mention') direct = false
  else if (event.type === 'message' && event.channel_type === 'im') direct = true
  else return null

  const channel = idString(event.channel)
  const senderId = idString(event.user)
  if (channel === null || senderId === null || idString(event.ts) === null) return null

  const subtype = event.subtype
  if (typeof subtype === 'string' && subtype !== '' && !ALLOWED_SUBTYPES.has(subtype)) return null
  if (idString(event.bot_id) !== null || idString(event.app_id) !== null) return null
  if (senderId === botUserId) return null

  // Mentions keep a literal `<` while a typed `<` arrives as `&lt;`, so the
  // bot mention is removed before decoding: a typed `&lt;@botId&gt;` stays text.
  const rawText = typeof event.text === 'string' ? event.text : ''
  const text = direct ? rawText : stripBotMention(rawText, botUserId)
  const body = decodeSlackText(text).trim()
  const files = fileRefsOf(event.files)
  if (body === '' && files.length === 0) return null

  return { eventId, senderId, channel, threadTs: idString(event.thread_ts), direct, body, files }
}
