// Response DSL for the manual model adapter.
//
// This module is deliberately independent of the repository `src/` tree and of
// DSH packages. It turns a small, semantic response description into the
// canonical `StreamChunk` vocabulary consumed by `LlmAdapter.stream()`.
//
// The DSL is intentionally narrow:
//   reasoning / text / toolCall
// plus `usage`, `finish`, and the shared delay fields. Provider-specific wire
// details belong to a gateway layer, not to the L4 core harness.

// — Types: the semantic input (what a test scripts) and the chunk output. —
// The chunk shapes mirror DSH's `StreamChunk` contract structurally; the L4
// layer never imports DSH, so the vocabulary is declared here.

/** A text block. */
export interface TextPart {
  type: 'text'
  text: string
  chunkSize?: number
  chunkDelayMs?: number
  delayMs?: number
}

/** A reasoning/thinking block. */
export interface ReasoningPart {
  type: 'reasoning'
  text: string
  chunkSize?: number
  chunkDelayMs?: number
  delayMs?: number
}

/** A tool-call block: `input` is JSON-encoded unless a raw `arguments` string is given. */
export interface ToolCallPart {
  type: 'toolCall'
  name: string
  id?: string | number
  input?: Record<string, unknown> | unknown[]
  arguments?: string
  chunkSize?: number
  chunkDelayMs?: number
  delayMs?: number
}

export type ModelPart = TextPart | ReasoningPart | ToolCallPart

/** Token counts a response may report; the optional ones are emitted only when present. */
export interface ModelUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** A failure payload carried by the `error`/`aborted` finishes. */
export interface ModelFailure {
  message?: string
  code?: string
}

/** Accepted `finish` spellings; the aliases map onto the chunk finish kinds. */
export type FinishName =
  | 'stop' | 'end-turn' | 'end_turn'
  | 'tool-calls' | 'tool_calls' | 'tool-call'
  | 'max-tokens' | 'max_tokens'
  | 'aborted' | 'error'

/** One semantic response: parts in order, then usage, then the finish. */
export interface ModelResponse {
  parts?: ModelPart[]
  usage?: ModelUsage
  finish?: FinishName
  error?: ModelFailure
  failure?: ModelFailure
}

// — Output chunks (DSH `StreamChunk` vocabulary). —

export type BlockType = 'text' | 'reasoning' | 'tool-call'

export interface TextBlock { type: 'text'; text: string }
export interface ReasoningBlock { type: 'reasoning'; text: string }
export interface ToolCallBlock { type: 'tool-call'; id: string; name: string; arguments: string }
export type ContentBlock = TextBlock | ReasoningBlock | ToolCallBlock

export interface BlockStartChunk { type: 'block-start'; index: number; blockType: BlockType }
export interface TextDeltaChunk { type: 'text-delta'; index: number; text: string }
export interface ReasoningDeltaChunk { type: 'reasoning-delta'; index: number; text: string }
export interface ToolCallDeltaChunk {
  type: 'tool-call-delta'
  index: number
  id: string
  name?: string
  argumentsDelta: string
}
export interface BlockEndChunk { type: 'block-end'; index: number; block: ContentBlock }
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}
export interface UsageChunk { type: 'usage'; usage: TokenUsage }
export interface Failure { message: string; code: string }
export type FinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'error'; failure: Failure }
  | { kind: 'aborted'; failure: Failure }
export interface FinishChunk { type: 'finish'; reason: FinishReason }

export type StreamChunk =
  | BlockStartChunk
  | TextDeltaChunk
  | ReasoningDeltaChunk
  | ToolCallDeltaChunk
  | BlockEndChunk
  | UsageChunk
  | FinishChunk

/**
 * Flattened read view over {@link StreamChunk} (and the block it carries) for
 * tests that index a known sequence by position: every kind-specific field is
 * optional, so a chunk read at an arbitrary index still exposes its fields.
 */
export interface ChunkView {
  type: string
  index?: number
  blockType?: string
  text?: string
  id?: string
  name?: string
  arguments?: string
  argumentsDelta?: string
  block?: ChunkView
  usage?: TokenUsage
  reason?: FinishReason
}

const FINISH_ALIASES = new Map<string, string>([
  ['stop', 'stop'],
  ['end-turn', 'stop'],
  ['end_turn', 'stop'],
  ['tool-calls', 'tool-calls'],
  ['tool_calls', 'tool-calls'],
  ['tool-call', 'tool-calls'],
  ['max-tokens', 'max-tokens'],
  ['max_tokens', 'max-tokens'],
  ['aborted', 'aborted'],
  ['error', 'error'],
])

const DEFAULT_TOOL_CALL_ID = 'manual-call-'

function abortError(): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error('manual-model: aborted')
  error.name = 'AbortError'
  error.code = 'ABORTED'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError()
}

function finiteNumber(value: number, name: string, options?: { min?: number }): number
function finiteNumber(value: number | undefined, name: string, options?: { min?: number }): number | undefined
function finiteNumber(value: unknown, name: string, { min = 0 }: { min?: number } = {}): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new Error(`manual-model: ${name} must be a finite number >= ${min}`)
  }
  return value
}

function positiveInteger(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`manual-model: ${name} must be a positive safe integer`)
  }
  return value
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      reject(abortError())
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function textParts(text: string, chunkSize: number | undefined): string[] {
  const value = String(text ?? '')
  if (chunkSize === undefined) return [value]
  if (value === '') return ['']
  const chars = Array.from(value)
  const chunks: string[] = []
  for (let index = 0; index < chars.length; index += chunkSize) {
    chunks.push(chars.slice(index, index + chunkSize).join(''))
  }
  return chunks
}

function normalizeUsage(usage: ModelUsage | undefined): TokenUsage | undefined {
  if (usage === undefined) return undefined
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) {
    throw new Error('manual-model: usage must be an object')
  }
  const inputTokens = finiteNumber(usage.inputTokens ?? 0, 'usage.inputTokens')
  const outputTokens = finiteNumber(usage.outputTokens ?? 0, 'usage.outputTokens')
  const normalized: TokenUsage = { inputTokens, outputTokens }
  for (const name of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    const value = finiteNumber(usage[name], `usage.${name}`)
    if (value !== undefined) normalized[name] = value
  }
  return normalized
}

function failureOf(response: ModelResponse, fallbackMessage: string, fallbackCode: string): Failure {
  const detail = response?.error ?? response?.failure
  const message = typeof detail?.message === 'string' && detail.message.trim() !== ''
    ? detail.message
    : fallbackMessage
  const code = typeof detail?.code === 'string' && detail.code.trim() !== ''
    ? detail.code
    : fallbackCode
  return { message, code }
}

function finishReasonOf(response: ModelResponse, hasToolCall: boolean): FinishReason {
  const name = response.finish === undefined ? undefined : FINISH_ALIASES.get(String(response.finish))
  if (response.finish !== undefined && name === undefined) {
    throw new Error(`manual-model: unsupported finish ${JSON.stringify(response.finish)}`)
  }
  if (name === 'error') {
    return { kind: 'error', failure: failureOf(response, 'manual model error', 'UNKNOWN') }
  }
  if (name === 'aborted') {
    return { kind: 'aborted', failure: failureOf(response, 'manual model aborted', 'ABORTED') }
  }
  if (name === 'max-tokens') return { kind: 'max-tokens' }
  if (name === 'tool-calls') return { kind: 'tool-calls' }
  if (name === 'stop') return { kind: 'stop' }
  return hasToolCall ? { kind: 'tool-calls' } : { kind: 'stop' }
}

function toolArguments(part: ToolCallPart): string {
  if (part.arguments !== undefined) {
    if (typeof part.arguments !== 'string') {
      throw new Error('manual-model: toolCall.arguments must be a raw JSON string')
    }
    return part.arguments
  }
  if (part.input !== undefined) return JSON.stringify(part.input)
  return '{}'
}

async function* contentPart(part: ModelPart, index: number, signal: AbortSignal | undefined): AsyncGenerator<StreamChunk> {
  const chunkSize = positiveInteger(part.chunkSize, 'part.chunkSize')
  const chunkDelayMs = finiteNumber(part.chunkDelayMs, 'part.chunkDelayMs')
  const delayMs = finiteNumber(part.delayMs, 'part.delayMs')

  if (delayMs !== undefined) await sleep(delayMs, signal)
  throwIfAborted(signal)

  if (part.type === 'reasoning' || part.type === 'text') {
    if (typeof part.text !== 'string') {
      throw new Error(`manual-model: ${part.type}.text must be a string`)
    }
    const blockType = part.type
    yield { type: 'block-start', index, blockType }
    const chunks = textParts(part.text, chunkSize)
    for (let offset = 0; offset < chunks.length; offset += 1) {
      if (offset > 0 && chunkDelayMs !== undefined) await sleep(chunkDelayMs, signal)
      throwIfAborted(signal)
      yield {
        type: blockType === 'text' ? 'text-delta' : 'reasoning-delta',
        index,
        text: chunks[offset],
      }
    }
    yield { type: 'block-end', index, block: { type: blockType, text: part.text } }
    return
  }

  if (part.type === 'toolCall') {
    if (typeof part.name !== 'string' || part.name.trim() === '') {
      throw new Error('manual-model: toolCall.name must be a non-empty string')
    }
    const id = part.id === undefined ? `${DEFAULT_TOOL_CALL_ID}${index}` : String(part.id)
    const argumentsText = toolArguments(part)
    yield { type: 'block-start', index, blockType: 'tool-call' }
    const chunks = textParts(argumentsText, chunkSize)
    for (let offset = 0; offset < chunks.length; offset += 1) {
      if (offset > 0 && chunkDelayMs !== undefined) await sleep(chunkDelayMs, signal)
      throwIfAborted(signal)
      yield {
        type: 'tool-call-delta',
        index,
        id,
        ...(offset === 0 ? { name: part.name } : {}),
        argumentsDelta: chunks[offset],
      }
    }
    yield {
      type: 'block-end',
      index,
      block: { type: 'tool-call', id, name: part.name, arguments: argumentsText },
    }
    return
  }

  // Unreachable for typed parts (hence the cast); the runtime guard stays for unvalidated callers.
  throw new Error(`manual-model: unknown part type ${JSON.stringify((part as ModelPart).type)}`)
}

/**
 * Compile one semantic response into canonical StreamChunks.
 */
export async function* compileResponse(
  response: ModelResponse,
  { signal }: { signal?: AbortSignal } = {},
): AsyncGenerator<StreamChunk> {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('manual-model: response must be an object')
  }
  const parts = response.parts ?? []
  if (!Array.isArray(parts)) throw new Error('manual-model: response.parts must be an array')

  throwIfAborted(signal)

  let hasToolCall = false
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (part === null || typeof part !== 'object' || Array.isArray(part)) {
      throw new Error(`manual-model: part ${index} must be an object`)
    }
    if (part.type === 'toolCall') hasToolCall = true
    yield* contentPart(part, index, signal)
  }

  const usage = normalizeUsage(response.usage)
  if (usage !== undefined) yield { type: 'usage', usage }

  throwIfAborted(signal)
  yield { type: 'finish', reason: finishReasonOf(response, hasToolCall) }
}
