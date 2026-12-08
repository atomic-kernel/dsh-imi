// A/B/C/E/N/K 统一构造、join、attemptTexts、finalize。构造/join 是纯函数；
// finalize 只读取注入的 render/prefsSnapshot，不读 machine、不 emit。
// id/metrics/thinkingMs 由 machine 传入。

export function joinContent(content, wantedType) {
  return content.filter(block => block.type === wantedType).map(block => block.text).join('\n')
}

export function makeAssistant(id, event, thinkingMs, blockMetrics) {
  const data = event.data
  const content = data.message.content
  return {
    id,
    kind: 'assistant',
    turn: data.turn,
    step: data.step,
    reasoningText: joinContent(content, 'reasoning'),
    text: joinContent(content, 'text'),
    thinkingMs,
    segments: [],
    metrics: { ...blockMetrics },
    deadline: 0,
    timer: null,
    closed: false,
  }
}

export function makeTool(id, call, metrics) {
  return {
    id,
    kind: 'tool',
    name: call.name,
    argsRaw: call.arguments,
    result: undefined,
    metrics: { ...metrics },
    deadline: 0,
    timer: null,
    closed: false,
  }
}

export function makeResult(id, record, result, metrics) {
  return { id, kind: 'result', name: record.name, result, metrics: { ...metrics } }
}

export function makeAttempt(id, records, metrics) {
  const { reasoningText, text } = attemptTexts(records)
  return { id, kind: 'attempt', reasoningText, text, metrics: { ...metrics } }
}

export function makeAsync(id, message, source, metrics) {
  return { id, kind: 'async', source, text: joinContent(message.content, 'text'), metrics: { ...metrics } }
}

export function makeCompactStart(id, metrics) {
  return { id, kind: 'compact', phase: 'start', metrics: { ...metrics } }
}

export function makeCompactSummary(id, blocks, metrics) {
  return {
    id,
    kind: 'compact',
    phase: 'summary',
    summaryText: joinContent(blocks, 'text'),
    metrics: { ...metrics },
  }
}

/**
 * attempt stream 分组：chunk.index 首次出现顺序；组内 concat、组间 '\n'；
 * 忽略 tool-call delta 与空文本；无 block-end fallback。
 * @param {Array<{ time: number, chunk: object }>} records
 * @returns {{ reasoningText: string, text: string }}
 */
export function attemptTexts(records) {
  const reasoning = new Map()
  const text = new Map()
  for (const record of records) {
    const chunk = record.chunk
    if (chunk.type === 'reasoning-delta' && chunk.text !== '') {
      reasoning.set(chunk.index, (reasoning.get(chunk.index) ?? '') + chunk.text)
    } else if (chunk.type === 'text-delta' && chunk.text !== '') {
      text.set(chunk.index, (text.get(chunk.index) ?? '') + chunk.text)
    }
  }
  return { reasoningText: joinGroups(reasoning), text: joinGroups(text) }
}

function joinGroups(groups) {
  return [...groups.values()].filter(value => value !== '').join('\n')
}

/** 工具结果整形：error 只保留 name/code/reason；meta 原样。 */
export function makeToolResult(data) {
  const error = data.error == null
    ? undefined
    : {
        name: data.error.name,
        code: data.error.code,
        ...data.error.reason === undefined ? {} : { reason: data.error.reason },
      }
  return {
    text: joinContent(data.message.content, 'text'),
    isError: data.error != null || data.message.isError === true,
    error,
    meta: data.meta,
  }
}

/** 唯一 FIFO 入口；render 为空 = 隐藏块。 */
export function finalize(block, deps) {
  const text = deps.render(block, deps.prefsSnapshot())
  if (text === undefined || text === null) return null
  if (String(text).trim() === '') return null
  return { id: block.id, text, metrics: { ...block.metrics } }
}
