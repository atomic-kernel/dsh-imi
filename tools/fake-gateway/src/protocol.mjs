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
export const FINISH_REASONS = new Set(['end_turn', 'stop_sequence', 'tool_use', 'max_tokens', 'refusal'])

/** Wire `stop_reason` for each supported scenario finish reason. */
const WIRE_STOP_REASON = {
  end_turn: 'end_turn',
  stop_sequence: 'stop_sequence',
  tool_use: 'tool_use',
  max_tokens: 'max_tokens',
  refusal: 'refusal',
}

/** Default token usage when a scenario does not provide one. */
export const DEFAULT_USAGE = Object.freeze({ inputTokens: 1, outputTokens: 1 })

/**
 * Normalize one usage object, applying defaults.
 * @param {unknown} usage
 * @returns {{inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number}}
 */
export function normalizeUsage(usage) {
  const raw = typeof usage === 'object' && usage !== null ? usage : {}
  const output = {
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
 * @param {string} text
 * @param {number | undefined} chunkSize
 * @returns {string[]}
 */
export function splitText(text, chunkSize) {
  if (chunkSize !== undefined && (!Number.isSafeInteger(chunkSize) || chunkSize < 1)) {
    throw new Error('fake-gateway: chunkSize must be a positive integer')
  }
  if (text.length === 0) return []
  const chars = Array.from(text)
  const size = chunkSize === undefined || chunkSize >= chars.length ? chars.length : chunkSize
  const chunks = []
  for (let index = 0; index < chars.length; index += size) {
    chunks.push(chars.slice(index, index + size).join(''))
  }
  return chunks
}

/**
 * Serialize one SSE event.
 * @param {Record<string, unknown>} event
 * @returns {string}
 */
export function sse(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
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
 * @param {object} input
 * @param {number} [input.requestIndex]
 * @param {string} [input.model]
 * @param {{type: string, [key: string]: unknown}[]} [input.parts]
 * @param {{inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number}} [input.usage]
 * @param {'end_turn'|'stop_sequence'|'tool_use'|'max_tokens'|'refusal'} [input.finish]
 * @param {string} [input.explanation] - refusal explanation.
 * @returns {Array<Record<string, unknown>>}
 */
export function buildStreamPlan(input = {}) {
  const requestIndex = Number.isInteger(input.requestIndex) ? input.requestIndex : 0
  const model = typeof input.model === 'string' ? input.model : 'fake-model'
  const parts = Array.isArray(input.parts) ? input.parts : []
  const usage = normalizeUsage(input.usage)
  const finish = input.finish ?? (parts.some(part => part.type === 'toolCall') ? 'tool_use' : 'end_turn')
  if (!FINISH_REASONS.has(finish)) throw new Error(`fake-gateway: unsupported finish reason ${JSON.stringify(finish)}`)

  const plan = []
  const startUsage = {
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
    if (part.delayMs !== undefined && part.delayMs > 0) plan.push({ kind: 'delay', ms: part.delayMs })
    switch (part.type) {
      case 'text': {
        const index = blockIndex++
        plan.push({ kind: 'frame', event: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } })
        const chunks = splitText(part.text, part.chunkSize)
        for (let chunk = 0; chunk < chunks.length; chunk += 1) {
          if (chunk > 0 && part.chunkDelayMs > 0) plan.push({ kind: 'delay', ms: part.chunkDelayMs })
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
          if (chunk > 0 && part.chunkDelayMs > 0) plan.push({ kind: 'delay', ms: part.chunkDelayMs })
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
          if (chunk > 0 && part.chunkDelayMs > 0) plan.push({ kind: 'delay', ms: part.chunkDelayMs })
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
        throw new Error(`fake-gateway: unsupported part type ${JSON.stringify(part.type)}`)
    }
  }

  const delta = { stop_reason: WIRE_STOP_REASON[finish], stop_sequence: null }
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
