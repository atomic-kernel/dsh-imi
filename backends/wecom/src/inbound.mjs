// WeCom inbound pure helpers: frame validation, text extraction, group mention
// stripping, quote assembly, sender allowlist and the in-memory msgid LRU.
//
// A group callback is assumed to be delivered by WeCom only when the bot was
// mentioned; the frame has no structured mention list. The backend therefore
// strips one leading "@..." token as a heuristic and does not try to detect
// mentions in the body. See design.md §6.4.

export const MAX_SEEN_IDS = 1000

function nonEmptyString(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

export function bodyOf(frame) {
  const body = frame?.body
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null
}

/** Non-empty body.msgid, or null. */
export function msgidOf(frame) {
  return nonEmptyString(bodyOf(frame)?.msgid)
}

/**
 * Extract the text of a message or quote object.
 * Only `text` and `mixed` text items are supported; media/voice are ignored.
 * @returns {string|null} raw text (not trimmed) or null.
 */
export function extractText(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null

  if (body.msgtype === 'text') {
    const content = body.text?.content
    return typeof content === 'string' ? content : null
  }

  if (body.msgtype === 'mixed') {
    const items = body.mixed?.msg_item
    if (!Array.isArray(items)) return null
    const parts = []
    for (const item of items) {
      if (item?.msgtype === 'text' && typeof item.text?.content === 'string') {
        parts.push(item.text.content)
      }
    }
    return parts.length > 0 ? parts.join('\n') : null
  }

  return null
}

/** Remove one leading `@token` occurrence, then trim. */
export function stripLeadingMention(text) {
  if (typeof text !== 'string') return ''
  return text.replace(/^\s*@\S+(?:\s+|$)/u, '').trim()
}

/**
 * Build a quote block where every source line starts with "> " and the block
 * ends with a newline. Returns '' when the quote has no usable text.
 */
export function buildQuoteBlock(quote) {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote)) return ''
  const raw = extractText(quote)
  if (raw === null) return ''
  const normalized = raw.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  if (lines.length === 0) return ''
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

/** Empty allowlist means everyone is allowed; otherwise exact userid match. */
export function isAllowedSender(senderId, allowedUsers) {
  if (!Array.isArray(allowedUsers) || allowedUsers.length === 0) return true
  return allowedUsers.includes(senderId)
}

/**
 * In-memory LRU of recent msgids. `remember(id)` returns true only for a new
 * id; a duplicate refreshes its position and returns false.
 */
export function createSeenStore(max = MAX_SEEN_IDS) {
  if (!Number.isInteger(max) || max <= 0) {
    throw new TypeError('createSeenStore: max must be a positive integer')
  }
  const seen = new Map()

  return {
    has(id) {
      return seen.has(id)
    },
    remember(id) {
      if (typeof id !== 'string' || !id) return false
      if (seen.has(id)) {
        seen.delete(id)
        seen.set(id, true)
        return false
      }
      seen.set(id, true)
      while (seen.size > max) {
        seen.delete(seen.keys().next().value)
      }
      return true
    },
    clear() {
      seen.clear()
    },
    get size() {
      return seen.size
    },
  }
}

/**
 * Normalize one `aibot_msg_callback` frame into the single text bubble that
 * may enter core. Returns null for every filtered/malformed frame.
 *
 * `body` is the mention-stripped, trimmed message body before quote assembly:
 * the backend-owned /set-window-here command is matched on it (contract §15).
 * `text` is the final bubble (quote block + body) handed to input().
 */
export function normalizeInbound(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return null
  if (frame.cmd !== 'aibot_msg_callback') return null

  const body = bodyOf(frame)
  if (!body) return null
  if (body.chattype !== 'single' && body.chattype !== 'group') return null

  const senderId = nonEmptyString(body.from?.userid)
  if (!senderId) return null
  const msgid = nonEmptyString(body.msgid)
  if (!msgid) return null

  const chatId = body.chattype === 'group'
    ? nonEmptyString(body.chatid)
    : senderId
  if (!chatId) return null

  const extracted = extractText(body)
  if (extracted === null) return null

  let content = extracted.trim()
  if (!content) return null

  if (body.chattype === 'group') {
    content = stripLeadingMention(content)
    if (!content) return null
  }

  return {
    msgid,
    senderId,
    chatId,
    chatType: body.chattype,
    body: content,
    text: `${buildQuoteBlock(body.quote)}${content}`,
  }
}
