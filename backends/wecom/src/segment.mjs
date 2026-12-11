// Lossless UTF-8 byte segmentation for one WeCom logical outbound message.
//
// Rules (design.md §7.2):
// - join('') === input; no trimming, no dropped characters;
// - every chunk is non-empty and <= maxBytes UTF-8 bytes;
// - never split a surrogate pair or CRLF;
// - prefer newline cuts in the second half of the budget;
// - keep the final line (footer) intact when it fits in one chunk;
// - a single overlong line falls back to a hard cut that always advances.

export const MAX_REPLY_BYTES = 18_000

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * @param {string} text
 * @param {number} [maxBytes]
 * @returns {string[]} non-empty chunks whose join is the input.
 */
export function segmentText(text, maxBytes = MAX_REPLY_BYTES) {
  const input = String(text)
  if (input.length === 0) return []
  if (!Number.isInteger(maxBytes) || maxBytes < 4) {
    throw new TypeError('segmentText: maxBytes must be an integer >= 4')
  }
  if (byteLength(input) <= maxBytes) return [input]

  const lastNL = input.lastIndexOf('\n')
  const tailStart = lastNL + 1
  const tailBytes = lastNL === -1 ? 0 : byteLength(input.slice(tailStart))
  const protectTail = lastNL !== -1 && tailStart > 0 && tailBytes > 0 && tailBytes <= maxBytes

  const chunks = []
  let start = 0
  while (start < input.length) {
    let cut
    if (
      protectTail
      && tailStart > start
      && byteLength(input.slice(start, tailStart)) <= maxBytes
    ) {
      // Leave the final line for the last chunk; the newline before it stays
      // at the end of the previous chunk so the join is lossless.
      cut = tailStart
    } else {
      let index = start
      let bytes = 0
      let lastNewlineEnd = -1
      let lastNewlineBytes = 0

      while (index < input.length) {
        const codePoint = input.codePointAt(index)
        const character = String.fromCodePoint(codePoint)
        const size = byteLength(character)
        if (bytes + size > maxBytes) break
        bytes += size
        index += character.length
        if (character === '\n') {
          lastNewlineEnd = index
          lastNewlineBytes = bytes
        }
      }

      cut = index
      if (lastNewlineEnd > start && lastNewlineBytes * 2 > maxBytes) {
        cut = lastNewlineEnd
      }
      if (cut > start && input[cut - 1] === '\r' && input[cut] === '\n') {
        cut -= 1
      }
      if (cut <= start) cut = index
    }

    // maxBytes >= 4 guarantees at least one code point fits; keep the loop
    // moving even if a future change relaxes that invariant.
    if (cut <= start) cut = start + 1
    chunks.push(input.slice(start, cut))
    start = cut
  }

  return chunks
}
