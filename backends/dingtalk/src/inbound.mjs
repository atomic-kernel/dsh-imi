// DingTalk inbound normalization.
//
// Pure functions: payload filtering, group mention detection, leading mention
// stripping, quoted-message text extraction and quote assembly. The runtime
// owns allowlist filtering, dedupe, window pinning and core delivery.

export const MAX_QUOTE_CHARS = 2000

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function senderIdOf(message) {
  return nonEmptyString(message?.senderStaffId) ?? nonEmptyString(message?.senderId)
}

/** Expiry is milliseconds since epoch; accept a finite number or numeric string. */
export function normalizeExpiry(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? number : null
}

/**
 * `repliedMsg.content` is an object, a JSON string or a plain string.
 * Return an object to read `text` / `richText` / `summary` / `title` from,
 * or null when there is nothing to extract.
 */
export function normalizeRepliedContent(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return null
  const candidate = value.trim()
  if (candidate.startsWith('{') || candidate.startsWith('[')) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // Not valid JSON; fall through and treat it as plain text.
    }
  }
  return { text: value }
}

function richTextParts(content) {
  if (!Array.isArray(content?.richText)) return []
  const parts = []
  for (const entry of content.richText) {
    if (typeof entry === 'string') {
      if (entry.trim()) parts.push(entry)
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.text === 'string') {
      if (entry.text.trim()) parts.push(entry.text)
      continue
    }
    if (typeof entry.text?.content === 'string') {
      if (entry.text.content.trim()) parts.push(entry.text.content)
      continue
    }
    const type = String(entry.type ?? '').toLowerCase()
    if (type === 'text' && typeof entry.content === 'string' && entry.content.trim()) {
      parts.push(entry.content)
    }
  }
  return parts
}

/** Text snapshot of the quoted message; '' when the quote has no usable text. */
export function extractReplyText(message) {
  if (message?.text?.isReplyMsg !== true) return ''
  const replied = message.text.repliedMsg
  if (!replied || typeof replied !== 'object' || Array.isArray(replied)) return ''

  const content = normalizeRepliedContent(replied.content)
  if (!content) return ''

  const text = nonEmptyString(content.text)
  if (text) return text

  const rich = richTextParts(content)
  if (rich.length > 0) return rich.join('\n')

  return nonEmptyString(content.summary) ?? nonEmptyString(content.title) ?? ''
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
export function buildQuote(message, { maxChars = MAX_QUOTE_CHARS } = {}) {
  const raw = extractReplyText(message)
  if (!raw) return ''
  const text = truncate(raw.replace(/\r\n?/g, '\n'), maxChars)
  const lines = text.split('\n')
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  if (lines.length === 0) return ''
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

/** Remove one leading mention token, e.g. "@机器人 你好" -> "你好". */
export function stripLeadingMention(text) {
  if (typeof text !== 'string' || text === '') return ''
  return text.replace(/^\s*@[^\s@]+\s*/u, '')
}

/**
 * Normalize one robot callback payload into the single text bubble that may
 * enter core. Returns null for every filtered payload.
 *
 * `body` is the mention-stripped, trimmed message body before quote assembly:
 * the backend-owned /set-window-here command is matched on it (contract §15).
 * `text` is the final bubble (quote block + body) handed to input().
 * `conversationId` is the group routing identity; DM windows use `senderId`.
 */
export function normalizeInbound(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null

  const msgId = nonEmptyString(message.msgId)
  if (!msgId) return null

  const senderId = senderIdOf(message)
  if (!senderId) return null

  const botUserId = nonEmptyString(message.chatbotUserId)
  if (botUserId && botUserId === senderId) return null

  const conversationType = String(message.conversationType)
  if (conversationType !== '1' && conversationType !== '2') return null

  const direct = conversationType === '1'
  if (!direct && message.isInAtList !== true) return null

  if (String(message.msgtype).toLowerCase() !== 'text') return null
  if (typeof message.text?.content !== 'string') return null

  let body = message.text.content
  if (!direct) body = stripLeadingMention(body)
  body = body.trim()
  if (!body) return null

  return {
    msgId,
    conversationType: direct ? 'direct' : 'group',
    senderId,
    conversationId: nonEmptyString(message.conversationId),
    body,
    text: `${buildQuote(message)}${body}`,
    sessionWebhook: nonEmptyString(message.sessionWebhook),
    webhookExpiresAt: normalizeExpiry(message.sessionWebhookExpiredTime),
  }
}
