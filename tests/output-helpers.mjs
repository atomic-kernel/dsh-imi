// output 单测共享 harness（不是测试文件本身）：fake clock/ctx/send/render/footer/metrics。
// 不依赖 presentation/foundation 的实现文件。

import { createMachine } from '../dist/output/machine.js'
import { createMachineEventPump } from './helpers/machine-event-pump.mjs'

export function createClock(start = 1000) {
  let now = start
  let seq = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const handle = ++seq
      timers.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeout(handle) { timers.delete(handle) },
    advance(ms) {
      now += ms
      for (;;) {
        let due = null
        for (const [handle, timer] of timers) {
          if (timer.at <= now && (due === null || timer.at < due.timer.at)) {
            due = { handle, timer }
          }
        }
        if (due === null) break
        timers.delete(due.handle)
        due.timer.fn()
      }
    },
    pending: () => timers.size,
  }
}

export function createCtx(options = {}) {
  const handlers = new Map()
  const ctx = {
    on(name, fn, onOptions) {
      const list = handlers.get(name) ?? []
      if (onOptions?.prepend === true) list.unshift(fn)
      else list.push(fn)
      handlers.set(name, list)
      return () => {
        const index = list.indexOf(fn)
        if (index !== -1) list.splice(index, 1)
      }
    },
    dispatch(name, ...args) {
      for (const fn of [...(handlers.get(name) ?? [])]) fn(...args)
    },
    handlers,
    // 0.2.2-rc.5 只有 snapshot()；`projectionsApi: 'getProjections'` 覆盖 0.3.0-rc.1 分支。
    // 方法形式 + this 标记：machine 若改成裸函数引用（丢 this）会在此抛错。
    sessionProjections: {
      marker: 'bound',
      [options.projectionsApi === 'getProjections' ? 'getProjections' : 'snapshot'](session, keys) {
        if (this.marker !== 'bound') throw new Error('sessionProjections this lost')
        return options.projection
          ? options.projection(session, keys)
          : { values: {} }
      },
    },
    tokenMeter: {
      contextPressure: (session) => options.tokenMeter
        ? options.tokenMeter(session)
        : undefined,
    },
  }
  return ctx
}

export function defaultRender(block) {
  switch (block.kind) {
    case 'assistant':
      return [block.reasoningText, block.text, ...block.segments.map(segment => `[${segment.name}]`)]
        .filter(value => value !== undefined && value !== '')
        .join('\n')
    case 'tool':
      return block.unfinished === true ? `unfinished-tool:${block.name}` : `[tool] ${block.name}`
    case 'result':
      return `[result] ${block.name}`
    case 'attempt':
      return `[attempt] ${block.reasoningText} ${block.text}`.trim()
    case 'async':
      return `[${block.source}] ${block.text}`
    case 'turn-end':
      return block.text
    case 'compact':
      if (block.phase === 'start') return '[压缩] 已开始压缩。'
      return block.phase === 'abort' ? '[压缩] 压缩已中止。' : (block.summaryText ?? '')
    case 'unexpected':
      return `${block.variant === 'call' ? 'unexpected-call' : 'unexpected-result'}:${block.name}`
    default:
      return ''
  }
}

function defaultTtft(stepStartAt, firstStreamRecordAt) {
  if (!Number.isFinite(stepStartAt) || !Number.isFinite(firstStreamRecordAt)) return undefined
  if (firstStreamRecordAt < stepStartAt) return undefined
  return firstStreamRecordAt - stepStartAt
}

export function createHarness(options = {}) {
  const clock = options.clock ?? createClock()
  const sent = []
  const warnings = []
  // 回合异常结束时的撤回（status-flow §3.3）：默认只记录；测试用 h.discarded(id) 模拟宿主的 discarded。
  const withdrawn = []
  const sendResult = options.sendResult ?? (() => true)
  const deps = {
    logger: { warn: (...args) => warnings.push(args) },
    config: {
      toolSettleDelayMs: options.toolSettleDelayMs ?? 500,
      outputIntervalSec: options.outputIntervalSec ?? 0,
    },
    prefsSnapshot: options.prefsSnapshot ?? (() => ({})),
    send: options.send ?? (async (text) => {
      sent.push(text)
      return sendResult(text, sent)
    }),
    render: options.render ?? defaultRender,
    footer: options.footer ?? ((status) => `footer:${status}`),
    stream: options.stream ?? {
      expandAssistantStream: records => records,
      firstRecordTime: records => records.length === 0
        ? undefined
        : Math.min(...records.map(record => record.time)),
    },
    metrics: options.metrics ?? {
      computeTtft: defaultTtft,
      computeTps: () => undefined,
      computeThinkingMs: () => undefined,
    },
    clock,
    withdraw: options.withdraw ?? ((id) => {
      withdrawn.push(id)
      return true
    }),
  }
  const ctx = createCtx(options.ctx)
  // M3：machine 事件经同步泵消费（真实运行时归事件循环；见 helpers/machine-event-pump.mjs）
  const pump = createMachineEventPump()
  const machine = createMachine({ ...deps, pushEvent: pump.push })
  pump.attach(machine)
  machine.wire(ctx)
  const agent = options.agent ?? { session: { id: 'main' }, status: options.agentStatus ?? 'idle' }
  if (options.attach !== false) machine.attachMainAgent(agent)

  const status = (next) => ctx.dispatch('agent/status', { agent, status: next })
  const emitSession = (event) => ctx.dispatch('session/event', agent.session, event)
  const emitAgent = (name, payload = {}) => ctx.dispatch(name, { agent, ...payload })

  const api = {
    machine, ctx, deps, sent, warnings, clock, agent, status, emitSession, emitAgent,
    withdrawn,
    inspect: () => machine.inspect(),
    turnStart: (turn = 1) => emitSession({ type: 'turn/start', time: clock.now(), data: { turn } }),
    stepStart: (turn = 1, step = 1) => emitSession({ type: 'step/start', time: clock.now(), data: { turn, step } }),
    stepEnd: (turn = 1, step = 1) => emitSession({ type: 'step/end', time: clock.now(), data: { turn, step } }),
    turnEnd: (turn = 1, reason = { kind: 'completed' }) => emitSession({ type: 'turn/end', time: clock.now(), data: { turn, reason } }),
    assistantMessage: (input = {}) => {
      const {
        turn = 1, step = 1, text = 'hi', reasoning, interrupted = false,
        stream = [], usage, content, time = clock.now(),
      } = input
      const blocks = content ?? [
        ...reasoning === undefined ? [] : [{ type: 'reasoning', text: reasoning }],
        ...text === undefined ? [] : [{ type: 'text', text }],
      ]
      const data = { turn, step, message: { content: blocks }, stream }
      if (interrupted) data.interrupted = true
      if (usage !== undefined) data.usage = usage
      return emitSession({ type: 'assistant/message', time, data })
    },
    assistantAttempt: (input = {}) => {
      const { turn = 1, step = 1, stream = [], time = clock.now() } = input
      return emitSession({ type: 'assistant/attempt', time, data: { turn, step, stream } })
    },
    toolCall: (input = {}) => {
      const { turn = 1, step = 1, callId = 'c1', name = 'bash', args = '{}', time = clock.now() } = input
      return emitSession({ type: 'tool/call', time, data: { turn, step, callId, name, arguments: args } })
    },
    toolResult: (input = {}) => {
      const { turn = 1, step = 1, callId = 'c1', text = 'out', isError = false,
        error, meta, time = clock.now() } = input
      const data = {
        turn,
        step,
        message: { role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', callId }, isError },
      }
      if (error !== undefined) data.error = error
      if (meta !== undefined) data.meta = meta
      return emitSession({ type: 'tool/result', time, data })
    },
    userMessage: (input = {}) => {
      const { id = 'm1', source = 'user', text = 'hello', content } = input
      return emitSession({
        type: 'user/message',
        time: clock.now(),
        data: { id, role: 'user', content: content ?? [{ type: 'text', text }], source: { kind: source } },
      })
    },
    requestContext: (contextWindow) => emitSession({
      type: 'request/context', time: clock.now(), data: { provider: 'p', model: 'm', contextWindow },
    }),
    compactionStart: () => emitSession({
      type: 'compaction/start', time: clock.now(), data: { compactionId: 'c', turn: null },
    }),
    compactionSummary: (summary) => emitSession({
      type: 'compaction/summary', time: clock.now(),
      data: { compactionId: 'c', summary: summary ?? [{ type: 'text', text: 'S' }], shadowedRange: { start: 0, end: 0 } },
    }),
    compactionEnd: () => emitSession({
      type: 'compaction/end', time: clock.now(), data: { compactionId: 'c', turn: null },
    }),
    claimed: (id) => emitAgent('agent/inbox/claimed', { message: { id }, turn: 1 }),
    discarded: (id) => emitAgent('agent/inbox/discarded', { message: { id } }),
    agentError: (turn = 1) => emitAgent('agent/error', { turn, step: 1, error: new Error('x') }),
    disposed: () => emitAgent('agent/disposed'),
  }
  // 便捷：等发送链微任务排空
  api.settle = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }
  return api
}

export async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}
