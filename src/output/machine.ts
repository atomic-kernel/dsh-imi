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
  makeAssistant, makeAttempt, makeAsync, makeCompactAbort, makeCompactEnd, makeCompactStart,
  makeResult, makeTool, makeToolResult, makeTurnEnd, finalize,
  type Block, type FifoItem, type BlockMetrics, type ToolResult,
  type AssistantMessageData, type AssistantMessageEvent,
  type ToolCallData, type ToolResultData, type Usage,
  type AssistantBlock, type CompleteBlock, type ContentPart, type ToolBlock, type UserMessageData,
} from './blocks.js'
import { cancelTimer, ensureTimer, isEmpty as fifoEmpty, push as fifoPush, spliceAll, type FifoState } from './fifo.js'
import { footerSeparator, joinSections } from './format.js'
import {
  claim, clearSteer, createLedger, discard, failAll as ledgerFailAll,
  failClaimed as ledgerFailClaimed, firstPendingId, hasPending, markVisible,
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
  AUTO_WAKE_TEXT, DISCARD_TEXT, IDLE_TEXT, STEER_OK_TEXT, WARN_TEXT,
  steerFail, turnEndNotice,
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
  /**
   * `running → idle` 时撤回尚未被领取的输入（status-flow §3.3）：从宿主 inbox 删除该消息。
   * 宿主删除成功会同步 emit agent/inbox/discarded；提示与台账清理由 withdrawUnclaimed 当场做，
   * 晚到的 discarded 是 no-op。缺省不撤回。
   */
  withdraw?: (id: string) => boolean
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
  openBlocks: CompleteBlock[]
  fifo: FifoState
  configuredSec: number
  toolSettleDelayMs: number
  calls: Map<string, CallRecord>
  progress: StepProgress
  /** 已到 compaction/summary、还没到 compaction/end 的摘要；K_end 等 end 到达才输出。 */
  compactSummary: readonly ContentPart[] | undefined
  metrics: {
    ctxWindow: number | undefined
    lastUsage: Usage | undefined
    latest: BlockMetrics | null
    stepStartAt: number | undefined
    firstStreamRecordAt: number | undefined
  }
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

/** session/event 信封（machine 消费的 13 个 kind；data 按 kind 收窄）。 */
interface SessionEventEnvelope {
  type: string
  data?: unknown
  time?: number
}

interface TurnEndData {
  turn: number
  reason?: { kind?: string }
}

interface TurnStartData {
  turn: number
}

interface StepEventData {
  turn: number
  step: number
}

/** 已观察到的 step 进度：判定 tool/call、tool/result 是否在所属 step/turn 结束后才到达。 */
interface StepProgress {
  /** 最近一次 turn/start 或 step/start 的 turn；null = 尚未观察到（刚 attach 或已 reset）。 */
  turn: number | null
  step: number
  /** 该 step 已 step/end、该 turn 已 turn/end，或 run 已 idle。 */
  ended: boolean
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
    progress: { turn: null, step: 0, ended: false },
    compactSummary: undefined,
    metrics: {
      ctxWindow: undefined,
      lastUsage: undefined,
      latest: null,
      stepStartAt: undefined,
      firstStreamRecordAt: undefined,
    },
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
    case 'step/end': return onStepEnd(machine, event)
    case 'turn/start': return onTurnStart(machine, event)
    case 'turn/end': return onTurnEnd(machine, event)
    case 'user/message': return onUserMessage(machine, event)
    case 'request/context': return onRequestContext(machine, event)
    case 'compaction/start': return onCompactionStart(machine, event)
    case 'compaction/summary': return onCompactionSummary(machine, event)
    case 'compaction/end': return onCompactionEnd(machine, event)
    default:
      // compaction/prune、job/settled、agent/assistant-stream、system/message 等忽略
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

function closeBlock(machine: MachineState, block: CompleteBlock): FifoItem | null {
  if ((block as AssistantBlock).closed) return null
  ;(block as AssistantBlock).closed = true
  machine.deps.clock.clearTimeout((block as AssistantBlock).timer)
  const index = machine.openBlocks.indexOf(block)
  if (index !== -1) machine.openBlocks.splice(index, 1)
  const item = finalize(block, machine.deps)
  if (item === null && block.kind === 'assistant') clearEmptyTarget(machine, block.id)
  return item
}

/**
 * C/E/N/回合结束提示：创建即入 FIFO。先关闭仍开放的 A/B（保序规则，output-flow §1），
 * FIFO 顺序才是块的创建顺序。A/B 自己的关闭走 emitClose/startWindow，不经过这里，
 * 所以不会连带关闭并行的 A/B。
 */
function emit(machine: MachineState, block: CompleteBlock) {
  const item = finalize(block, machine.deps)
  if (item === null) return
  drainOpenBlocks(machine)
  pushItem(machine, item)
}

function emitClose(machine: MachineState, block: CompleteBlock) {
  const item = closeBlock(machine, block)
  if (item !== null) pushItem(machine, item)
}

/**
 * 按创建顺序关闭开放块并入 FIFO（不 pump）。`count` 省略或等于开放块数 = 全部关闭；
 * 传某个块的下标 = 只关闭比它更早创建的块（保序规则的唯一例外，见 onToolResult）。
 */
function drainOpenBlocks(machine: MachineState, count = machine.openBlocks.length) {
  for (const block of machine.openBlocks.slice(0, count)) {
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

// ---------------------------------------------------------------- unexpected tool events

/** 非预期工具事件判定（output-flow §2.3）：所属 step 已 step/end、所属 turn 已 turn/end，或 run 已 idle。 */
function stepEnded(machine: MachineState, turn: number | undefined, step: number | undefined): boolean {
  const progress = machine.progress
  if (progress.turn === null || turn === undefined || step === undefined) return false
  if (turn !== progress.turn) return turn < progress.turn
  if (step !== progress.step) return step < progress.step
  return progress.ended
}

/** 实时输出：render 为空则不发（与完整块的空块丢弃一致）。用于非预期工具事件与压缩块 K。 */
function renderRealtime(machine: MachineState, block: Block): void {
  const text = machine.deps.render(block, machine.deps.prefsSnapshot())
  if (text === undefined || text === null || String(text).trim() === '') return
  enqueue(machine, String(text))
}

/** 非预期 tool/call：不建 B、不开窗口；登记名字只为给随后到达的结果用（ownerId -1 = 不属于任何块）。 */
function unexpectedCall(machine: MachineState, call: ToolCallData): void {
  machine.deps.logger.warn('unexpected tool/call: its step/turn already ended', { callId: call.callId, turn: call.turn, step: call.step })
  setTool(machine.calls, call.callId, call.name, -1)
  renderRealtime(machine, {
    kind: 'unexpected', variant: 'call', name: call.name, argsRaw: call.arguments, callId: call.callId,
  })
}

/** 非预期 tool/result：没有对应调用、重复到达，或所属 step/turn 已结束；工具名取调用记录。 */
function unexpectedResult(machine: MachineState, callId: string | undefined, data: ToolResultData): void {
  const record = callId === undefined ? undefined : machine.calls.get(callId)
  if (callId !== undefined) machine.calls.delete(callId)
  machine.deps.logger.warn('unexpected tool/result', { callId, turn: data.turn, step: data.step })
  renderRealtime(machine, {
    kind: 'unexpected',
    variant: 'result',
    name: record !== undefined && record !== null ? record.name : `callId ${callId ?? '?'}`,
    callId,
    result: makeToolResult(data),
  })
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

/**
 * claimed 未可见一律 WARN：claimed 的条目要么是唤醒锚点（没发成功气泡，格留给 idle 标记），
 * 要么已发过 `[插话]` 成功（格已关）——再扣都会破坏用户侧计数。
 */
function failClaimed(machine: MachineState) {
  if (ledgerFailClaimed(machine.delivery)) enqueue(machine, WARN_TEXT)
}

/** reset/close：run 被整体拆掉，之后不再有 idle 标记来关同一格，一律 INFO；每条消息一条提示。 */
function failAll(machine: MachineState) {
  const lost = ledgerFailAll(machine.delivery)
  for (let index = 0; index < lost; index += 1) enqueue(machine, DISCARD_TEXT)
}

/**
 * 一条消息确定丢失：删台账、结算用户原因、发提示（status-flow §1.2 丢失提示分级）。
 * 是唤醒锚点时用 WARN：它的格留给所在 run 的 idle 标记，再扣就双扣。
 * @returns 是否命中台账条目；未登记 id 一律 no-op。
 */
function reportDiscard(machine: MachineState, id: string): boolean {
  if (!discard(machine.delivery, id)) return false
  settleUser(machine)
  enqueue(machine, id === machine.runAnchor ? WARN_TEXT : DISCARD_TEXT)
  return true
}

/**
 * core 代用户撤回还没被领取的消息（status-flow §3.3）：`running → idle` 时调用，且在清
 * runAnchor 之前——被撤回的唤醒锚点按 WARN 处理。只动台账里未 claimed 的条目：已领取的由
 * failClaimed 按丢失处理；宿主退回的已领取消息和其它来源的通知不在台账里，不动。
 * 宿主删除成功会同步 emit agent/inbox/discarded，这里当场结算，晚到的 discarded 因条目
 * 已删而 no-op。返回 false 表示消息已不在待办（如 /esc 后到达、已被重新唤醒的新回合领走），
 * 这时不删台账、不提示，留给后续的 claimed/discarded 事件。宿主调用抛错同样按未撤回处理
 * （warn 一条后继续）：idle 收尾不能被一条撤回失败打断——后面的 runAnchor/zero 清理与
 * idle 标记都依赖本函数正常返回。
 */
function withdrawUnclaimed(machine: MachineState): void {
  const withdraw = machine.deps.withdraw
  if (withdraw === undefined) return
  for (const [id, entry] of [...machine.delivery.entries]) {
    if (entry.claimed) continue
    let removed = false
    try {
      removed = withdraw(id)
    } catch (error) {
      machine.deps.logger.warn('withdraw failed', { id, error: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (removed) reportDiscard(machine, id)
  }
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
  if (stepEnded(machine, call.turn, call.step)) return unexpectedCall(machine, call)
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
  if (callId === undefined || callId === null) return unexpectedResult(machine, undefined, data)
  if (machine.calls.get(callId) === null) {
    machine.calls.delete(callId)
    return // 问卷哨兵：静默
  }
  if (stepEnded(machine, data.turn, data.step)) return unexpectedResult(machine, callId, data)
  const looked = takeCall(machine.calls, callId)
  if (!looked.found) return unexpectedResult(machine, callId, data)
  const record = looked.record
  if (record === null) return // 问卷哨兵：静默（防御，正常已在上面返回）
  const result = makeToolResult(data)
  const emitResult = () => {
    emit(machine, makeResult(nextId(machine), record, result, latestSnapshot(machine), callId))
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
    // 保序规则的唯一例外（output-flow §1）：B 因 tool/result 关闭时，可能还有更早创建、
    // 仍开放的 B——先把它们按创建顺序关闭入 FIFO，再关闭自己。A 关闭时不会有其它开放的
    // A/B，B 关闭时不会有开放的 A，所以只有这一处需要处理。
    // 当前 DSH 走不到这里：结果按模型调用顺序提交、后建的 B 窗口更晚到期，更早的 B 总是
    // 先关闭；保留为宿主行为变化时的兜底，正常流程下是空操作。
    drainOpenBlocks(machine, machine.openBlocks.indexOf(toolBlock))
    emitClose(machine, toolBlock)
    return
  }
  emitClose(machine, toolBlock)
  emitResult()
}

function onStepStart(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：step/start 载荷。
  const data = event.data as StepEventData
  machine.progress = { turn: data.turn, step: data.step, ended: false }
  warnIfOpenB(machine)
  drainOpenBlocks(machine)
  if (zeroEffectiveSec(machine.zero, machine.configuredSec) === 0) flush(machine, 'running')
  else pump(machine)
  beginStep(machine, event.time ?? machine.deps.clock.now())
}

function onStepEnd(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：step/end 载荷。
  const data = event.data as StepEventData
  if (data.turn === machine.progress.turn && data.step === machine.progress.step) machine.progress.ended = true
  closeUnfinishedTools(machine)
}

/**
 * step/end 时仍开放的 B 始终没有结果（output-flow §2.2 异常）：关闭成完整块，
 * 内容由 renderer 输出为固定的未结束工具调用提示；窗口 timer 在 closeBlock 内清除。
 */
function closeUnfinishedTools(machine: MachineState): void {
  for (const block of [...machine.openBlocks]) {
    if (block.kind !== 'tool') continue
    machine.deps.logger.warn('tool block still open at step/end: no result', { id: block.id, name: block.name })
    block.unfinished = true
    emitClose(machine, block)
  }
}

function onTurnStart(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：turn/start 载荷。
  machine.progress = { turn: (event.data as TurnStartData).turn, step: 0, ended: false }
  setCompaction(machine.zero, false) // 缺失 compaction/end 的兜底
  machine.compactSummary = undefined
  noteTurn(machine.zero)
  warnIfOpenB(machine)
  drainOpenBlocks(machine)
  flush(machine, 'running')
}

function onTurnEnd(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：turn/end 载荷。
  const data = event.data as TurnEndData
  if (data.turn === machine.progress.turn) machine.progress.ended = true
  failClaimed(machine)
  const notice = turnEndNotice(data.reason)
  if (notice !== null) {
    machine.deps.logger.warn(`turn ${data.turn} ended: ${String(data.reason?.kind)}`)
    // emit 内按保序规则先关闭开放的 A/B：提示排在本回合输出之后、idle 标记之前。
    emit(machine, makeTurnEnd(nextId(machine), notice, latestSnapshot(machine)))
  }
  if (machine.zero.user !== undefined) {
    machine.zero.user.hasVisible = false
    settleUser(machine)
  }
  if (machine.zero.turn !== undefined) {
    if (machine.zero.turn.targetAId === null) machine.zero.turn = undefined
    else machine.zero.turn.open = false
  }
  // calls 不在这里清：turn/end 之后才到的结果要靠它取工具名；idle/reset 统一清。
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

// 压缩块 K（output-flow §2.6）：实时输出，不进入 FIFO、不带 footer。“压缩打开”即 zero.compaction：
// start 置位并输出 K_start；summary 或 end 先到者清位。
// K_end 等 compaction/end 才输出：summary 只是为替换“记价”，上下文占用要等紧随其后的
// checkpoint user/message 完成替换才反映压缩后的值（research dsh-compaction-events §2.2）。
// compaction/start 先 restart（统一 0 行为：先发旧 FIFO），K_start 排在旧聚合之后。

function onCompactionStart(machine: MachineState, event: SessionEventEnvelope) {
  machine.compactSummary = undefined // 上一轮 summary 没等到 end（异常）：丢弃
  setCompaction(machine.zero, true)
  restart(machine)
  renderRealtime(machine, makeCompactStart(currentCtx(machine)))
}

function onCompactionSummary(machine: MachineState, event: SessionEventEnvelope) {
  if (machine.zero.compaction !== true) return // 压缩未打开：迟到的 summary
  // 宿主边界收窄：compaction/summary 载荷。
  const data = event.data as CompactionSummaryData
  machine.compactSummary = data.summary
  setCompaction(machine.zero, false)
  restart(machine)
}

function onCompactionEnd(machine: MachineState, event: SessionEventEnvelope) {
  if (machine.compactSummary !== undefined) {
    const summary = machine.compactSummary
    machine.compactSummary = undefined
    renderRealtime(machine, makeCompactEnd(summary, currentCtx(machine)))
    return
  }
  if (machine.zero.compaction !== true) return // 压缩未打开：迟到的 end
  setCompaction(machine.zero, false)
  restart(machine)
  renderRealtime(machine, makeCompactAbort())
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
      // interval 定时器到点：只发 FIFO 里已有的块，不关闭仍在工具窗口里的 A/B。
      return flushFifo(machine)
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
  machine.progress.ended = true
  clearSteerEntries(machine)
  failClaimed(machine)
  // 在清 runAnchor 之前撤回还没被领取的消息：被撤回的锚点按 WARN 处理（status-flow §3.3）。
  withdrawUnclaimed(machine)
  machine.runAnchor = null
  machine.directWake = null
  machine.zero = zeroClearAll()
  machine.compactSummary = undefined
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
  reportDiscard(machine, message.id)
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
  // getProjections 自 0.3.0-rc.1 起取代 snapshot（0.2.2-rc.5 仅有 snapshot）。
  // 必须以方法调用形式 feature-detect（snapshot 是类方法，裸函数引用丢 this）；
  // 两者皆缺 → undefined，走 tokenMeter fallback。
  const view = read(() => {
    const projections = ctx.sessionProjections
    if (typeof projections.getProjections === 'function') {
      return projections.getProjections(mainAgent.session, ['contextPressure'])
    }
    if (typeof projections.snapshot === 'function') {
      return projections.snapshot(mainAgent.session, ['contextPressure'])
    }
    return undefined
  })?.values?.contextPressure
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

/**
 * 有块入 FIFO 后的处理。生效 0 时只发 FIFO 里已有的块（flushFifo）：这里不关闭
 * A/B——A/B 自己关闭后也会走到这里，一刀切会连带关掉并行的 B；其它块入 FIFO 前
 * 已在 emit 里关闭过开放的 A/B。
 */
function pump(machine: MachineState) {
  const sec = zeroEffectiveSec(machine.zero, machine.configuredSec)
  if (sec === 0) {
    cancelTimer(machine)
    if (!fifoEmpty(machine.fifo)) flushFifo(machine)
    return
  }
  if (!fifoEmpty(machine.fifo)) {
    // 到点回调在 fifo.ts 内入队 {type:'tick',kind:'flush'}，消费走 handleTick。
    ensureTimer(machine, sec)
  }
}

/** 原因/配置变化后的处理：生效 0 做完整 flush（含开放的 A/B）；否则只维护定时器。 */
function restart(machine: MachineState) {
  cancelTimer(machine)
  const sec = zeroEffectiveSec(machine.zero, machine.configuredSec)
  if (sec === 0) {
    flush(machine)
    return
  }
  if (!fifoEmpty(machine.fifo)) ensureTimer(machine, sec)
}

/**
 * 完整 flush（output-flow 保序规则）：先关闭仍开放的 A/B 入 FIFO，再把 FIFO 合成一个
 * 气泡发出。除 interval 定时器到点外的 flush 都走这里。
 */
function flush(machine: MachineState, footerStatus: 'running' | 'idle' = machine.status): boolean {
  drainOpenBlocks(machine)
  return flushFifo(machine, footerStatus)
}

/** 只发送 FIFO 里已有的块，不关闭仍在工具窗口里的 A/B。 */
function flushFifo(machine: MachineState, footerStatus: 'running' | 'idle' = machine.status): boolean {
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
  enqueue(machine, entry.steer ? steerFail(reason) : DISCARD_TEXT)
  settleUser(machine)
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
  machine.compactSummary = undefined
  failAll(machine)
  machine.progress = { turn: null, step: 0, ended: false }
  clearCalls(machine.calls)
  clearMetrics(machine)
  machine.mainAgent = null
  machine.status = 'idle'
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
    progress: { ...machine.progress },
    compactSummary: machine.compactSummary !== undefined,
  }
}
