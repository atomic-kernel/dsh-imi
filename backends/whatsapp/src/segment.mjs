// Lossless segmentation for one WhatsApp logical outbound message.
//
// Rules:
// - join('') === input; no trimming, no dropped characters;
// - max is an integer >= 2; every chunk <= max (UTF-16 code units);
// - always makes progress;
// - prefer newlines; the final line (footer) stays intact when it fits;
// - surrogate pairs and CRLF are never split;
// - single lines longer than max fall back to hard cuts.

export const WHATSAPP_TEXT_MAX = 4000

export function segmentText(text, max = WHATSAPP_TEXT_MAX) {
  const input = String(text)
  if (input.length === 0) return []
  if (!Number.isInteger(max) || max < 2) {
    throw new Error('segmentText: max must be an integer >= 2')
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
    if (cut <= start) cut = start + max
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
