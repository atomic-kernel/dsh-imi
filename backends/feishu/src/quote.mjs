// Inbound quote assembly for Feishu `message.get` items.
//
// The receive event only carries parent_id/root_id, so the referenced message
// is fetched separately. Missing/unreadable references simply omit the quote
// block and the user's body is still delivered.

const QUOTE_MAX_CHARS = 2000

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Referenced message id: parent_id first, then root_id (never itself). */
export function quoteSourceId(message) {
  const parent = nonEmptyString(message?.parent_id)
  if (parent) return parent
  const root = nonEmptyString(message?.root_id)
  if (root && root !== nonEmptyString(message?.message_id)) return root
  return ''
}

/** Extract text from a message item's JSON `body.content`. */
export function itemText(item) {
  const content = parseJsonObject(item?.body?.content ?? item?.content)
  return typeof content?.text === 'string' ? content.text : ''
}

/**
 * Build a quote block whose every line starts with "> " and that ends with a
 * newline before the body. Returns '' when no usable text exists.
 */
export function buildQuote(item, { maxChars = QUOTE_MAX_CHARS } = {}) {
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new Error('buildQuote: maxChars must be a positive integer')
  }
  const raw = itemText(item)
  if (raw.trim() === '') return ''

  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  if (lines.length === 0) return ''

  const out = []
  let length = 0
  for (const line of lines) {
    const rendered = `> ${line}`
    const nextLength = length + rendered.length + 1
    if (nextLength > maxChars) {
      const remaining = maxChars - length - 4 // "> " + "…" + newline
      if (remaining > 0) {
        let cut = Math.min(remaining, line.length)
        if (isHighSurrogate(line.charCodeAt(cut - 1)) && isLowSurrogate(line.charCodeAt(cut))) {
          cut -= 1
        }
        out.push(`> ${line.slice(0, cut)}…`)
      } else if (out.length === 0) {
        out.push('> …')
      }
      break
    }
    out.push(rendered)
    length = nextLength
  }
  return `${out.join('\n')}\n`
}

/** Optional quote block followed directly by the user's body. */
export function assembleInbound(body, item) {
  return `${buildQuote(item)}${body}`
}
