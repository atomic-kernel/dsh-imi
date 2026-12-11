// Slack inbound normalization.
//
// Pure functions: event filtering, DM/app_mention classification, HTML entity
// decoding, bot mention stripping (group only), and output-point extraction.
// The runtime owns envelope ack, dedupe, output state and core delivery.

const ALLOWED_SUBTYPES = new Set(['file_share', 'thread_broadcast'])

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Decode the three HTML entities Slack escapes in event text. */
export function decodeSlackText(value) {
  if (typeof value !== 'string') return ''
  // `&amp;` is last so `&amp;lt;` becomes the literal "&lt;", not "<".
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

/** Remove every `<@BOTID>` / `<@BOTID|name>` occurrence (case-insensitive). */
export function stripBotMention(value, botUserId) {
  if (typeof value !== 'string' || value === '') return ''
  if (typeof botUserId !== 'string' || !botUserId.trim()) return value
  const pattern = new RegExp(`<@${escapeRegExp(botUserId.trim())}(?:\\|[^>]*)?>`, 'gi')
  return value.replace(pattern, '')
}

/**
 * Normalize one event_callback payload into the single text bubble that may
 * enter core. Returns null for every filtered event.
 */
export function normalizeInbound(payload, { botUserId, allowedUsers = [] } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  if (payload.type !== 'event_callback') return null

  const eventId = nonEmptyString(payload.event_id)
  const event = payload.event
  if (!eventId || !event || typeof event !== 'object' || Array.isArray(event)) return null

  const channelId = nonEmptyString(event.channel)
  const senderId = nonEmptyString(event.user)
  const ts = nonEmptyString(event.ts)
  if (!channelId || !senderId || !ts) return null

  let direct
  if (event.type === 'app_mention') direct = false
  else if (event.type === 'message' && event.channel_type === 'im') direct = true
  else return null

  const subtype = nonEmptyString(event.subtype)
  if (subtype && !ALLOWED_SUBTYPES.has(subtype)) return null
  if (nonEmptyString(event.bot_id) || nonEmptyString(event.app_id)) return null

  const bot = nonEmptyString(botUserId)
  if (bot && senderId.toUpperCase() === bot.toUpperCase()) return null

  const allowed = Array.isArray(allowedUsers) ? allowedUsers : []
  if (allowed.length > 0) {
    const upper = senderId.toUpperCase()
    if (!allowed.some((entry) => String(entry).toUpperCase() === upper)) return null
  }

  const rawText = typeof event.text === 'string' ? event.text : ''
  const decoded = decodeSlackText(rawText)
  const cleaned = direct ? decoded : stripBotMention(decoded, bot ?? '')
  const text = cleaned.trim()
  if (!text) return null

  const thread = nonEmptyString(event.thread_ts)
  return {
    eventId,
    senderId,
    channelId,
    threadTs: direct ? thread : thread ?? ts,
    text,
    direct,
  }
}
