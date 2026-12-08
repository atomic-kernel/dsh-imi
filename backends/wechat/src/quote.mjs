// Inbound quote assembly for iLink `ref_msg` snapshots.
//
// Contract: every quote line starts with "> ", the quote block ends directly
// with the body, and a missing/unusable reference simply omits the block.
// Mentions inside quoted content are intentionally left untouched.

export const DEFAULT_MAX_QUOTE_CHARS = 500

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value : null
}

/** Find the first reference snapshot on a message (item-level or top-level). */
export function findRefMsg(message) {
  if (!message || typeof message !== 'object') return null
  if (Array.isArray(message.item_list)) {
    for (const item of message.item_list) {
      if (item?.ref_msg && typeof item.ref_msg === 'object') return item.ref_msg
    }
  }
  return message.ref_msg && typeof message.ref_msg === 'object' ? message.ref_msg : null
}

/** Raw quoted text: message_item text, voice transcript, then title. */
export function extractQuoteText(refMsg) {
  if (!refMsg || typeof refMsg !== 'object') return ''
  const item = refMsg.message_item && typeof refMsg.message_item === 'object'
    ? refMsg.message_item
    : null
  const direct = nonEmptyString(item?.text_item?.text)
  if (direct) return direct
  const voice = nonEmptyString(item?.voice_item?.text)
  if (voice) return voice
  return nonEmptyString(refMsg.title) ?? ''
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
 * Returns '' when no usable text exists.
 */
export function buildQuote(refMsg, { maxChars = DEFAULT_MAX_QUOTE_CHARS } = {}) {
  const raw = extractQuoteText(refMsg)
  if (!raw) return ''
  const text = truncate(raw.replace(/\r\n?/g, '\n'), maxChars)
  const lines = text.split('\n')
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  if (lines.length === 0) return ''
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

/** Optional quote block followed directly by the user's body. */
export function assembleInbound(body, refMsg, options) {
  return `${buildQuote(refMsg, options)}${body}`
}
