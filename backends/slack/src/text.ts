// Slack text conversions, both directions, as pure functions.
//
// Inbound: normalizeInbound turns one event_callback payload into the single
// text bubble that may enter core (or null). Outbound: neutralizeMentions
// breaks Slack's mention control sequences so that model output cannot ping
// anyone. The runtime owns acks, dedupe, the window and delivery.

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
 * Normalize one event_callback payload into the text bubble it carries, or
 * null when the event is not user input this backend handles.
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
  if (body === '') return null

  return { eventId, senderId, channel, threadTs: idString(event.thread_ts), direct, body }
}
