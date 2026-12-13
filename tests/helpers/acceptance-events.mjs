// Builders for DSH-shaped session/agent events used by acceptance tests.
// Shapes follow docs/research/dsh-agent-event-sequence.md and design §2.
// Tests may override `time` to make ttft/tps/thinking deterministic.

export function sessionEvent(type, data, time) {
  return { type, time, data }
}

export function textBlock(text) {
  return { type: 'text', text }
}

export function reasoningBlock(text) {
  return { type: 'reasoning', text }
}

/** Raw compact stream record (one chunk). */
export function rawRecord(time, chunk) {
  return { type: 'chunk', time, chunk }
}

/** Raw text-delta stream from [{ at, text }] parts. */
export function textStream(parts, { index = 0 } = {}) {
  return parts.map(part => rawRecord(
    part.at,
    { type: 'text-delta', index, text: part.text },
  ))
}

/** Raw reasoning-delta stream from [{ at, text }] parts. */
export function reasoningStream(parts, { index = 0 } = {}) {
  return parts.map(part => rawRecord(
    part.at,
    { type: 'reasoning-delta', index, text: part.text },
  ))
}

/**
 * DSH's packed text run: [{ type:'text-chunks', index, time0, texts, dt }].
 * `dt[i]` is the delay between member i and i+1.
 */
export function packedTextStream(texts, { index = 0, time0 = 1000, dt } = {}) {
  const gaps = dt ?? new Array(Math.max(0, texts.length - 1)).fill(10)
  return [{ type: 'text-chunks', index, time0, texts, dt: gaps }]
}

export function packedReasoningStream(texts, { index = 0, time0 = 1000, dt } = {}) {
  const gaps = dt ?? new Array(Math.max(0, texts.length - 1)).fill(10)
  return [{ type: 'reasoning-chunks', index, time0, texts, dt: gaps }]
}

export function toolCallDeltaStream(args, { index = 1, time = 1000, id = 'call-1', name } = {}) {
  const prefix = name === undefined ? [] : [{ type: 'chunk', time, chunk: { type: 'tool-call-delta', index, id, name } }]
  return [
    ...prefix,
    ...args.map((part, i) => {
      const chunk = { type: 'tool-call-delta', index, id, argumentsDelta: part.text }
      if (part.name !== undefined) chunk.name = part.name
      return { type: 'chunk', time: part.at ?? time + i, chunk }
    }),
  ]
}

export function assistantMessage({
  turn = 1, step = 1, reasoning, text, content, stream, usage,
  interrupted = false, time,
} = {}) {
  const blocks = content ?? [
    ...(reasoning === undefined ? [] : [reasoningBlock(reasoning)]),
    ...(text === undefined ? [] : [textBlock(text)]),
  ]
  const data = {
    turn,
    step,
    message: { role: 'assistant', content: blocks },
    stream: stream ?? [],
  }
  if (usage !== undefined) data.usage = usage
  if (interrupted) data.interrupted = true
  return sessionEvent('assistant/message', data, time)
}

export function assistantAttempt({ turn = 1, step = 1, stream = [], time } = {}) {
  return sessionEvent('assistant/attempt', { turn, step, stream }, time)
}

export function turnStart(turn = 1, time) {
  return sessionEvent('turn/start', { turn }, time)
}

export function turnEnd(turn = 1, reason = { kind: 'completed' }, time) {
  return sessionEvent('turn/end', { turn, reason }, time)
}

export function stepStart(turn = 1, step = 1, time) {
  return sessionEvent('step/start', { turn, step }, time)
}

export function stepEnd(turn = 1, step = 1, time) {
  return sessionEvent('step/end', { turn, step }, time)
}

export function toolCall({
  turn = 1, step = 1, callId = 'call-1', name = 'bash', args = '{}', time,
} = {}) {
  return sessionEvent('tool/call', {
    turn, step, callId, name, arguments: args,
  }, time)
}

export function toolResult({
  turn = 1, step = 1, callId = 'call-1', text = 'out', isError = false,
  error, meta, time,
} = {}) {
  const data = {
    turn,
    step,
    message: {
      role: 'tool',
      content: text === undefined ? [] : [textBlock(text)],
      source: { kind: 'tool', callId },
      isError,
    },
  }
  if (error !== undefined) data.error = error
  if (meta !== undefined) data.meta = meta
  return sessionEvent('tool/result', data, time)
}

export function userMessage({
  id = 'msg-1', source = 'user', text = 'hello', content, time,
} = {}) {
  return sessionEvent('user/message', {
    id,
    role: 'user',
    content: content ?? [textBlock(text)],
    source: { kind: source },
  }, time)
}

export function requestContext(contextWindow, time) {
  return sessionEvent('request/context', {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    contextWindow,
  }, time)
}

export function compactionStart({ compactionId = 'comp-1', turn = 1, time } = {}) {
  return sessionEvent('compaction/start', { compactionId, turn }, time)
}

export function compactionSummary({ compactionId = 'comp-1', text = 'summary', summary, time } = {}) {
  return sessionEvent('compaction/summary', {
    compactionId,
    summary: summary ?? [textBlock(text)],
    shadowedRange: { start: 0, end: 0 },
  }, time)
}

export function compactionEnd({ compactionId = 'comp-1', turn = 1, error, time } = {}) {
  const data = { compactionId, turn }
  if (error !== undefined) data.error = error
  return sessionEvent('compaction/end', data, time)
}

export function agentErrorPayload(agent, { turn = 1, step = 1, error = new Error('boom') } = {}) {
  return { agent, turn, step, error }
}
