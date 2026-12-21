/**
 * Pure DeepSeek Messages (Anthropic Messages-compatible) SSE plan builder.
 *
 * A scenario "stream" response is translated into an ordered plan of frames,
 * waits, gates, errors, and closes. The server executes the plan; keeping the
 * translation pure makes the wire sequence directly testable.
 *
 * Facts locked to DSH 0.2.2-rc.5 (`@deepseek-ai/dsh-llm-deepseek/src/translate.ts`,
 * `sse.ts`): `message_start.message.usage` must be an object; each content block
 * must be started/delta/stopped; `message_stop` requires a settled stop reason;
 * text/reasoning/tool arguments are streamed as deltas; usage precedes finish.
 */

/** Supported terminal finish reasons (scenario spelling). */
export type FinishReason = 'end_turn' | 'stop_sequence' | 'tool_use' | 'max_tokens' | 'refusal'

export const FINISH_REASONS = new Set<FinishReason>(['end_turn', 'stop_sequence', 'tool_use', 'max_tokens', 'refusal'])

/** Wire `stop_reason` for each supported scenario finish reason. */
const WIRE_STOP_REASON: Record<FinishReason, FinishReason> = {
  end_turn: 'end_turn',
  stop_sequence: 'stop_sequence',
  tool_use: 'tool_use',
  max_tokens: 'max_tokens',
  refusal: 'refusal',
}

/** Token usage in scenario spelling, after defaults were applied. */
export interface NormalizedUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** Default token usage when a scenario does not provide one. */
export const DEFAULT_USAGE = Object.freeze({ inputTokens: 1, outputTokens: 1 })

/**
 * Normalize one usage object, applying defaults. Anything that is not an
 * object (including `undefined`) yields the defaults.
 */
export function normalizeUsage(usage: Partial<NormalizedUsage> | undefined): NormalizedUsage {
  const raw: Partial<NormalizedUsage> = typeof usage === 'object' && usage !== null ? usage : {}
  const output: NormalizedUsage = {
    inputTokens: raw.inputTokens ?? DEFAULT_USAGE.inputTokens,
    outputTokens: raw.outputTokens ?? DEFAULT_USAGE.outputTokens,
  }
  if (raw.cacheReadTokens !== undefined) output.cacheReadTokens = raw.cacheReadTokens
  if (raw.cacheWriteTokens !== undefined) output.cacheWriteTokens = raw.cacheWriteTokens
  return output
}

/**
 * Split text into chunks of at most `chunkSize` code points.
 * `chunkSize` omitted or larger than the text yields one chunk; empty text yields none.
 */
export function splitText(text: string, chunkSize?: number): string[] {
  if (chunkSize !== undefined && (!Number.isSafeInteger(chunkSize) || chunkSize < 1)) {
    throw new Error('fake-gateway: chunkSize must be a positive integer')
  }
  if (text.length === 0) return []
  const chars = Array.from(text)
  const size = chunkSize === undefined || chunkSize >= chars.length ? chars.length : chunkSize
  const chunks: string[] = []
  for (let index = 0; index < chars.length; index += size) {
    chunks.push(chars.slice(index, index + size).join(''))
  }
  return chunks
}

// — Stream parts: the content of a "stream" response, after scenario validation. —

/** Chunk pacing shared by the content parts. */
interface PacedFields {
  chunkSize?: number
  chunkDelayMs?: number
  delayMs?: number
}

export interface TextStreamPart extends PacedFields {
  type: 'text'
  text: string
}

export interface ReasoningStreamPart extends PacedFields {
  type: 'reasoning'
  text: string
  /** Signed thinking output, emitted as a `signature_delta` after the text. */
  signature?: string
}

export interface ToolCallStreamPart extends PacedFields {
  type: 'toolCall'
  name: string
  id?: string
  /** JSON-encoded into argument deltas unless `arguments` gives the raw text. */
  input?: Record<string, unknown> | unknown[]
  arguments?: string
}

/** `ms: null` holds the stream until the client aborts or the gateway closes. */
export interface DelayStreamPart {
  type: 'delay'
  ms: number | null
}

/** Waits until `release(name)` (or release-all / reset / close). */
export interface GateStreamPart {
  type: 'gate'
  name: string
}

/** Writes an SSE `error` frame and ends the stream. */
export interface ErrorStreamPart {
  type: 'error'
  errorType?: string
  message?: string
}

/** Destroys the connection without a settlement. */
export interface CloseStreamPart {
  type: 'close'
}

export type StreamPart =
  | TextStreamPart
  | ReasoningStreamPart
  | ToolCallStreamPart
  | DelayStreamPart
  | GateStreamPart
  | ErrorStreamPart
  | CloseStreamPart

// — Wire events (the SSE frames the plan writes). —

/** Usage as it appears on `message_start.message.usage`. */
export interface WireStartUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type ContentBlockStart =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, never> }

export type ContentDelta =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'signature_delta'; signature: string }
  | { type: 'input_json_delta'; partial_json: string }

/** The settlement carried by `message_delta`. */
export interface MessageDelta {
  stop_reason: FinishReason
  stop_sequence: null
  stop_details?: { explanation: string }
}

export type SseEvent =
  | {
      type: 'message_start'
      message: {
        id: string
        type: 'message'
        role: 'assistant'
        model: string
        content: never[]
        stop_reason: null
        stop_sequence: null
        usage: WireStartUsage
      }
    }
  | { type: 'content_block_start'; index: number; content_block: ContentBlockStart }
  | { type: 'content_block_delta'; index: number; delta: ContentDelta }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_delta'; delta: MessageDelta; usage: { output_tokens: number } }
  | { type: 'message_stop' }
  | { type: 'error'; error: { type: string; message: string } }

/** The SSE `error` frame, the payload of an `error` plan item. */
export type SseErrorEvent = Extract<SseEvent, { type: 'error' }>

/**
 * Serialize one SSE event.
 */
export function sse(event: SseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

// — The execution plan. —

export type PlanItem =
  | { kind: 'frame'; event: SseEvent }
  | { kind: 'delay'; ms: number }
  | { kind: 'hold' }
  | { kind: 'gate'; name: string }
  | { kind: 'error'; event: SseErrorEvent }
  | { kind: 'close' }

/** What `buildStreamPlan` reads from one response; every field is optional and validated at runtime. */
export interface StreamPlanInput {
  requestIndex?: number
  model?: string
  parts?: StreamPart[]
  usage?: Partial<NormalizedUsage>
  finish?: FinishReason
  explanation?: string
}

/**
 * Build the ordered execution plan for one streamed response.
 *
 * Plan items:
 * - `{ kind: 'frame', event }` — write these SSE bytes;
 * - `{ kind: 'delay', ms }` — wait;
 * - `{ kind: 'hold' }` — wait until the client aborts or the gateway closes;
 * - `{ kind: 'gate', name }` — wait for `release(name)`;
 * - `{ kind: 'error', event }` — write the SSE error frame, then end;
 * - `{ kind: 'close' }` — destroy the connection.
 *
 * `explanation` is only read for a `refusal` finish.
 */
export function buildStreamPlan(input: StreamPlanInput = {}): PlanItem[] {
  const requestIndex = Number.isInteger(input.requestIndex) ? input.requestIndex : 0
  const model = typeof input.model === 'string' ? input.model : 'fake-model'
  const parts = Array.isArray(input.parts) ? input.parts : []
  const usage = normalizeUsage(input.usage)
  const finish = input.finish ?? (parts.some(part => part.type === 'toolCall') ? 'tool_use' : 'end_turn')
  if (!FINISH_REASONS.has(finish)) throw new Error(`fake-gateway: unsupported finish reason ${JSON.stringify(finish)}`)

  const plan: PlanItem[] = []
  const startUsage: WireStartUsage = {
    input_tokens: usage.inputTokens,
    output_tokens: 0,
    ...usage.cacheReadTokens === undefined ? {} : { cache_read_input_tokens: usage.cacheReadTokens },
    ...usage.cacheWriteTokens === undefined ? {} : { cache_creation_input_tokens: usage.cacheWriteTokens },
  }
  plan.push({
    kind: 'frame',
    event: {
      type: 'message_start',
      message: {
        id: `msg_fake_${requestIndex}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: startUsage,
      },
    },
  })

  let blockIndex = 0
  for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
    const part = parts[partIndex]
    // `in` is implied by the !== undefined test; it narrows to the paced part kinds.
    if ('delayMs' in part && part.delayMs !== undefined && part.delayMs > 0) plan.push({ kind: 'delay', ms: part.delayMs })
    switch (part.type) {
      case 'text': {
        const index = blockIndex++
        plan.push({ kind: 'frame', event: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } })
        const chunks = splitText(part.text, part.chunkSize)
        for (let chunk = 0; chunk < chunks.length; chunk += 1) {
          if (chunk > 0 && part.chunkDelayMs !== undefined && part.chunkDelayMs > 0) plan.push({ kind: 'delay', ms: part.chunkDelayMs })
          plan.push({ kind: 'frame', event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: chunks[chunk] } } })
        }
        plan.push({ kind: 'frame', event: { type: 'content_block_stop', index } })
        break
      }
      case 'reasoning': {
        const index = blockIndex++
        plan.push({ kind: 'frame', event: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } } })
        const chunks = splitText(part.text, part.chunkSize)
        for (let chunk = 0; chunk < chunks.length; chunk += 1) {
          if (chunk > 0 && part.chunkDelayMs !== undefined && part.chunkDelayMs > 0) plan.push({ kind: 'delay', ms: part.chunkDelayMs })
          plan.push({ kind: 'frame', event: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: chunks[chunk] } } })
        }
        if (part.signature !== undefined) {
          plan.push({ kind: 'frame', event: { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: part.signature } } })
        }
        plan.push({ kind: 'frame', event: { type: 'content_block_stop', index } })
        break
      }
      case 'toolCall': {
        const index = blockIndex++
        const id = part.id ?? `toolu_${requestIndex}_${partIndex}`
        plan.push({
          kind: 'frame',
          event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: part.name, input: {} } },
        })
        const argumentsJson = part.arguments !== undefined ? part.arguments : JSON.stringify(part.input ?? {})
        const chunks = splitText(argumentsJson, part.chunkSize)
        for (let chunk = 0; chunk < chunks.length; chunk += 1) {
          if (chunk > 0 && part.chunkDelayMs !== undefined && part.chunkDelayMs > 0) plan.push({ kind: 'delay', ms: part.chunkDelayMs })
          plan.push({ kind: 'frame', event: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: chunks[chunk] } } })
        }
        plan.push({ kind: 'frame', event: { type: 'content_block_stop', index } })
        break
      }
      case 'delay':
        plan.push(part.ms === null ? { kind: 'hold' } : { kind: 'delay', ms: part.ms })
        break
      case 'gate':
        plan.push({ kind: 'gate', name: part.name })
        break
      case 'error': {
        const error = {
          type: part.errorType ?? 'api_error',
          message: part.message ?? 'fake-gateway stream error',
        }
        plan.push({ kind: 'error', event: { type: 'error', error } })
        return plan
      }
      case 'close':
        plan.push({ kind: 'close' })
        return plan
      default:
        // Unreachable for typed parts (hence the cast); the runtime guard stays for unvalidated callers.
        throw new Error(`fake-gateway: unsupported part type ${JSON.stringify((part as StreamPart).type)}`)
    }
  }

  const delta: MessageDelta = { stop_reason: WIRE_STOP_REASON[finish], stop_sequence: null }
  if (finish === 'refusal' && typeof input.explanation === 'string' && input.explanation.length > 0) {
    delta.stop_details = { explanation: input.explanation }
  }
  plan.push({
    kind: 'frame',
    event: {
      type: 'message_delta',
      delta,
      usage: { output_tokens: usage.outputTokens },
    },
  })
  plan.push({ kind: 'frame', event: { type: 'message_stop' } })
  return plan
}

// — Flattened read views for tests that index a known plan/event sequence by position. —

/**
 * Flattened read view over {@link SseEvent}: every kind-specific field is
 * optional, so an event read at an arbitrary index still exposes its fields.
 */
export interface SseEventView {
  type: string
  message?: { id?: string; model?: string; usage?: WireStartUsage }
  index?: number
  content_block?: { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown }
  delta?: {
    type?: string
    text?: string
    thinking?: string
    signature?: string
    partial_json?: string
    stop_reason?: FinishReason | null
    stop_sequence?: null
    stop_details?: { explanation: string }
  }
  usage?: { output_tokens?: number }
  error?: { type?: string; message?: string }
}

/** Flattened read view over {@link PlanItem}, same idea as {@link SseEventView}. */
export interface PlanItemView {
  kind: string
  event?: SseEventView
  ms?: number
  name?: string
}
