// Lossless segmentation of one logical outbound message into physical messages
// that each fit a platform limit. Rules: backends/README.md §5.

type Measure = (s: string) => number

const codeUnits: Measure = (s) => s.length

/**
 * Length of `s` in UTF-8 bytes, for platforms that limit by bytes rather than
 * characters. An unpaired surrogate counts as 3 bytes: that is the size of the
 * U+FFFD that replaces it when the string is encoded.
 */
export function utf8ByteLength(s: string): number {
  let bytes = 0
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (isHighSurrogate(code) && isLowSurrogate(s.charCodeAt(i + 1))) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Split `text` into chunks that each measure at most `max`.
 *
 * `measure` must be additive, i.e. `measure(a + b) === measure(a) + measure(b)`.
 * It defaults to UTF-16 code units; pass `utf8ByteLength` for a byte limit.
 * Chunks are assembled unit by unit and then verified as a whole, so a measure
 * that breaks this contract fails loudly instead of yielding oversized chunks.
 *
 * - `chunks.join('') === text`: nothing is trimmed or dropped; `''` gives `[]`.
 * - Every chunk is non-empty and measures at most `max`.
 * - A surrogate pair or a CRLF is never split across chunks.
 * - A chunk that must be cut ends after the last newline in the second half of
 *   its budget, if there is one; otherwise it is cut where the budget runs out.
 * - The final line (the footer) is never split when it fits in one chunk, so it
 *   lands whole in the last chunk.
 *
 * @throws TypeError if `text` is not a string or `max` is not a positive integer.
 * @throws RangeError if `max` is too small to hold one character or CRLF of `text`.
 * @throws RangeError if `measure` is not additive: a chunk assembled from units
 *   that fit the budget measures more than `max` as a whole.
 */
export function segmentText(text: string, max: number, measure: Measure = codeUnits): string[] {
  if (typeof text !== 'string') {
    throw new TypeError('segmentText: text must be a string')
  }
  if (!Number.isInteger(max) || max <= 0) {
    throw new TypeError('segmentText: max must be a positive integer')
  }
  if (text === '') return []
  if (measure(text) <= max) return [text]

  // The footer is the final line: the text after the last newline. When it fits
  // in one chunk, no chunk boundary may fall inside it.
  const footerStart = text.lastIndexOf('\n') + 1
  const keepFooterWhole =
    footerStart > 0 && footerStart < text.length && measure(text.slice(footerStart)) <= max

  const chunks: string[] = []
  let start = 0
  while (start < text.length) {
    let cut = widestCut(text, start, max, measure)
    // The cut falls inside the footer: leave the footer whole for the last
    // chunk. Its preceding newline stays at the end of this one.
    if (keepFooterWhole && cut > footerStart && cut < text.length) cut = footerStart
    const chunk = text.slice(start, cut)
    const chunkSize = measure(chunk)
    if (chunkSize > max) {
      throw new RangeError(
        `segmentText: measure is not additive (the chunk at index ${start} measures ${chunkSize}, max is ${max})`,
      )
    }
    chunks.push(chunk)
    start = cut
  }
  return chunks
}

/**
 * The end of the chunk that starts at `start`: the farthest boundary between
 * atomic units that fits the budget. When that forces a cut, the boundary is
 * moved back to the last newline before it if that newline falls in the second
 * half of the budget.
 */
function widestCut(text: string, start: number, max: number, measure: Measure): number {
  let end = start
  let size = 0
  let newlineEnd = start
  let newlineSize = 0
  while (end < text.length) {
    const unit = unitAt(text, end)
    const unitSize = measure(unit)
    if (unitSize > max) {
      throw new RangeError(
        `segmentText: max (${max}) is too small for the text at index ${end}, which measures ${unitSize}`,
      )
    }
    if (size + unitSize > max) break
    size += unitSize
    end += unit.length
    if (unit.endsWith('\n')) {
      newlineEnd = end
      newlineSize = size
    }
  }
  return end < text.length && newlineSize * 2 > max ? newlineEnd : end
}

/**
 * The text at `index` that must stay in one chunk: a surrogate pair, a CRLF, or
 * a single code unit.
 */
function unitAt(text: string, index: number): string {
  const first = text.charCodeAt(index)
  const second = text.charCodeAt(index + 1)
  const paired = (isHighSurrogate(first) && isLowSurrogate(second)) || (first === 0x0d && second === 0x0a)
  return paired ? text.slice(index, index + 2) : text.charAt(index)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}
