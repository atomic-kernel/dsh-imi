// Telegram inbound normalization.
//
// Pure functions: update filtering, addressed detection (entities only, never
// a literal "@bot" in the body), body cleaning, quote assembly and forum-topic
// extraction. The runtime owns dedupe, window pinning and core delivery.

export const DEFAULT_MAX_QUOTE_CHARS = 2000

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value : null
}

function idString(value) {
  if (typeof value === 'string') return value.trim() ? value.trim() : null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** update_id as a safe integer, or null when malformed. */
export function updateIdOf(update) {
  return Number.isSafeInteger(update?.update_id) ? update.update_id : null
}

function entityPairs(message) {
  const pairs = []
  if (typeof message?.text === 'string' && Array.isArray(message.entities)) {
    pairs.push([message.text, message.entities])
  }
  if (typeof message?.caption === 'string' && Array.isArray(message.caption_entities)) {
    pairs.push([message.caption, message.caption_entities])
  }
  return pairs
}

function coveredEntityText(text, entity) {
  if (!entity || typeof entity !== 'object') return null
  if (!Number.isInteger(entity.offset) || !Number.isInteger(entity.length)) return null
  if (entity.offset < 0 || entity.length < 0) return null
  return text.slice(entity.offset, entity.offset + entity.length)
}

/**
 * Group messages are addressed only by real platform metadata: a mention of
 * this bot, a text_mention whose user id is this bot, a `/cmd@username`
 * bot_command, or a reply to one of the bot's messages. A literal "@bot" in
 * the body never counts.
 */
export function isAddressed(message, { botId, username } = {}) {
  const chatType = message?.chat?.type
  if (chatType === 'private') return true
  if (chatType !== 'group' && chatType !== 'supergroup') return false

  const bot = idString(botId)
  const usernameLower = nonEmptyString(username)?.toLowerCase() ?? null

  for (const [text, entities] of entityPairs(message)) {
    for (const entity of entities) {
      const covered = coveredEntityText(text, entity)
      if (covered === null) continue
      if (entity.type === 'mention' && usernameLower) {
        if (covered.toLowerCase() === `@${usernameLower}`) return true
      } else if (entity.type === 'text_mention') {
        if (bot && idString(entity.user?.id) === bot) return true
      } else if (entity.type === 'bot_command' && usernameLower) {
        const lower = covered.toLowerCase()
        if (lower.startsWith('/') && lower.endsWith(`@${usernameLower}`)) return true
      }
    }
  }

  return bot !== null && idString(message?.reply_to_message?.from?.id) === bot
}

function isUsernameBoundary(character) {
  return character === undefined || !/[a-z0-9_]/i.test(character)
}

// `/cmd@bot` is a command addressed to the bot: the mention is glued to the
// command name and must still be stripped even though the preceding character
// is a command-name letter rather than a boundary.
function isCommandSuffix(text, index) {
  let start = index - 1
  while (start >= 0 && !/\s/.test(text[start])) start -= 1
  start += 1
  return start < index && text[start] === '/'
}

/** Remove every `@username` occurrence with word boundaries around it. */
export function stripBotMention(text, username) {
  if (typeof text !== 'string' || text === '') return ''
  const name = nonEmptyString(username)
  if (!name) return text
  const target = `@${name.toLowerCase()}`
  let out = ''
  let index = 0
  while (index < text.length) {
    if (text[index] === '@') {
      const candidate = text.slice(index, index + target.length)
      if (candidate.length === target.length
        && candidate.toLowerCase() === target
        && (isUsernameBoundary(text[index - 1]) || isCommandSuffix(text, index))
        && isUsernameBoundary(text[index + target.length])) {
        index += target.length
        continue
      }
    }
    out += text[index]
    index += 1
  }
  return out
}

function messageText(message) {
  if (typeof message?.text === 'string') return message.text
  if (typeof message?.caption === 'string') return message.caption
  return ''
}

/** Best available quoted snapshot: reply_to_message, external_reply, quote. */
export function extractQuoteText(message) {
  for (const candidate of [message?.reply_to_message, message?.external_reply]) {
    if (!candidate || typeof candidate !== 'object') continue
    const text = nonEmptyString(candidate.text) ?? nonEmptyString(candidate.caption)
    if (text) return text
  }
  const quote = message?.quote
  if (quote && typeof quote === 'object') {
    const text = nonEmptyString(quote.text)
    if (text) return text
  }
  return ''
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

function truncate(text, maxChars) {
  if (!Number.isInteger(maxChars) || maxChars <= 0 || text.length <= maxChars) return text
  let cut = maxChars - 1
  if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1)) && isLowSurrogate(text.charCodeAt(cut))) {
    cut -= 1
  }
  return `${text.slice(0, cut)}…`
}

/**
 * Build a quoted block (one "> " line per source line) ending in a newline.
 * Returns '' when the reference has no usable text.
 */
export function buildQuote(message, { maxChars = DEFAULT_MAX_QUOTE_CHARS } = {}) {
  const raw = extractQuoteText(message)
  if (!raw) return ''
  const text = truncate(raw.replace(/\r\n?/g, '\n'), maxChars)
  const lines = text.split('\n')
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  if (lines.length === 0) return ''
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

/**
 * Normalize one update into the single text bubble that may enter core.
 * Returns null for every filtered update (wrong type/chat/sender, unaddressed
 * group message, empty body after mention stripping, bot senders...).
 *
 * The mention-stripped, trimmed `body` is returned separately from the
 * platform `quote` block: the backend-owned /set-window-here command must be
 * matched on the body before quote assembly (backend contract §15), so the
 * runtime composes `${quote}${body}` only for input().
 */
export function normalizeInbound(update, { botId, username } = {}) {
  const updateId = updateIdOf(update)
  if (updateId === null) return null
  const message = update?.message
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null

  const chatType = message.chat?.type
  if (chatType !== 'private' && chatType !== 'group' && chatType !== 'supergroup') return null
  const chatId = message.chat?.id
  if (chatId === undefined || chatId === null || chatId === '') return null

  const from = message.from
  if (!from || typeof from !== 'object' || from.is_bot === true) return null
  const senderId = idString(from.id)
  if (!senderId) return null
  const bot = idString(botId)
  if (bot !== null && senderId === bot) return null

  const direct = chatType === 'private'
  if (!direct && !isAddressed(message, { botId: bot, username })) return null

  let body = messageText(message)
  if (!direct) body = stripBotMention(body, username)
  body = body.trim()
  if (!body) return null

  const lastMessageId = Number.isSafeInteger(message.message_id) ? message.message_id : null
  const messageThreadId = Number.isSafeInteger(message.message_thread_id)
    ? message.message_thread_id
    : null
  return {
    updateId,
    body,
    quote: buildQuote(message),
    chatId,
    chatType,
    messageThreadId,
    lastMessageId,
    senderId,
  }
}
