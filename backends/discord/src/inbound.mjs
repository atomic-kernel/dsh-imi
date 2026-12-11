// Discord inbound normalization.
//
// Pure functions: shape/type/sender/webhook filtering, DM vs guild handling,
// real-mention detection, bot mention stripping, body cleaning and quote
// assembly. The runtime owns dedupe, output point and core delivery.

export const DEFAULT_MAX_QUOTE_CHARS = 1000

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function idString(value) {
  return nonEmptyString(value)
}

function typeOf(message) {
  return Number.isInteger(message?.type) ? message.type : null
}

/** Remove every `<@botId>` / `<@!botId>` mention from a guild message body. */
export function stripBotMention(text, botId) {
  if (typeof text !== 'string' || !text) return ''
  const bot = idString(botId)
  if (!bot) return text
  return text
    .split(`<@${bot}>`).join('')
    .split(`<@!${bot}>`).join('')
}

/** Pull a usable quote snapshot from `referenced_message`; never fetch it. */
export function extractQuoteContent(message) {
  const referenced = message?.referenced_message
  if (!referenced || typeof referenced !== 'object' || Array.isArray(referenced)) return ''
  const currentChannel = idString(message?.channel_id)
  const referencedChannel = idString(referenced.channel_id)
  if (currentChannel && referencedChannel && referencedChannel !== currentChannel) return ''
  return typeof referenced.content === 'string' ? referenced.content : ''
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Surrogate-safe truncation to `maxChars` UTF-16 code units. */
export function truncateText(text, maxChars) {
  if (typeof text !== 'string') return text
  if (!Number.isInteger(maxChars) || maxChars <= 0 || text.length <= maxChars) return text
  let cut = Math.max(0, maxChars - 1)
  if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1)) && isLowSurrogate(text.charCodeAt(cut))) {
    cut -= 1
  }
  return `${text.slice(0, cut)}…`
}

/**
 * Build a quoted block, one "> " line per source line, ending in a newline.
 * Returns '' when the quote has no usable text.
 */
export function buildQuote(content, { maxChars = DEFAULT_MAX_QUOTE_CHARS } = {}) {
  if (typeof content !== 'string' || !content.trim()) return ''
  const text = truncateText(content.replace(/\r\n?/g, '\n'), maxChars)
  const lines = text.split('\n')
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  if (lines.length === 0) return ''
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

/**
 * Normalize one MESSAGE_CREATE payload into the single text bubble that may
 * enter core. Returns null for every filtered message.
 */
export function normalizeInbound(message, { botId, allowedUsers = [] } = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null

  const messageId = idString(message.id)
  const channelId = idString(message.channel_id)
  const author = message.author
  const senderId = idString(author?.id)
  if (!messageId || !channelId || !senderId) return null

  const type = typeOf(message)
  if (type !== 0 && type !== 19) return null

  const bot = idString(botId)
  if (!bot) return null
  if (author?.bot === true) return null
  if (senderId === bot) return null
  if (idString(message.webhook_id)) return null

  const guildId = idString(message.guild_id)
  const direct = guildId === null
  if (direct) {
    const channelType = message.channel_type
    if (channelType !== undefined && channelType !== null && Number(channelType) !== 1) {
      return null // Group DM (3) and other non-DM channel types are ignored.
    }
  } else {
    const mentions = Array.isArray(message.mentions) ? message.mentions : []
    if (!mentions.some((mention) => idString(mention?.id) === bot)) return null
  }

  if (Array.isArray(allowedUsers) && allowedUsers.length > 0
    && !allowedUsers.includes(senderId)) {
    return null
  }

  if (typeof message.content !== 'string') return null
  const body = (direct ? message.content : stripBotMention(message.content, bot)).trim()
  if (!body) return null

  const quote = buildQuote(extractQuoteContent(message))
  return {
    messageId,
    channelId,
    senderId,
    direct,
    body, // @-stripped, trimmed body before quote assembly (command matching)
    text: `${quote}${body}`,
  }
}
