// Lossless segmentation for one Slack logical outbound message.
//
// Rules (design §7.5):
// - join('') === input; no trimming and no dropped characters;
// - every chunk <= max (UTF-16 code units); always makes progress;
// - prefer newlines; the final line (footer) stays intact when it fits;
// - surrogate pairs and CRLF are never split;
// - a single line longer than max falls back to a hard cut.

export const SLACK_TEXT_MAX = 4000

const MENTION_PATTERN = /<@([A-Z0-9]+)(?:\|[^>]*)?>/gi
const BROADCAST_PATTERN = /<!(channel|here|everyone)(?:\|[^>]*)?>/gi

/**
 * Turn Slack's always-parsed control tokens into literal text, so model output
 * cannot ping users/channels. Markdown/HTML is otherwise left untouched.
 * Runs before segmentation so a token cannot be split across two chunks.
 */
export function sanitizeOutboundText(text) {
  if (typeof text !== 'string' || text === '') return ''
  return text
    .replace(MENTION_PATTERN, '@$1')
    .replace(BROADCAST_PATTERN, '@$1')
}

export function segmentText(text, max = SLACK_TEXT_MAX) {
  const input = String(text)
  if (input.length === 0) return []
  if (!Number.isInteger(max) || max <= 0) {
    throw new Error('segmentText: max must be a positive integer')
  }

  const lastNL = input.lastIndexOf('\n')
  const tailStart = lastNL === -1 ? -1 : lastNL + 1
  const tailLen = lastNL === -1 ? 0 : input.length - tailStart
  const protectTail = lastNL !== -1 && tailLen > 0 && tailLen <= max

  const chunks = []
  let start = 0
  while (input.length - start > max) {
    let cut
    if (protectTail && tailStart > start && tailStart <= start + max) {
      // Leave the final line for the last chunk; its newline stays at the end
      // of the previous chunk so the join is lossless.
      cut = tailStart
    } else {
      cut = start + max
      const nl = input.lastIndexOf('\n', cut - 1)
      if (nl >= start + Math.max(1, Math.floor(max / 2))) cut = nl + 1
      if (isHighSurrogate(input.charCodeAt(cut - 1)) && isLowSurrogate(input.charCodeAt(cut))) {
        cut -= 1
      }
      if (cut > start && input[cut - 1] === '\r' && input[cut] === '\n') cut -= 1
    }
    if (cut <= start) cut = start + max // hard-cut fallback; always move forward
    chunks.push(input.slice(start, cut))
    start = cut
  }
  chunks.push(input.slice(start))
  return chunks
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}
