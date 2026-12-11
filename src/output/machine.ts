// 输出状态机：单实例、mainAgent/main session 过滤（在 handleHostEvent 内）。
// 零 DSH import：ctx 由 wire 注入，render/footer/stream/metrics/send/pushEvent/clock/prefsSnapshot
// 全部由 core 注入。
//
// 事件驱动（M3，design output-flow §1-§3）：wire 的 host 监听与内部 timer 只入队
// （pushEvent），不改状态；状态变更只发生在消费方法 handleHostEvent/handleTick 内
// （由事件循环串行调用，与 lifecycle dispatchEvent 的分发一致）。handler 全同步，
// 无 await 需求（纪律 3 天然满足）。
//
// 注入（见 design.md §2）：
//   createMachine({ logger, config:{toolSettleDelayMs,outputIntervalSec}, prefsSnapshot, send,
//                   pushEvent, clock, render, footer, stream, metrics })
//   stream  = { expandAssistantStream, isTokenDelta, firstRecordTime, firstTokenTime }
//   metrics = { computeTtft, computeTps, computeThinkingMs }
//   clock   = { now(), setTimeout(fn,ms), clearTimeout(handle) }
//   pushEvent(event) = 把 machine 的事件源推回事件队列：host 监听事件
//   { type:'host', name, args }、timer 到点 { type:'tick', kind, id? }（§2 事件形状
//   见 docs/impl/m3-machine-events.md）；send actor 的 { type:'sent' } 由
//   send-actor.ts 自行回队，machine 经 onSent(seq,ok) 钩子透传（消费在 lifecycle
//   dispatchEvent 的 sent case：machine 先、interactions 后）。
//
// 宿主事件载荷视图：session/event、agent/status 等事件 payload 是宿主对象，
// 消费点（handleHostEvent / 各 onXxx）以局部 view interface 一次收窄——
// 与 .mjs 版同信任级别，不新增运行时校验。

import type { CoreEvent, HostEvent, TickEvent } from '../events/queue.js'
import type { HostContext, Agent, Logger } from '../host.js'
import {
  makeAssistant, makeAttempt, makeAsync, makeCompactStart, makeCompactSummary,
  makeResult, makeTool, makeToolResult, finalize,
  type Block, type FifoItem, type BlockMetrics, type ToolResult,
  type AssistantMessageData, type AssistantMessageEvent,
  type ToolCallData, type ToolResultData, type Usage,
  type AssistantBlock, type ToolBlock, type UserMessageData,
} from './blocks.js'
import { cancelTimer, ensureTimer, isEmpty as fifoEmpty, push as fifoPush, spliceAll, type FifoState } from './fifo.js'
import { footerSeparator, joinSections } from './format.js'
import {
  beginBatch, claim, clearSteer, createLedger, discard, endBatch, failAll as ledgerFailAll,
  failClaimed as ledgerFailClaimed, firstPendingId, hasPending, markVisible, noteBatchLoss,
  register, size as ledgerSize,
  type Ledger,
} from './delivery.js'
import {
  adoptTargets as zeroAdoptTargets, clearAll as zeroClearAll, clearEmptyTarget as zeroClearEmptyTarget,
  clearSentTargets, effectiveSec as zeroEffectiveSec, endInteraction as zeroEndInteraction,
  noteTurn, noteUser, setCompaction, settleUser as zeroSettleUser, startInteraction,
  type InteractionToken, type ZeroState,
} from './zero.js'
export type { InteractionToken } from './zero.js'
import { clearCalls, setHidden, setTool, takeCall, type CallRecord } from './calls.js'
import { createSendActor, type SendActor } from '../events/send-actor.js'
import {
  AUTO_WAKE_TEXT, BLOCKED_TEXT, DISCARD_TEXT, ERROR_TEXT, IDLE_TEXT, LOST_TEXT,
  STEER_OK_TEXT, steerFail,
} from './texts.js'
import type { ExpandedRecord } from './stream.js'
import type { RenderPrefs } from './render.js'
import type { FooterCtx, FooterMetrics } from './footer.js'

const N_SOURCES = new Set([
  'tool-jobs',
  'subagent-settled',
  'agent-message',
  'team-message',
  'webhook',
  'schedule',
])

/** clock 注入面（timer 句柄是不透明值；测试注入 fake clock）。 */
export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const DEFAULT_CLOCK: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  // Node 的 clearTimeout 声明不含 null/unknown；运行时两者均为 no-op（既有行为）。
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** stream 助手注入面（src/output/stream.ts 的使用面子集）。 */
export interface StreamHelpers {
  expandAssistantStream(stream: unknown): ExpandedRecord[]
  isTokenDelta(chunk: unknown): boolean
  firstRecordTime(records: readonly ExpandedRecord[]): number | undefined
  firstTokenTime(records: readonly ExpandedRecord[]): number | undefined
}

/** metrics 助手注入面（src/output/metrics.ts 的使用面子集）。 */
export interface MetricsHelpers {
  computeTtft(stepStartAt: number | undefined, firstStreamRecordAt: number | undefined): number | undefined
  computeTps(records: readonly ExpandedRecord[], settledAt: number | undefined, outputTokens: number | undefined): number | undefined
  computeThinkingMs(records: readonly ExpandedRecord[], settledAt: number | undefined): number | undefined
}

/** footer 注入面。 */
export type FooterFn = (status: 'running' | 'idle', ctx: FooterCtx | undefined, metrics: FooterMetrics | undefined) => string

/** render 注入面。 */
export type RenderFn = (block: Block, prefs: RenderPrefs) => string

/** createMachine 注入（design §2）。 */
export interface MachineDeps {
  logger: Logger
  config?: { toolSettleDelayMs?: number; outputIntervalSec?: number }
  prefsSnapshot: () => RenderPrefs
  send: (text: string) => boolean | Promise<boolean>
  pushEvent: (event: CoreEvent) => void
  render: RenderFn
  footer: FooterFn
  stream: StreamHelpers
  metrics: MetricsHelpers
  clock?: Clock
}

type ResolvedDeps = MachineDeps & { clock: Clock }

/** machine 内部状态（fifo/测试 inspect 的局部视图来源）。 */
export interface MachineState {
  deps: ResolvedDeps
  ctx: HostContext | null
  disposer: (() => void) | undefined
  disposers: Array<() => void>
  mainAgent: Agent | null
  status: 'running' | 'idle'
  runAnchor: string | null
  directWake: string | null
  delivery: Ledger
  zero: ZeroState
  openBlocks: Block[]
  fifo: FifoState
  configuredSec: number
  toolSettleDelayMs: number
  calls: Map<string, CallRecord>
  metrics: {
    ctxWindow: number | undefined
    lastUsage: Usage | undefined
    latest: BlockMetrics | null
    stepStartAt: number | undefined
    firstStreamRecordAt: number | undefined
  }
  lastErrorTurn: number
  closed: boolean
  idSeq: number
  chain: SendActor
}

/**
 * Core 接口（design §3，冻结）：lifecycle/input/interactions/session 消费的
 * 输出状态机公共面。inspect() 仅测试/调试，不属于冻结接口。
 */
export interface Core {
  wire(ctx: HostContext): () => void
  handleHostEvent(event: HostEvent): void
  handleTick(event: TickEvent): void
  onSent(seq: number, ok: boolean): void
  inputBegin(id: string, options?: { steer?: boolean }): boolean
  noteDirectWake(id: string): void
  clearDirectWake(id: string): void
  inputDeliveryFailed(id: string, reason: string): void
  beginInputLossBatch(): void
  endInputLossBatch(): void
  onInteractionStart(): InteractionToken
  isInteractionActive(token: InteractionToken): boolean
  onInteractionEnd(token: InteractionToken): boolean
  currentCtx(): FooterCtx
  setOutputInterval(sec: number): void
  sendRealtime(text: string): Promise<boolean>
  sendRealtimeSeq(text: string): { seq: number; promise: Promise<boolean> }
  attachMainAgent(agent: Agent): void
  resetOutputState(): void
  closeOutput(): void
  /** 测试/调试专用：非冻结 Core 接口，core/其它模块不得使用（lead 2026-12-07 裁决）。 */
  inspect(): unknown
}

// ---------------------------------------------------------------- 宿主事件载荷视图

/** session/event 信封（machine 消费的 12 个 kind；data 按 kind 收窄）。 */
interface SessionEventEnvelope {
  type: string
  data?: unknown
  time?: number
}

interface TurnEndData {
  turn: number
  reason?: { kind?: string; error?: { message?: unknown } }
}

interface CompactionSummaryData {
  summary: Array<{ type?: string; text?: string }>
}

interface RequestContextData {
  contextWindow: number
}

interface AgentStatusPayload {
  agent: unknown
  status: string
}

interface InboxPayload {
  agent: unknown
  message: { id: string }
}

interface AgentErrorPayload {
  agent: unknown
  turn: number
}

const REQUIRED_FNS = ['prefsSnapshot', 'send', 'pushEvent', 'render', 'footer'] as const

/**
 * @param deps 注入（MachineDeps）
 * @returns Core 接口（design §3）+ inspect()（仅测试/调试）
 */
export function createMachine(deps: MachineDeps): Core {
  if (deps === null || typeof deps !== 'object') throw new Error('createMachine: missing deps')
  if (deps.logger === undefined || deps.logger === null) throw new Error('createMachine: missing logger')
  const depView = deps as unknown as Record<string, unknown>
  for (const name of REQUIRED_FNS) {
    if (typeof depView[name] !== 'function') throw new Error(`createMachine: missing ${name}`)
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
  if (toolSettleDelayMs === undefined || !Number.isFinite(toolSettleDelayMs) || toolSettleDelayMs < 0) {
    throw new Error('createMachine: invalid toolSettleDelayMs')
  }
  if (outputIntervalSec === undefined || !Number.isFinite(outputIntervalSec) || outputIntervalSec < 0 || outputIntervalSec > 86400) {
    throw new Error('createMachine: invalid outputIntervalSec')
  }

  const machine: MachineState = {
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
    chain: createSendActor({ send: deps.send, pushEvent: deps.pushEvent, logger: deps.logger }),
  }

  return {
    wire: (ctx) => wire(machine, ctx),
    // 事件消费（M3，由事件循环 dispatchEvent 调用；见 docs/impl/m3-machine-events.md §3）
    handleHostEvent: (event) => handleHostEvent(machine, event),
    handleTick: (event) => handleTick(machine, event),
    onSent: (seq, ok) => onSent(machine, seq, ok),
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
    sendRealtime: (text) => sendRealtimeSeq(machine, text).promise,
    sendRealtimeSeq: (text) => sendRealtimeSeq(machine, text),
    attachMainAgent: (agent) => attachMainAgent(machine, agent),
    resetOutputState: () => resetOutputState(machine),
    closeOutput: () => closeOutput(machine),
    // 测试/调试专用：非冻结 Core 接口，core/其它模块不得使用（lead 2026-12-07 裁决）。
    inspect: () => inspect(machine),
  }
}

// ---------------------------------------------------------------- wire

function wire(machine: MachineState, ctx: HostContext): () => void {
  if (machine.disposer !== undefined) return machine.disposer
  machine.ctx = ctx
  const disposers: Array<() => void> = []
  const on = (name: string, handler: (arg: unknown, ...rest: unknown[]) => void, options?: { prepend?: boolean }) => {
    disposers.push(ctx.on(name, handler, options))
  }
  const pushEvent = machine.deps.pushEvent

  // 监听只入队（design §1 纪律 1）：args 原样携带监听回调参数数组；
  // mainAgent/main session 过滤在 handleHostEvent 消费时做（语义不变）。
  const emitHost = (name: string) => (...args: unknown[]) => pushEvent({ type: 'host', name, args })
  on('session/event', emitHost('session/event'))
  on('agent/status', (payload) => {
    // 宿主边界收窄：agent/status 载荷（agent/status 监听同步入队快照语义不变）。
    const { agent, status } = payload as AgentStatusPayload
    return pushEvent({
      type: 'host',
      name: 'agent/status',
      args: [{ agent, status }],
      // 唤醒归因快照（design §7）：翻转事件入队时快照 directWake 槽值，
      // 消费时不回查可能已被清的槽。
      wake: machine.directWake,
    })
  }, { prepend: true })
  on('agent/inbox/claimed', emitHost('agent/inbox/claimed'))
  on('agent/inbox/discarded', emitHost('agent/inbox/discarded'))
  on('agent/error', emitHost('agent/error'))
  on('agent/disposed', emitHost('agent/disposed'))

  machine.disposers = disposers
  machine.disposer = () => {
    for (const dispose of machine.disposers.splice(0)) {
      if (typeof dispose === 'function') dispose()
    }
  }
  return machine.disposer
}

function onSessionEvent(machine: MachineState, sessionEvent: unknown) {
  // 宿主边界收窄：session/event 信封（data 按 kind 在各 handler 内再收窄）。
  const event = sessionEvent as SessionEventEnvelope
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

function nextId(machine: MachineState): number {
  machine.idSeq += 1
  return machine.idSeq
}

function latestSnapshot(machine: MachineState): BlockMetrics {
  const latest = machine.metrics.latest
  return latest === null ? {} : { ...latest }
}

function startWindow(machine: MachineState, block: AssistantBlock | ToolBlock) {
  if (machine.toolSettleDelayMs === 0) {
    emitClose(machine, block)
    return
  }
  block.deadline = machine.deps.clock.now() + machine.toolSettleDelayMs
  // timer 只入队（design §1 纪律 1）：到点 pushEvent tick；块是否已 closed 的
  // 判定挪到 handleTick 消费时（迟到 tick no-op）。
  block.timer = machine.deps.clock.setTimeout(
    () => machine.deps.pushEvent({ type: 'tick', kind: 'tool', id: block.id }),
    machine.toolSettleDelayMs,
  )
}

function closeBlock(machine: MachineState, block: Block): FifoItem | null {
  if ((block as AssistantBlock).closed) return null
  ;(block as AssistantBlock).closed = true
  machine.deps.clock.clearTimeout((block as AssistantBlock).timer)
  const index = machine.openBlocks.indexOf(block)
  if (index !== -1) machine.openBlocks.splice(index, 1)
  const item = finalize(block, machine.deps)
  if (item === null && block.kind === 'assistant') clearEmptyTarget(machine, block.id)
  return item
}

function emit(machine: MachineState, block: Block) {
  const item = finalize(block, machine.deps)
  if (item !== null) pushItem(machine, item)
}

function emitClose(machine: MachineState, block: Block) {
  const item = closeBlock(machine, block)
  if (item !== null) pushItem(machine, item)
}

function drainOpenBlocks(machine: MachineState) {
  for (const block of [...machine.openBlocks]) {
    const item = closeBlock(machine, block)
    if (item !== null) machine.fifo.items.push(item)
  }
}

function pushItem(machine: MachineState, item: FifoItem) {
  if (item === null) return
  fifoPush(machine.fifo, item)
  pump(machine)
}

function warnIfOpenB(machine: MachineState) {
  if (machine.openBlocks.some(block => block.kind === 'tool')) {
    machine.deps.logger.warn('tool block still open at boundary')
  }
}

// ---------------------------------------------------------------- zero / delivery

function settleUser(machine: MachineState) {
  zeroSettleUser(machine.zero, ledgerSize(machine.delivery) === 0)
}

function adoptTargets(machine: MachineState, assistant: AssistantBlock) {
  zeroAdoptTargets(machine.zero, assistant.id, ledgerSize(machine.delivery) === 0)
}

function clearEmptyTarget(machine: MachineState, assistantId: number) {
  const result = zeroClearEmptyTarget(machine.zero, assistantId)
  if (result.userCleared) settleUser(machine)
}

function failClaimed(machine: MachineState) {
  if (ledgerFailClaimed(machine.delivery)) enqueue(machine, LOST_TEXT)
}

function failAll(machine: MachineState) {
  if (ledgerFailAll(machine.delivery)) enqueue(machine, DISCARD_TEXT)
}

function hasPendingDelivery(machine: MachineState) {
  return hasPending(machine.delivery)
}

function firstPendingOrdinaryId(machine: MachineState) {
  return firstPendingId(machine.delivery)
}

function clearSteerEntries(machine: MachineState) {
  clearSteer(machine.delivery)
}

// ---------------------------------------------------------------- session handlers

function onAssistantMessage(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：assistant/message 载荷。
  const data = event.data as AssistantMessageData
  const records = machine.deps.stream.expandAssistantStream(data.stream)
  let blockMetrics
  if (data.interrupted === true) {
    blockMetrics = latestSnapshot(machine)
  } else {
    recordFirstStream(machine, records)
    blockMetrics = messageMetrics(machine, event as AssistantMessageEvent, records)
  }
  const thinkingMs = machine.deps.metrics.computeThinkingMs(records, (event as AssistantMessageEvent).time)
  const assistant = makeAssistant(nextId(machine), event as AssistantMessageEvent, thinkingMs, blockMetrics)
  failClaimed(machine)
  settleUser(machine)
  adoptTargets(machine, assistant)
  machine.openBlocks.push(assistant)
  startWindow(machine, assistant)
}

function onAssistantAttempt(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：assistant/attempt 载荷（与 assistant/message 同形）。
  const data = event.data as AssistantMessageData
  const records = machine.deps.stream.expandAssistantStream(data.stream)
  recordFirstStream(machine, records)
  emit(machine, makeAttempt(nextId(machine), records, latestSnapshot(machine)))
}

function onToolCall(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：tool/call 载荷。
  const call = event.data as ToolCallData
  if (call.name === 'ask_user_question') {
    setHidden(machine.calls, call.callId)
    return
  }
  const now = machine.deps.clock.now()
  const assistant = machine.openBlocks.find(block => block.kind === 'assistant') as AssistantBlock | undefined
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

function onToolResult(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：tool/result 载荷。
  const data = event.data as ToolResultData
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
  const record = looked.record
  const result = makeToolResult(data)
  const emitResult = () => {
    emit(machine, makeResult(nextId(machine), record, result, latestSnapshot(machine)))
  }
  const block = machine.openBlocks.find(candidate => candidate.id === record.ownerId)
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
  // B（ownerId 命中的块必为工具块；原实现无运行时检查，此处仅类型收窄）
  const toolBlock = block as ToolBlock
  if (now < toolBlock.deadline) {
    toolBlock.result = result
    emitClose(machine, toolBlock)
    return
  }
  emitClose(machine, toolBlock)
  emitResult()
}

function onStepStart(machine: MachineState, event: SessionEventEnvelope) {
  warnIfOpenB(machine)
  drainOpenBlocks(machine)
  if (zeroEffectiveSec(machine.zero, machine.configuredSec) === 0) flush(machine, 'running')
  else pump(machine)
  beginStep(machine, event.time ?? machine.deps.clock.now())
}

function onTurnStart(machine: MachineState, event: SessionEventEnvelope) {
  setCompaction(machine.zero, false) // 缺失 compaction/end 的兜底
  noteTurn(machine.zero)
  warnIfOpenB(machine)
  drainOpenBlocks(machine)
  flush(machine, 'running')
}

function onTurnEnd(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：turn/end 载荷。
  const data = event.data as TurnEndData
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

function onUserMessage(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：user/message 的 data 就是 UserMessage 本体。
  const message = event.data as UserMessageData
  const source = message.source?.kind
  if (source === 'user') {
    // message.id 缺省时与 .mjs 版一致（delete miss → false）。
    if (markVisible(machine.delivery, message.id as string) && machine.zero.user !== undefined) {
      machine.zero.user.hasVisible = true
    }
    return
  }
  if (source === 'compact-checkpoint') return
  if (!N_SOURCES.has(source as string)) return
  emit(machine, makeAsync(nextId(machine), message, source as string, latestSnapshot(machine)))
}

function onRequestContext(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：request/context 载荷。
  machine.metrics.ctxWindow = (event.data as RequestContextData).contextWindow
}

function onCompactionStart(machine: MachineState, event: SessionEventEnvelope) {
  setCompaction(machine.zero, true)
  restart(machine) // 先发旧 FIFO，避免 K_start 混入旧聚合
  emit(machine, makeCompactStart(nextId(machine), latestSnapshot(machine)))
}

function onCompactionSummary(machine: MachineState, event: SessionEventEnvelope) {
  if (machine.zero.compaction !== true) return
  // 宿主边界收窄：compaction/summary 载荷。
  const data = event.data as CompactionSummaryData
  emit(machine, makeCompactSummary(nextId(machine), data.summary, latestSnapshot(machine)))
}

function onCompactionEnd(machine: MachineState, event: SessionEventEnvelope) {
  if (machine.zero.compaction !== true) return
  setCompaction(machine.zero, false)
  restart(machine)
}

// ---------------------------------------------------------------- 事件消费（M3）

/**
 * host 事件消费（design §2 HostEvent）：按 name 分发到原 handler，
 * mainAgent/main session 过滤在此做（从 listener 移入，语义不变）。
 * 由事件循环串行调用；handler 全同步。
 */
function handleHostEvent(machine: MachineState, event: HostEvent) {
  switch (event.name) {
    case 'session/event': {
      const [session, sessionEvent] = event.args
      if (machine.mainAgent === null || session !== machine.mainAgent.session) return undefined
      return onSessionEvent(machine, sessionEvent)
    }
    case 'agent/status': {
      const [payload] = event.args
      const view = payload as AgentStatusPayload
      if (view.agent !== machine.mainAgent) return undefined
      return onStatus(machine, view.status, event.wake ?? null)
    }
    case 'agent/inbox/claimed': {
      const [payload] = event.args
      const view = payload as InboxPayload
      if (view.agent !== machine.mainAgent) return undefined
      return onClaimed(machine, view.message)
    }
    case 'agent/inbox/discarded': {
      const [payload] = event.args
      const view = payload as InboxPayload
      if (view.agent !== machine.mainAgent) return undefined
      return onDiscarded(machine, view.message)
    }
    case 'agent/error': {
      const [payload] = event.args
      const view = payload as AgentErrorPayload
      if (view.agent !== machine.mainAgent) return undefined
      return reportErrorOnce(machine, view.turn, { kind: 'error' })
    }
    case 'agent/disposed': {
      const [payload] = event.args
      const view = payload as { agent: unknown }
      if (view.agent !== machine.mainAgent) return undefined
      return resetOutputState(machine)
    }
    default:
      return undefined
  }
}

/**
 * tick 事件消费（design §2 Tick）：timer 到点结果的语义执行。
 * tool：块仍开（openBlocks 可见）才 close——迟到 tick（已 close/reset）no-op，
 * closeBlock 内的 closed 标志防御保留。flush：走原 flush 主体（footerStatus
 * 取消费时 machine.status，入队序保证与 fire 时一致）。
 */
function handleTick(machine: MachineState, event: TickEvent) {
  switch (event.kind) {
    case 'tool': {
      const block = machine.openBlocks.find(candidate => candidate.id === event.id)
      if (block === undefined) return undefined // 块已 closed：迟到 tick，no-op
      return emitClose(machine, block)
    }
    case 'flush':
      return flush(machine)
    default:
      return undefined
  }
}

/**
 * Sent 事件消费钩子（design §5/§6）：send actor 完成结果回队后的最小回调口。
 * M3 空实现——交互 fail-closed 消费由 M4 落在 lifecycle dispatchEvent 的
 * sent case（machine 先、interactions.onSent 后），本钩子只保留透传位。
 */
function onSent(machine: MachineState, seq: number, ok: boolean) {
  return undefined
}

// ---------------------------------------------------------------- agent handlers

function onStatus(machine: MachineState, next: string, wake: string | null = null) {
  if (next === machine.status) return
  if (next === 'running') {
    machine.status = 'running'
    const direct = wake // 事件载荷快照（design §7：消费不回查可能已清的槽）
    machine.directWake = null // 翻转即消费（清真实槽，防同一唤醒被两次消费）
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

function onClaimed(machine: MachineState, message: { id: string }) {
  const looked = claim(machine.delivery, message.id)
  if (!looked.found) return
  if (looked.entry !== undefined && looked.entry.claimed) return // 重复 claim：no-op，不得二次发成功气泡
  if (looked.entry !== undefined) {
    looked.entry.claimed = true
    looked.entry.steer = false // claim 后不再用插话失败文案
  }
  if (message.id === machine.runAnchor) return
  enqueue(machine, STEER_OK_TEXT)
}

function onDiscarded(machine: MachineState, message: { id: string }) {
  if (!discard(machine.delivery, message.id)) return
  settleUser(machine)
  if (machine.delivery.lossBatch !== null) noteBatchLoss(machine.delivery)
  else enqueue(machine, DISCARD_TEXT)
}

function reportErrorOnce(machine: MachineState, turn: number, reason: { kind?: string; error?: { message?: unknown } } | undefined) {
  if (reason === undefined || reason === null || reason.kind !== 'error') return
  if (turn > machine.lastErrorTurn) {
    const detail = typeof reason.error?.message === 'string' ? reason.error.message.trim() : ''
    machine.deps.logger.warn(`turn ${turn} failed${detail ? `: ${detail}` : ''}`)
    enqueue(machine, ERROR_TEXT)
    machine.lastErrorTurn = turn
  }
}

// ---------------------------------------------------------------- metrics

function recordFirstStream(machine: MachineState, records: readonly ExpandedRecord[]) {
  if (records.length === 0) return
  const time = machine.deps.stream.firstRecordTime(records)
  if (time === undefined || !Number.isFinite(time)) return
  const current = machine.metrics.firstStreamRecordAt
  if (current === undefined || time < current) machine.metrics.firstStreamRecordAt = time
}

function beginStep(machine: MachineState, at: number) {
  machine.metrics.stepStartAt = at
  machine.metrics.firstStreamRecordAt = undefined
}

function messageMetrics(machine: MachineState, event: AssistantMessageEvent, records: readonly ExpandedRecord[]): BlockMetrics {
  const ttft = machine.deps.metrics.computeTtft(machine.metrics.stepStartAt, machine.metrics.firstStreamRecordAt)
  const tps = machine.deps.metrics.computeTps(records, event.time, event.data.usage?.outputTokens)
  machine.metrics.latest = { ttft, tps }
  if (event.data.usage !== undefined) machine.metrics.lastUsage = event.data.usage
  return { ...machine.metrics.latest }
}

function clearMetrics(machine: MachineState) {
  machine.metrics.ctxWindow = undefined
  machine.metrics.lastUsage = undefined
  machine.metrics.latest = null
  machine.metrics.stepStartAt = undefined
  machine.metrics.firstStreamRecordAt = undefined
}

function currentCtx(machine: MachineState): FooterCtx {
  const { ctx, mainAgent } = machine
  if (ctx === null || ctx === undefined || mainAgent === null || mainAgent === undefined) return {}
  const read = <T>(fn: () => T): T | undefined => {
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
  if (used === undefined || !Number.isFinite(used) || used < 0) used = undefined
  if (window === undefined || !Number.isFinite(window) || window <= 0) window = undefined
  const result: FooterCtx = {}
  if (used !== undefined) result.used = used
  if (window !== undefined) result.window = window
  return result
}

// ---------------------------------------------------------------- fifo / flush

function pump(machine: MachineState) {
  const sec = zeroEffectiveSec(machine.zero, machine.configuredSec)
  if (sec === 0) {
    cancelTimer(machine)
    if (!fifoEmpty(machine.fifo)) flush(machine)
    return
  }
  if (!fifoEmpty(machine.fifo)) {
    // 到点回调在 fifo.ts 内入队 {type:'tick',kind:'flush'}，消费走 handleTick。
    ensureTimer(machine, sec)
  }
}

function restart(machine: MachineState) {
  cancelTimer(machine)
  pump(machine)
}

function flush(machine: MachineState, footerStatus: 'running' | 'idle' = machine.status): boolean {
  cancelTimer(machine)
  if (fifoEmpty(machine.fifo)) return false
  const batch = spliceAll(machine.fifo)
  const last = batch[batch.length - 1] as FifoItem
  const prefs = machine.deps.prefsSnapshot()
  const text = joinSections(batch.map(item => item.text), prefs)
    + footerSeparator(prefs)
    + machine.deps.footer(footerStatus, currentCtx(machine), last.metrics)
  enqueue(machine, text)
  clearSentTargets(machine.zero, new Set(batch.map(item => item.id)))
  return true
}

/**
 * 入 send actor 并返回 { seq, promise }（seq 与 sendRealtime 同一序号空间）。
 * sendRealtime（.promise 薄壳）与 M4 的 token↔seq 台账共用此处；closed 后
 * { seq: 0, promise: false }（对齐 send actor close 语义，seq 0 = 未入队）。
 */
function sendRealtimeSeq(machine: MachineState, text: string): { seq: number; promise: Promise<boolean> } {
  if (machine.closed) {
    machine.deps.logger.warn('enqueue after close')
    return { seq: 0, promise: Promise.resolve(false) }
  }
  return machine.chain.enqueue(text)
}

function enqueue(machine: MachineState, text: string): Promise<boolean> {
  return sendRealtimeSeq(machine, text).promise
}

// ---------------------------------------------------------------- Core 接口

function inputBegin(machine: MachineState, id: string, options: { steer?: boolean } = {}): boolean {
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

function inputDeliveryFailed(machine: MachineState, id: string, reason: string) {
  const entry = machine.delivery.entries.get(id)
  if (entry === undefined) return
  machine.delivery.entries.delete(id)
  if (machine.directWake === id) machine.directWake = null
  enqueue(machine, entry.steer ? steerFail(reason) : LOST_TEXT)
  settleUser(machine)
}

function beginInputLossBatch(machine: MachineState) {
  if (machine.delivery.lossBatch !== null) {
    machine.deps.logger.warn('input loss batch already active')
    return
  }
  beginBatch(machine.delivery)
}

function endInputLossBatch(machine: MachineState) {
  const lost = endBatch(machine.delivery)
  if (lost === true) enqueue(machine, DISCARD_TEXT)
}

function onInteractionStart(machine: MachineState): InteractionToken {
  const token: InteractionToken = {}
  if (machine.zero.interaction !== undefined) {
    machine.deps.logger.warn('interaction already active')
  }
  startInteraction(machine.zero, token)
  restart(machine)
  return token
}

function onInteractionEnd(machine: MachineState, token: InteractionToken): boolean {
  if (!zeroEndInteraction(machine.zero, token)) return false
  restart(machine)
  return true
}

function setOutputInterval(machine: MachineState, sec: number) {
  machine.configuredSec = sec
  restart(machine)
}

function attachMainAgent(machine: MachineState, agent: Agent) {
  if (machine.mainAgent === agent) {
    machine.deps.logger.warn('attachMainAgent: same agent')
    return
  }
  if (machine.mainAgent !== null) resetOutputState(machine)
  machine.mainAgent = agent
  // 宿主合同：agent.status 只有 'running' | 'idle'。
  machine.status = agent.status as 'running' | 'idle'
}

function resetOutputState(machine: MachineState) {
  machine.runAnchor = null
  machine.directWake = null
  for (const block of [...machine.openBlocks]) {
    (block as AssistantBlock).closed = true
    machine.deps.clock.clearTimeout((block as AssistantBlock).timer)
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

function closeOutput(machine: MachineState) {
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
function inspect(machine: MachineState) {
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
      closed: (block as AssistantBlock).closed,
      deadline: (block as AssistantBlock).deadline,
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
