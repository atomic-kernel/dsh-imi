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

import type { ModelPart, ModelResponse, ReasoningPart, TextPart, ToolCallPart } from '../model/parts.js'

// The response/part shapes are the adapter DSL's; re-exported so lib consumers import from here.
export type { ModelPart, ModelResponse } from '../model/parts.js'

export const HOLD = Symbol('l4-hold')

/** The value `hold()` returns: a deliberate, unresponded request. */
export type Held = typeof HOLD

/** One script entry: a part, an array of parts, a full response object, or hold(). */
export type ScriptEntry = ModelPart | ModelPart[] | ModelResponse | Held

/** Chunk pacing shared by every content part. */
export interface PacingOptions {
  chunkSize?: number
  chunkDelayMs?: number
  delayMs?: number
}

export interface ToolCallOptions extends PacingOptions {
  id?: string | number
  /** A raw JSON string sent as-is (e.g. truncated JSON) instead of `input`. */
  arguments?: string
}

/** A held request: the script does not respond; the test responds or aborts later. */
export function hold(): Held {
  return HOLD
}

/** One text block. */
export function text(str: string, { chunkSize, chunkDelayMs, delayMs }: PacingOptions = {}): TextPart {
  if (typeof str !== 'string') throw new TypeError('text(): expects a string')
  const part: TextPart = { type: 'text', text: str }
  if (chunkSize !== undefined) part.chunkSize = chunkSize
  if (chunkDelayMs !== undefined) part.chunkDelayMs = chunkDelayMs
  if (delayMs !== undefined) part.delayMs = delayMs
  return part
}

/** One reasoning/thinking block. */
export function reasoning(str: string, { chunkSize, chunkDelayMs, delayMs }: PacingOptions = {}): ReasoningPart {
  if (typeof str !== 'string') throw new TypeError('reasoning(): expects a string')
  const part: ReasoningPart = { type: 'reasoning', text: str }
  if (chunkSize !== undefined) part.chunkSize = chunkSize
  if (chunkDelayMs !== undefined) part.chunkDelayMs = chunkDelayMs
  if (delayMs !== undefined) part.delayMs = delayMs
  return part
}

/**
 * One tool-call block. `input` is JSON-encoded; pass `arguments` (a raw JSON
 * string, e.g. truncated JSON) instead of `input` for malformed-argument tests.
 */
export function toolCall(
  name: string,
  input: ToolCallPart['input'] | undefined,
  { id, arguments: rawArguments, chunkSize, chunkDelayMs, delayMs }: ToolCallOptions = {},
): ToolCallPart {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('toolCall(): name must be a non-empty string')
  }
  if (rawArguments !== undefined && input !== undefined) {
    throw new TypeError('toolCall(): pass either input or arguments, not both')
  }
  const part: ToolCallPart = { type: 'toolCall', name }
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

const PART_TYPES = new Set<string>(['text', 'reasoning', 'toolCall'])

function validatePart(part: ModelPart): void {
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
export function normalizeEntry(entry: ScriptEntry): ModelResponse | Held {
  if (entry === HOLD || entry === undefined) return entry
  if (Array.isArray(entry)) {
    entry.forEach(validatePart)
    return { parts: entry }
  }
  if (entry !== null && typeof entry === 'object') {
    // `in` checks are implied by the typeof/Array.isArray tests; they narrow the union.
    if ('type' in entry && typeof entry.type === 'string') {
      validatePart(entry)
      return { parts: [entry] }
    }
    if ('parts' in entry && Array.isArray(entry.parts)) {
      entry.parts.forEach(validatePart)
      return entry
    }
  }
  // Unreachable for typed entries; the runtime guard stays for unvalidated callers.
  throw new TypeError(
    'model script: entry must be a part, an array of parts, { parts, usage?, finish? }, or hold()',
  )
}
