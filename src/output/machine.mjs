// 输出状态机：单实例、同步 handler、mainAgent/main session 过滤。
// 零 DSH import：ctx 由 wire 注入，render/footer/stream/metrics/send/clock/prefsSnapshot 全部由 core 注入。
//
// 注入（见 design.md §2）：
//   createMachine({ logger, config:{toolSettleDelayMs,outputIntervalSec}, prefsSnapshot, send,
//                   clock, render, footer, stream, metrics })
//   stream  = { expandAssistantStream, isTokenDelta, firstRecordTime, firstTokenTime }
//   metrics = { computeTtft, computeTps, computeThinkingMs }
//   clock   = { now(), setTimeout(fn,ms), clearTimeout(handle) }

import {
  makeAssistant, makeAttempt, makeAsync, makeCompactStart, makeCompactSummary,
  makeResult, makeTool, makeToolResult, finalize,
} from './blocks.mjs'
import { cancelTimer, ensureTimer, isEmpty as fifoEmpty, push as fifoPush, spliceAll } from './fifo.mjs'
import { footerSeparator, joinSections } from './format.mjs'
import {
  beginBatch, claim, clearSteer, createLedger, discard, endBatch, failAll as ledgerFailAll,
  failClaimed as ledgerFailClaimed, firstPendingId, hasPending, markVisible, noteBatchLoss,
  register, size as ledgerSize,
} from './delivery.mjs'
import {
  adoptTargets as zeroAdoptTargets, clearAll as zeroClearAll, clearEmptyTarget as zeroClearEmptyTarget,
  clearSentTargets, effectiveSec as zeroEffectiveSec, endInteraction as zeroEndInteraction,
  noteTurn, noteUser, setCompaction, settleUser as zeroSettleUser, startInteraction,
} from './zero.mjs'
import { clearCalls, setHidden, setTool, takeCall } from './calls.mjs'
import { createSendChain } from './send-chain.mjs'
import {
  AUTO_WAKE_TEXT, BLOCKED_TEXT, DISCARD_TEXT, ERROR_TEXT, IDLE_TEXT, LOST_TEXT,
  STEER_OK_TEXT, steerFail,
} from './texts.mjs'

const N_SOURCES = new Set([
  'tool-jobs',
  'subagent-settled',
  'agent-message',
  'team-message',
  'webhook',
  'schedule',
])

const DEFAULT_CLOCK = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
}

const REQUIRED_FNS = ['prefsSnapshot', 'send', 'render', 'footer']

/**
 * @param {object} deps
 * @returns {object} Core 接口（design §3）+ inspect()（仅测试/调试，不属于冻结接口）
 */
export function createMachine(deps) {
  if (deps === null || typeof deps !== 'object') throw new Error('createMachine: missing deps')
  if (deps.logger === undefined || deps.logger === null) throw new Error('createMachine: missing logger')
  for (const name of REQUIRED_FNS) {
    if (typeof deps[name] !== 'function') throw new Error(`createMachine: missing ${name}`)
  }
  if (deps.stream === undefined || typeof deps.stream.expandAssistantStream !== 'function'
      || typeof deps.stream.firstRecordTime !== 'function') {
    throw new Error('createMachine: missing stream helpers')
  }
  if (deps.metrics === undefined
      || typeof deps.metrics.computeTtft !== 'function'
      || typeof deps.metrics.computeTps !== 'function'
      || typeof deps.metrics.computeThinkingMs !== 'function') {
    throw new Error('createMachine: missing metrics helpers')
  }
  const config = deps.config ?? {}
  const toolSettleDelayMs = config.toolSettleDelayMs
  const outputIntervalSec = config.outputIntervalSec
  if (!Number.isFinite(toolSettleDelayMs) || toolSettleDelayMs < 0) {
    throw new Error('createMachine: invalid toolSettleDelayMs')
  }
  if (!Number.isFinite(outputIntervalSec) || outputIntervalSec < 0 || outputIntervalSec > 86400) {
    throw new Error('createMachine: invalid outputIntervalSec')
  }

  const machine = {
    deps: { ...deps, clock: deps.clock ?? DEFAULT_CLOCK },
    ctx: null,
    disposer: undefined,
    disposers: [],
    mainAgent: null,
    status: 'idle',
    runAnchor: null,
    directWake: null,
    delivery: createLedger(),
    zero: zeroClearAll(),
    openBlocks: [],
    fifo: { items: [], timer: null },
    configuredSec: outputIntervalSec,
    toolSettleDelayMs,
    calls: new Map(),
    metrics: {
      ctxWindow: undefined,
      lastUsage: undefined,
      latest: null,
      stepStartAt: undefined,
      firstStreamRecordAt: undefined,
    },
    lastErrorTurn: -1,
    closed: false,
    idSeq: 0,
    chain: createSendChain({ send: deps.send, logger: deps.logger }),
  }

  return {
    wire: (ctx) => wire(machine, ctx),
    inputBegin: (id, options) => inputBegin(machine, id, options),
    noteDirectWake: (id) => { machine.directWake = id },
    clearDirectWake: (id) => { if (machine.directWake === id) machine.directWake = null },
    inputDeliveryFailed: (id, reason) => inputDeliveryFailed(machine, id, reason),
    beginInputLossBatch: () => beginInputLossBatch(machine),
    endInputLossBatch: () => endInputLossBatch(machine),
    onInteractionStart: () => onInteractionStart(machine),
    isInteractionActive: (token) => machine.zero.interaction === token,
    onInteractionEnd: (token) => onInteractionEnd(machine, token),
    currentCtx: () => currentCtx(machine),
    setOutputInterval: (sec) => setOutputInterval(machine, sec),
    sendRealtime: (text) => enqueue(machine, text),
    attachMainAgent: (agent) => attachMainAgent(machine, agent),
    resetOutputState: () => resetOutputState(machine),
    closeOutput: () => closeOutput(machine),
    // 测试/调试专用：非冻结 Core 接口，core/其它模块不得使用（lead 2026-12-07 裁决）。
    inspect: () => inspect(machine),
  }
}

// ---------------------------------------------------------------- wire

function wire(machine, ctx) {
  if (machine.disposer !== undefined) return machine.disposer
  machine.ctx = ctx
  const disposers = []
  const on = (name, handler, options) => {
    disposers.push(ctx.on(name, handler, options))
  }

  on('session/event', (session, event) => {
    if (machine.mainAgent === null || session !== machine.mainAgent.session) return
    onSessionEvent(machine, event)
  })
  on('agent/status', ({ agent, status }) => {
    if (agent !== machine.mainAgent) return
    onStatus(machine, status)
  }, { prepend: true })
  on('agent/inbox/claimed', ({ agent, message }) => {
    if (agent !== machine.mainAgent) return
    onClaimed(machine, message)
  })
  on('agent/inbox/discarded', ({ agent, message }) => {
    if (agent !== machine.mainAgent) return
    onDiscarded(machine, message)
  })
  on('agent/error', ({ agent, turn }) => {
    if (agent !== machine.mainAgent) return
    reportErrorOnce(machine, turn, { kind: 'error' })
  })
  on('agent/disposed', ({ agent }) => {
    if (agent !== machine.mainAgent) return
    resetOutputState(machine)
  })

  machine.disposers = disposers
  machine.disposer = () => {
    for (const dispose of machine.disposers.splice(0)) {
      if (typeof dispose === 'function') dispose()
    }
  }
  return machine.disposer
}

function onSessionEvent(machine, event) {
  switch (event.type) {
    case 'assistant/message': return onAssistantMessage(machine, event)
    case 'assistant/attempt': return onAssistantAttempt(machine, event)
    case 'tool/call': return onToolCall(machine, event)
    case 'tool/result': return onToolResult(machine, event)
    case 'step/start': return onStepStart(machine, event)
    case 'turn/start': return onTurnStart(machine, event)
    case 'turn/end': return onTurnEnd(machine, event)
    case 'user/message': return onUserMessage(machine, event)
    case 'request/context': return onRequestContext(machine, event)
    case 'compaction/start': return onCompactionStart(machine, event)
    case 'compaction/summary': return onCompactionSummary(machine, event)
    case 'compaction/end': return onCompactionEnd(machine, event)
    default:
      // compaction/prune、job/settled、step/end、agent/assistant-stream、system/message 等忽略
      return undefined
  }
}

// ---------------------------------------------------------------- blocks / windows

function nextId(machine) {
  machine.idSeq += 1
  return machine.idSeq
}

function latestSnapshot(machine) {
  const latest = machine.metrics.latest
  return latest === null ? {} : { ...latest }
}

function startWindow(machine, block) {
  if (machine.toolSettleDelayMs === 0) {
    emitClose(machine, block)
    return
  }
  block.deadline = machine.deps.clock.now() + machine.toolSettleDelayMs
  block.timer = machine.deps.clock.setTimeout(() => emitClose(machine, block), machine.toolSettleDelayMs)
}

function closeBlock(machine, block) {
  if (block.closed) return null
  block.closed = true
  machine.deps.clock.clearTimeout(block.timer)
  const index = machine.openBlocks.indexOf(block)
  if (index !== -1) machine.openBlocks.splice(index, 1)
  const item = finalize(block, machine.deps)
  if (item === null && block.kind === 'assistant') clearEmptyTarget(machine, block.id)
  return item
}

function emit(machine, block) {
  const item = finalize(block, machine.deps)
  if (item !== null) pushItem(machine, item)
}

function emitClose(machine, block) {
  const item = closeBlock(machine, block)
  if (item !== null) pushItem(machine, item)
}

function drainOpenBlocks(machine) {
  for (const block of [...machine.openBlocks]) {
    const item = closeBlock(machine, block)
    if (item !== null) machine.fifo.items.push(item)
  }
}

function pushItem(machine, item) {
  if (item === null) return
  fifoPush(machine.fifo, item)
  pump(machine)
}

function warnIfOpenB(machine) {
  if (machine.openBlocks.some(block => block.kind === 'tool')) {
    machine.deps.logger.warn('tool block still open at boundary')
  }
}

// ---------------------------------------------------------------- zero / delivery

function settleUser(machine) {
  zeroSettleUser(machine.zero, ledgerSize(machine.delivery) === 0)
}

function adoptTargets(machine, assistant) {
  zeroAdoptTargets(machine.zero, assistant.id, ledgerSize(machine.delivery) === 0)
}

function clearEmptyTarget(machine, assistantId) {
  const result = zeroClearEmptyTarget(machine.zero, assistantId)
  if (result.userCleared) settleUser(machine)
}

function failClaimed(machine) {
  if (ledgerFailClaimed(machine.delivery)) enqueue(machine, LOST_TEXT)
}

function failAll(machine) {
  if (ledgerFailAll(machine.delivery)) enqueue(machine, DISCARD_TEXT)
}

function hasPendingDelivery(machine) {
  return hasPending(machine.delivery)
}

function firstPendingOrdinaryId(machine) {
  return firstPendingId(machine.delivery)
}

function clearSteerEntries(machine) {
  clearSteer(machine.delivery)
}

// ---------------------------------------------------------------- session handlers

function onAssistantMessage(machine, event) {
  const data = event.data
  const records = machine.deps.stream.expandAssistantStream(data.stream)
  let blockMetrics
  if (data.interrupted === true) {
    blockMetrics = latestSnapshot(machine)
  } else {
    recordFirstStream(machine, records)
    blockMetrics = messageMetrics(machine, event, records)
  }
  const thinkingMs = machine.deps.metrics.computeThinkingMs(records, event.time)
  const assistant = makeAssistant(nextId(machine), event, thinkingMs, blockMetrics)
  failClaimed(machine)
  settleUser(machine)
  adoptTargets(machine, assistant)
  machine.openBlocks.push(assistant)
  startWindow(machine, assistant)
}

function onAssistantAttempt(machine, event) {
  const data = event.data
  const records = machine.deps.stream.expandAssistantStream(data.stream)
  recordFirstStream(machine, records)
  emit(machine, makeAttempt(nextId(machine), records, latestSnapshot(machine)))
}

function onToolCall(machine, event) {
  const call = event.data
  if (call.name === 'ask_user_question') {
    setHidden(machine.calls, call.callId)
    return
  }
  const now = machine.deps.clock.now()
  const assistant = machine.openBlocks.find(block => block.kind === 'assistant')
  if (assistant !== undefined
      && call.turn === assistant.turn
      && call.step === assistant.step
      && now < assistant.deadline) {
    assistant.segments.push({ callId: call.callId, name: call.name, argsRaw: call.arguments })
    setTool(machine.calls, call.callId, call.name, assistant.id)
    return
  }
  if (assistant !== undefined) {
    if (now < assistant.deadline) {
      machine.deps.logger.warn('tool/call outside A turn/step window')
    }
    emitClose(machine, assistant)
  }
  const tool = makeTool(nextId(machine), call, latestSnapshot(machine))
  setTool(machine.calls, call.callId, call.name, tool.id)
  machine.openBlocks.push(tool)
  startWindow(machine, tool)
}

function onToolResult(machine, event) {
  const data = event.data
  const callId = data.message?.source?.callId
  if (callId === undefined || callId === null) {
    machine.deps.logger.warn('orphan tool/result: missing callId')
    return
  }
  const looked = takeCall(machine.calls, callId)
  if (!looked.found) {
    machine.deps.logger.warn('orphan tool/result', { callId })
    return
  }
  if (looked.record === null) return // 问卷哨兵：静默
  const result = makeToolResult(data)
  const emitResult = () => {
    emit(machine, makeResult(nextId(machine), looked.record, result, latestSnapshot(machine)))
  }
  const block = machine.openBlocks.find(candidate => candidate.id === looked.record.ownerId)
  if (block === undefined) {
    emitResult()
    return
  }
  const now = machine.deps.clock.now()
  if (block.kind === 'assistant') {
    if (now >= block.deadline) {
      emitClose(machine, block)
      emitResult()
      return
    }
    const segment = block.segments.find(candidate => candidate.callId === callId)
    if (segment === undefined) {
      machine.deps.logger.warn('tool result without segment', { callId })
      emitResult()
      return
    }
    segment.result = result
    return
  }
  // B
  if (now < block.deadline) {
    block.result = result
    emitClose(machine, block)
    return
  }
  emitClose(machine, block)
  emitResult()
}

function onStepStart(machine, event) {
  warnIfOpenB(machine)
  drainOpenBlocks(machine)
  if (zeroEffectiveSec(machine.zero, machine.configuredSec) === 0) flush(machine, 'running')
  else pump(machine)
  beginStep(machine, event.time ?? machine.deps.clock.now())
}

function onTurnStart(machine, event) {
  setCompaction(machine.zero, false) // 缺失 compaction/end 的兜底
  noteTurn(machine.zero)
  warnIfOpenB(machine)
  drainOpenBlocks(machine)
  flush(machine, 'running')
}

function onTurnEnd(machine, event) {
  const data = event.data
  reportErrorOnce(machine, data.turn, data.reason)
  if (data.reason?.kind === 'blocked' && hasPendingDelivery(machine)) {
    enqueue(machine, BLOCKED_TEXT)
  }
  failClaimed(machine)
  if (machine.zero.user !== undefined) {
    machine.zero.user.hasVisible = false
    settleUser(machine)
  }
  if (machine.zero.turn !== undefined) {
    if (machine.zero.turn.targetAId === null) machine.zero.turn = undefined
    else machine.zero.turn.open = false
  }
  clearCalls(machine.calls)
}

function onUserMessage(machine, event) {
  const message = event.data // user/message 的 data 就是 UserMessage 本体
  const source = message.source?.kind
  if (source === 'user') {
    if (markVisible(machine.delivery, message.id) && machine.zero.user !== undefined) {
      machine.zero.user.hasVisible = true
    }
    return
  }
  if (source === 'compact-checkpoint') return
  if (!N_SOURCES.has(source)) return
  emit(machine, makeAsync(nextId(machine), message, source, latestSnapshot(machine)))
}

function onRequestContext(machine, event) {
  machine.metrics.ctxWindow = event.data.contextWindow
}

function onCompactionStart(machine) {
  setCompaction(machine.zero, true)
  restart(machine) // 先发旧 FIFO，避免 K_start 混入旧聚合
  emit(machine, makeCompactStart(nextId(machine), latestSnapshot(machine)))
}

function onCompactionSummary(machine, event) {
  if (machine.zero.compaction !== true) return
  emit(machine, makeCompactSummary(nextId(machine), event.data.summary, latestSnapshot(machine)))
}

function onCompactionEnd(machine) {
  if (machine.zero.compaction !== true) return
  setCompaction(machine.zero, false)
  restart(machine)
}

// ---------------------------------------------------------------- agent handlers

function onStatus(machine, next) {
  if (next === machine.status) return
  if (next === 'running') {
    machine.status = 'running'
    const direct = machine.directWake
    machine.directWake = null // 翻转即消费
    const fallback = firstPendingOrdinaryId(machine)
    if (direct !== null || fallback !== null) {
      machine.runAnchor = direct ?? fallback
    } else {
      machine.runAnchor = null
      enqueue(machine, AUTO_WAKE_TEXT)
    }
    return
  }

  // running -> idle
  machine.status = 'idle'
  machine.runAnchor = null
  machine.directWake = null
  machine.zero = zeroClearAll()
  clearSteerEntries(machine)
  failClaimed(machine)
  const hadB = machine.openBlocks.some(block => block.kind === 'tool')
  if (hadB) machine.deps.logger.warn('tool block still open at idle')
  drainOpenBlocks(machine)
  clearCalls(machine.calls)
  if (hadB) {
    flush(machine, 'running') // 空 FIFO：取消 timer 后 no-op
    enqueue(machine, IDLE_TEXT)
  } else if (!flush(machine, 'idle')) {
    enqueue(machine, IDLE_TEXT)
  }
}

function onClaimed(machine, message) {
  const looked = claim(machine.delivery, message.id)
  if (!looked.found) return
  if (looked.entry.claimed) return // 重复 claim：no-op，不得二次发成功气泡
  looked.entry.claimed = true
  looked.entry.steer = false // claim 后不再用插话失败文案
  if (message.id === machine.runAnchor) return
  enqueue(machine, STEER_OK_TEXT)
}

function onDiscarded(machine, message) {
  if (!discard(machine.delivery, message.id)) return
  settleUser(machine)
  if (machine.delivery.lossBatch !== null) noteBatchLoss(machine.delivery)
  else enqueue(machine, DISCARD_TEXT)
}

function reportErrorOnce(machine, turn, reason) {
  if (reason === undefined || reason === null || reason.kind !== 'error') return
  if (turn > machine.lastErrorTurn) {
    const detail = typeof reason.error?.message === 'string' ? reason.error.message.trim() : ''
    machine.deps.logger.warn(`turn ${turn} failed${detail ? `: ${detail}` : ''}`)
    enqueue(machine, ERROR_TEXT)
    machine.lastErrorTurn = turn
  }
}

// ---------------------------------------------------------------- metrics

function recordFirstStream(machine, records) {
  if (records.length === 0) return
  const time = machine.deps.stream.firstRecordTime(records)
  if (!Number.isFinite(time)) return
  const current = machine.metrics.firstStreamRecordAt
  if (current === undefined || time < current) machine.metrics.firstStreamRecordAt = time
}

function beginStep(machine, at) {
  machine.metrics.stepStartAt = at
  machine.metrics.firstStreamRecordAt = undefined
}

function messageMetrics(machine, event, records) {
  const ttft = machine.deps.metrics.computeTtft(machine.metrics.stepStartAt, machine.metrics.firstStreamRecordAt)
  const tps = machine.deps.metrics.computeTps(records, event.time, event.data.usage?.outputTokens)
  machine.metrics.latest = { ttft, tps }
  if (event.data.usage !== undefined) machine.metrics.lastUsage = event.data.usage
  return { ...machine.metrics.latest }
}

function clearMetrics(machine) {
  machine.metrics.ctxWindow = undefined
  machine.metrics.lastUsage = undefined
  machine.metrics.latest = null
  machine.metrics.stepStartAt = undefined
  machine.metrics.firstStreamRecordAt = undefined
}

function currentCtx(machine) {
  const { ctx, mainAgent } = machine
  if (ctx === null || ctx === undefined || mainAgent === null || mainAgent === undefined) return {}
  const read = (fn) => {
    try { return fn() } catch { return undefined }
  }
  const view = read(() => ctx.sessionProjections.snapshot(mainAgent.session, ['contextPressure'])?.values?.contextPressure)
  const fallback = read(() => ctx.tokenMeter.contextPressure(mainAgent.session))
  const lastUsage = machine.metrics.lastUsage
  let used = view?.projectedTokens ?? view?.pressureTokens ?? fallback?.pressureTokens
  if (used === undefined && lastUsage !== undefined) {
    used = (lastUsage.inputTokens ?? 0) + (lastUsage.cacheReadTokens ?? 0) + (lastUsage.cacheWriteTokens ?? 0)
  }
  let window = machine.metrics.ctxWindow ?? view?.contextWindow ?? fallback?.contextWindow
  if (!Number.isFinite(used) || used < 0) used = undefined
  if (!Number.isFinite(window) || window <= 0) window = undefined
  const result = {}
  if (used !== undefined) result.used = used
  if (window !== undefined) result.window = window
  return result
}

// ---------------------------------------------------------------- fifo / flush

function pump(machine) {
  const sec = zeroEffectiveSec(machine.zero, machine.configuredSec)
  if (sec === 0) {
    cancelTimer(machine)
    if (!fifoEmpty(machine.fifo)) flush(machine)
    return
  }
  if (!fifoEmpty(machine.fifo)) {
    ensureTimer(machine, sec, () => flush(machine, machine.status))
  }
}

function restart(machine) {
  cancelTimer(machine)
  pump(machine)
}

function flush(machine, footerStatus = machine.status) {
  cancelTimer(machine)
  if (fifoEmpty(machine.fifo)) return false
  const batch = spliceAll(machine.fifo)
  const last = batch[batch.length - 1]
  const prefs = machine.deps.prefsSnapshot()
  const text = joinSections(batch.map(item => item.text), prefs)
    + footerSeparator(prefs)
    + machine.deps.footer(footerStatus, currentCtx(machine), last.metrics)
  enqueue(machine, text)
  clearSentTargets(machine.zero, new Set(batch.map(item => item.id)))
  return true
}

function enqueue(machine, text) {
  if (machine.closed) {
    machine.deps.logger.warn('enqueue after close')
    return Promise.resolve(false)
  }
  return machine.chain.enqueue(text)
}

// ---------------------------------------------------------------- Core 接口

function inputBegin(machine, id, options = {}) {
  if (machine.closed) return false
  if (machine.delivery.entries.has(id)) {
    machine.deps.logger.warn('inputBegin: duplicate message id')
    return true
  }
  register(machine.delivery, id, {
    claimed: false,
    steer: Boolean(options.steer) && machine.status === 'running',
  })
  noteUser(machine.zero)
  restart(machine)
  return true
}

function inputDeliveryFailed(machine, id, reason) {
  const entry = machine.delivery.entries.get(id)
  if (entry === undefined) return
  machine.delivery.entries.delete(id)
  if (machine.directWake === id) machine.directWake = null
  enqueue(machine, entry.steer ? steerFail(reason) : LOST_TEXT)
  settleUser(machine)
}

function beginInputLossBatch(machine) {
  if (machine.delivery.lossBatch !== null) {
    machine.deps.logger.warn('input loss batch already active')
    return
  }
  beginBatch(machine.delivery)
}

function endInputLossBatch(machine) {
  const lost = endBatch(machine.delivery)
  if (lost === true) enqueue(machine, DISCARD_TEXT)
}

function onInteractionStart(machine) {
  const token = {}
  if (machine.zero.interaction !== undefined) {
    machine.deps.logger.warn('interaction already active')
  }
  startInteraction(machine.zero, token)
  restart(machine)
  return token
}

function onInteractionEnd(machine, token) {
  if (!zeroEndInteraction(machine.zero, token)) return false
  restart(machine)
  return true
}

function setOutputInterval(machine, sec) {
  machine.configuredSec = sec
  restart(machine)
}

function attachMainAgent(machine, agent) {
  if (machine.mainAgent === agent) {
    machine.deps.logger.warn('attachMainAgent: same agent')
    return
  }
  if (machine.mainAgent !== null) resetOutputState(machine)
  machine.mainAgent = agent
  machine.status = agent.status
}

function resetOutputState(machine) {
  machine.runAnchor = null
  machine.directWake = null
  for (const block of [...machine.openBlocks]) {
    block.closed = true
    machine.deps.clock.clearTimeout(block.timer)
  }
  machine.openBlocks.length = 0
  machine.fifo.items.length = 0
  cancelTimer(machine)
  machine.zero = zeroClearAll()
  failAll(machine)
  machine.delivery.lossBatch = null
  clearCalls(machine.calls)
  clearMetrics(machine)
  machine.mainAgent = null
  machine.status = 'idle'
  machine.lastErrorTurn = -1
  // configuredSec / chain / closed 保留
}

function closeOutput(machine) {
  if (machine.closed) return
  failAll(machine) // 失败提示在 closed 置位前入队（close 路径不保证可见，见 design）
  machine.closed = true
  machine.chain.close()
  resetOutputState(machine)
}

// ---------------------------------------------------------------- inspect（测试/调试）

/**
 * 测试/调试专用内部快照：**非冻结 Core 接口**，core/foundation/其它模块不得使用。
 * 只用于 output 单测断言状态转移；生产路径不得依赖其字段。
 */
function inspect(machine) {
  return {
    status: machine.status,
    mainAgent: machine.mainAgent,
    runAnchor: machine.runAnchor,
    directWake: machine.directWake,
    configuredSec: machine.configuredSec,
    closed: machine.closed,
    delivery: {
      size: ledgerSize(machine.delivery),
      pending: hasPending(machine.delivery),
      batch: machine.delivery.lossBatch,
      ids: [...machine.delivery.entries.keys()],
    },
    zero: {
      user: machine.zero.user === undefined ? undefined : { ...machine.zero.user },
      turn: machine.zero.turn === undefined ? undefined : { ...machine.zero.turn },
      interaction: machine.zero.interaction,
      compaction: machine.zero.compaction,
    },
    openBlocks: machine.openBlocks.map(block => ({
      id: block.id,
      kind: block.kind,
      closed: block.closed,
      deadline: block.deadline,
      segments: block.kind === 'assistant' ? block.segments.length : undefined,
      hasResult: block.kind === 'tool' ? block.result !== undefined : undefined,
    })),
    fifo: machine.fifo.items.map(item => ({ id: item.id, text: item.text, metrics: { ...item.metrics } })),
    timer: machine.fifo.timer,
    metrics: {
      ctxWindow: machine.metrics.ctxWindow,
      lastUsage: machine.metrics.lastUsage,
      latest: machine.metrics.latest === null ? null : { ...machine.metrics.latest },
      stepStartAt: machine.metrics.stepStartAt,
      firstStreamRecordAt: machine.metrics.firstStreamRecordAt,
    },
    calls: machine.calls.size,
    lastErrorTurn: machine.lastErrorTurn,
  }
}

