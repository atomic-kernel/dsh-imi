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

const FINISH_ALIASES = new Map([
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

function abortError() {
  const error = new Error('manual-model: aborted')
  error.name = 'AbortError'
  error.code = 'ABORTED'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted === true) throw abortError()
}

function finiteNumber(value, name, { min = 0 } = {}) {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new Error(`manual-model: ${name} must be a finite number >= ${min}`)
  }
  return value
}

function positiveInteger(value, name) {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`manual-model: ${name} must be a positive safe integer`)
  }
  return value
}

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve, reject) => {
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

function textParts(text, chunkSize) {
  const value = String(text ?? '')
  if (chunkSize === undefined) return [value]
  if (value === '') return ['']
  const chars = Array.from(value)
  const chunks = []
  for (let index = 0; index < chars.length; index += chunkSize) {
    chunks.push(chars.slice(index, index + chunkSize).join(''))
  }
  return chunks
}

function normalizeUsage(usage) {
  if (usage === undefined) return undefined
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) {
    throw new Error('manual-model: usage must be an object')
  }
  const inputTokens = finiteNumber(usage.inputTokens ?? 0, 'usage.inputTokens')
  const outputTokens = finiteNumber(usage.outputTokens ?? 0, 'usage.outputTokens')
  const normalized = { inputTokens, outputTokens }
  for (const name of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const value = finiteNumber(usage[name], `usage.${name}`)
    if (value !== undefined) normalized[name] = value
  }
  return normalized
}

function failureOf(response, fallbackMessage, fallbackCode) {
  const detail = response?.error ?? response?.failure
  const message = typeof detail?.message === 'string' && detail.message.trim() !== ''
    ? detail.message
    : fallbackMessage
  const code = typeof detail?.code === 'string' && detail.code.trim() !== ''
    ? detail.code
    : fallbackCode
  return { message, code }
}

function finishReasonOf(response, hasToolCall) {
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

function toolArguments(part) {
  if (part.arguments !== undefined) {
    if (typeof part.arguments !== 'string') {
      throw new Error('manual-model: toolCall.arguments must be a raw JSON string')
    }
    return part.arguments
  }
  if (part.input !== undefined) return JSON.stringify(part.input)
  return '{}'
}

async function* contentPart(part, index, signal) {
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

  throw new Error(`manual-model: unknown part type ${JSON.stringify(part.type)}`)
}

/**
 * Compile one semantic response into canonical StreamChunks.
 *
 * @param {{ parts?: object[], usage?: object, finish?: string, error?: object, failure?: object }} response
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {AsyncGenerator<object>}
 */
export async function* compileResponse(response, { signal } = {}) {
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
