// Response/part constructors for L4 black-box tests.
//
// Sugar over the raw response objects consumed by the manual model adapter:
//
//   h.model.chat(text('done'))
//   h.model.chat([reasoning('hmm…'), text('done')])
//   h.model.chat({ parts: [toolCall('bash', { command: 'echo hi', description: 'x' })], usage: {...} })
//   h.model.chat(hold())      // keep the request pending
//
// The shapes are validated eagerly (at script time), so a typo fails the test
// setup instead of surfacing later as a mid-stream model error.

export const HOLD = Symbol('l4-hold')

/** A held request: the script does not respond; the test responds or aborts later. */
export function hold() {
  return HOLD
}

/** One text block. */
export function text(str, { chunkSize, chunkDelayMs, delayMs } = {}) {
  if (typeof str !== 'string') throw new TypeError('text(): expects a string')
  const part = { type: 'text', text: str }
  if (chunkSize !== undefined) part.chunkSize = chunkSize
  if (chunkDelayMs !== undefined) part.chunkDelayMs = chunkDelayMs
  if (delayMs !== undefined) part.delayMs = delayMs
  return part
}

/** One reasoning/thinking block. */
export function reasoning(str, { chunkSize, chunkDelayMs, delayMs } = {}) {
  if (typeof str !== 'string') throw new TypeError('reasoning(): expects a string')
  const part = { type: 'reasoning', text: str }
  if (chunkSize !== undefined) part.chunkSize = chunkSize
  if (chunkDelayMs !== undefined) part.chunkDelayMs = chunkDelayMs
  if (delayMs !== undefined) part.delayMs = delayMs
  return part
}

/**
 * One tool-call block. `input` is JSON-encoded; pass `arguments` (a raw JSON
 * string, e.g. truncated JSON) instead of `input` for malformed-argument tests.
 */
export function toolCall(name, input, { id, arguments: rawArguments, chunkSize, chunkDelayMs, delayMs } = {}) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('toolCall(): name must be a non-empty string')
  }
  if (rawArguments !== undefined && input !== undefined) {
    throw new TypeError('toolCall(): pass either input or arguments, not both')
  }
  const part = { type: 'toolCall', name }
  if (rawArguments !== undefined) {
    if (typeof rawArguments !== 'string') {
      throw new TypeError('toolCall(): arguments must be a raw JSON string')
    }
    part.arguments = rawArguments
  } else if (input !== undefined) {
    part.input = input
  }
  if (id !== undefined) part.id = String(id)
  if (chunkSize !== undefined) part.chunkSize = chunkSize
  if (chunkDelayMs !== undefined) part.chunkDelayMs = chunkDelayMs
  if (delayMs !== undefined) part.delayMs = delayMs
  return part
}

const PART_TYPES = new Set(['text', 'reasoning', 'toolCall'])

function validatePart(part) {
  if (part === null || typeof part !== 'object' || Array.isArray(part)) {
    throw new TypeError(`model script: part must be an object, got ${JSON.stringify(part)}`)
  }
  if (!PART_TYPES.has(part.type)) {
    throw new TypeError(`model script: unknown part type ${JSON.stringify(part.type)} (use text()/reasoning()/toolCall())`)
  }
  if (part.type !== 'toolCall' && typeof part.text !== 'string') {
    throw new TypeError(`model script: ${part.type} part needs a string text`)
  }
  if (part.type === 'toolCall' && (typeof part.name !== 'string' || part.name.trim() === '')) {
    throw new TypeError('model script: toolCall part needs a non-empty name')
  }
}

/**
 * Normalize one script entry into a response object for request.respond():
 * part | [parts] | { parts, usage?, finish? } | hold().
 */
export function normalizeEntry(entry) {
  if (entry === HOLD || entry === undefined) return entry
  if (Array.isArray(entry)) {
    entry.forEach(validatePart)
    return { parts: entry }
  }
  if (entry !== null && typeof entry === 'object') {
    if (typeof entry.type === 'string') {
      validatePart(entry)
      return { parts: [entry] }
    }
    if (Array.isArray(entry.parts)) {
      entry.parts.forEach(validatePart)
      return entry
    }
  }
  throw new TypeError(
    'model script: entry must be a part, an array of parts, { parts, usage?, finish? }, or hold()',
  )
}
