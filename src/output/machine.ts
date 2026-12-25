// 输出状态机：单实例、mainAgent/main session 过滤（在 handleHostEvent 内）。
// 零 DSH import：ctx 由 wire 注入，render/footer/stream/metrics/send/pushEvent/clock/prefsSnapshot
// 全部由 core 注入。
//
// 结构化 FIFO（fifo-restructure.md）：A/B 以块引用入 FIFO（window→queued 两段），
// flush 定稿（flush.ts 定稿管道）；C/E/N/回合结束提示创建时经 finalize 定稿。
// 块生命周期 = 容器成员资格 + done 标志（无 closed 标志、无 deadline 门控）；迁移
// 调用点一律以 window 成员资格为卫；calls 登记块引用。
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

import { statSync } from 'node:fs'
import { textBubble, type Bubble } from '../backends.js'
import type { CoreEvent, HostEvent, TickEvent } from '../events/queue.js'
import type { HostContext, Agent, Logger } from '../host.js'
import {
  makeAssistant, makeAttempt, makeAsync, makeCompactAbort, makeCompactEnd, makeCompactStart,
  makeResult, makeTool, makeToolResult, makeTurnEnd, finalize,
  isLiveItem,
  type Block, type FifoItem, type LiveBlock, type BlockMetrics,
  type AssistantMessageData, type AssistantMessageEvent,
  type ToolCallData, type ToolResultData, type Usage,
  type AssistantBlock, type CompleteBlock, type ContentPart, type UserMessageData,
} from './blocks.js'
import { hasVisibleParts } from './format.js'
import { cancelTimer, push as fifoPush, type FifoState } from './fifo.js'
import { drainWindow, enterFifo, flush, flushFifo, pump, restart, type FlushView } from './flush.js'
import {
  claim, clearSteer, createLedger, discard, failAll as ledgerFailAll,
  failClaimed as ledgerFailClaimed, firstPendingId, hasPending, markVisible,
  register, size as ledgerSize, pendingList as ledgerPendingList,
  type Ledger, type PendingMark, type QueuedMeta,
} from './delivery.js'
import {
  adoptTargets as zeroAdoptTargets, clearAll as zeroClearAll,
  effectiveSec as zeroEffectiveSec, endInteraction as zeroEndInteraction,
  noteTurn, noteUser, setCompaction, settleUser as zeroSettleUser, startInteraction,
  type InteractionToken, type ZeroState,
} from './zero.js'
export type { InteractionToken } from './zero.js'
import { clearCalls, setHidden, setTool, takeCall, type CallRecord } from './calls.js'
import { createSendActor, type SendActor } from '../events/send-actor.js'
import {
  AUTO_WAKE_TEXT, DISCARD_TEXT, FOLLOWUP_OK_TEXT, IDLE_TEXT, STEER_OK_TEXT, WARN_TEXT,
  steerFail, turnEndNotice,
} from './texts.js'
import type { ExpandedRecord } from './stream.js'
import type { ReadableFn, RenderPrefs } from './render.js'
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

/** 宿主路径可读判定（media.md §5.1）：普通文件才可读；读不到（含远程工作区路径）→ false。 */
const DEFAULT_READABLE: ReadableFn = (path) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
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

/** render 注入面：每块渲染成部件（media.md §5.3）；readable 由 machine 透传（machine.deps 已解析缺省值）。 */
export type RenderFn = (block: Block, prefs: RenderPrefs, readable?: ReadableFn) => Bubble

/** createMachine 注入（design §2）。 */
export interface MachineDeps {
  logger: Logger
  config?: { toolSettleDelayMs?: number; outputIntervalSec?: number }
  prefsSnapshot: () => RenderPrefs
  /** 一次调用 = 一个逻辑气泡（backend-contract §1）。 */
  send: (bubble: Bubble) => boolean | Promise<boolean>
  pushEvent: (event: CoreEvent) => void
  render: RenderFn
  footer: FooterFn
  stream: StreamHelpers
  metrics: MetricsHelpers
  clock?: Clock
  /** 宿主路径可读判定（正文抽图、present 出文件用）；缺省 `statSync().isFile()`。 */
  readable?: ReadableFn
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
  /** 工具窗口中的 A/B（fifo-restructure §2.2：append 序 = 创建序；每块一个待决 tick）。 */
  window: LiveBlock[]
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
  /** 下一条 /pending 排队消息的编号；只在 resetOutputState 清零（/esc 与自然耗尽不清）。 */
  pendingSeq: number
  chain: SendActor
}

/** inputBegin 选项：steer = 投到 next-step（agent.steer），否则 next-turn（agent.followup）；
 *  queued = /pending 排队消息——登记稳定编号与消息摘要（正文 + 图片 + 文件名），并跳过用户输入原因与 restart。 */
export interface InputBeginOptions {
  steer?: boolean
  queued?: QueuedMeta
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
  inputBegin(id: string, options?: InputBeginOptions): boolean
  /** 尚未 claim 的 /pending 排队消息，编号升序。 */
  pendingList(): ReadonlyArray<PendingMark>
  /** /pending remove：从宿主 inbox 撤回编号 no 的未 claim 排队消息并当场结算
   *  （[INFO]，唤醒锚点为 [WARNING]）。编号不存在 / 已 claim / 宿主未撤回或抛错 → false，不碰台账、不提示。 */
  removePending(no: number): boolean
  noteDirectWake(id: string): void
  clearDirectWake(id: string): void
  inputDeliveryFailed(id: string, reason: string): void
  onInteractionStart(): InteractionToken
  isInteractionActive(token: InteractionToken): boolean
  onInteractionEnd(token: InteractionToken): boolean
  currentCtx(): FooterCtx
  setOutputInterval(sec: number): void
  /** 实时旁路：一个逻辑气泡（string 自动包 textBubble）；不入 FIFO、不带 footer。 */
  sendRealtime(bubble: string | Bubble): Promise<boolean>
  sendRealtimeSeq(bubble: string | Bubble): { seq: number; promise: Promise<boolean> }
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
  /** 宿主 append 的表层操作：正常追加为 `'append'`，模型侧替换副本为 `{ op: 'replace', … }`。 */
  surfaceOp?: string | { op?: string }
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
    deps: { ...deps, clock: deps.clock ?? DEFAULT_CLOCK, readable: deps.readable ?? DEFAULT_READABLE },
    ctx: null,
    disposer: undefined,
    disposers: [],
    mainAgent: null,
    status: 'idle',
    runAnchor: null,
    directWake: null,
    delivery: createLedger(),
    zero: zeroClearAll(),
    window: [],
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
    pendingSeq: 0,
    chain: createSendActor({ send: deps.send, pushEvent: deps.pushEvent, logger: deps.logger }),
  }

  return {
    wire: (ctx) => wire(machine, ctx),
    // 事件消费（M3，由事件循环 dispatchEvent 调用；见 docs/impl/m3-machine-events.md §3）
    handleHostEvent: (event) => handleHostEvent(machine, event),
    handleTick: (event) => handleTick(machine, event),
    onSent: (seq, ok) => onSent(machine, seq, ok),
    inputBegin: (id, options) => inputBegin(machine, id, options),
    pendingList: () => ledgerPendingList(machine.delivery),
    removePending: (no) => removePending(machine, no),
    noteDirectWake: (id) => { machine.directWake = id },
    clearDirectWake: (id) => { if (machine.directWake === id) machine.directWake = null },
    inputDeliveryFailed: (id, reason) => inputDeliveryFailed(machine, id, reason),
    onInteractionStart: () => onInteractionStart(machine),
    isInteractionActive: (token) => machine.zero.interaction === token,
    onInteractionEnd: (token) => onInteractionEnd(machine, token),
    currentCtx: () => currentCtx(machine),
    setOutputInterval: (sec) => setOutputInterval(machine, sec),
    sendRealtime: (bubble) => sendRealtimeSeq(machine, bubble).promise,
    sendRealtimeSeq: (bubble) => sendRealtimeSeq(machine, bubble),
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

/**
 * 模型侧表层替换副本（research dsh-compaction-events §2.6）：宿主的 tool-result pruner 在压力
 * 压缩达标时用 `surfaceOp: { op: 'replace' }` 追加的 `tool/result`。它的 turn/step/callId 沿用
 * 被替换的原事件、正文是修剪版，只改变模型看到的内容，不是新的工具结果：静默忽略。
 * 正常结果也带 `sourceEventSeqs`（指向 `tool/call`），只能按 surfaceOp 判别。
 */
function isSurfaceReplacement(event: SessionEventEnvelope): boolean {
  return typeof event.surfaceOp === 'object' && event.surfaceOp !== null && event.surfaceOp.op === 'replace'
}

function onSessionEvent(machine: MachineState, sessionEvent: unknown) {
  // 宿主边界收窄：session/event 信封（data 按 kind 在各 handler 内再收窄）。
  const event = sessionEvent as SessionEventEnvelope
  switch (event.type) {
    case 'assistant/message': return onAssistantMessage(machine, event)
    case 'assistant/attempt': return onAssistantAttempt(machine, event)
    case 'tool/call': return onToolCall(machine, event)
    case 'tool/result': return isSurfaceReplacement(event) ? undefined : onToolResult(machine, event)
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

/** flush.ts 窄视图（fifo-restructure §8）：状态经 machine 引用活读（zero/status/configuredSec 会被重赋值）。 */
function flushView(machine: MachineState): FlushView {
  return {
    state: machine,
    deps: machine.deps,
    deliveryEmpty: () => ledgerSize(machine.delivery) === 0,
    currentCtx: () => currentCtx(machine),
    enqueue: (bubble) => { enqueue(machine, bubble) },
  }
}

/**
 * 工具窗口（fifo-restructure §3.1）：窗口 tick 驱动入 FIFO 时机，window 成员资格
 * 同时是 A 的 call 并入资格；result 回填资格不看窗口（判 owner done）。
 * toolSettleDelayMs=0 时同步迁移（不能等 0ms timer：随后同 step 的 tool/call 查不到
 * window 中的 A，建独立 B）；timer 只入队（design §1 纪律 1），迟到 tick 在 handleTick
 * 消费时按 window 成员资格 no-op。
 */
function startWindow(machine: MachineState, block: LiveBlock) {
  if (machine.toolSettleDelayMs === 0) {
    enterFifo(flushView(machine), block)
    return
  }
  block.timer = machine.deps.clock.setTimeout(
    () => machine.deps.pushEvent({ type: 'tick', kind: 'tool', id: block.id }),
    machine.toolSettleDelayMs,
  )
}

/**
 * C/E/N/回合结束提示：创建时定稿（sealed 项，fifo-restructure §3.2 规则 2）。
 * finalize 空早退在 drainWindow 之前——空块不入 FIFO、不触发保序收入（0 间隔等价：
 * 空 C/N 不会提前封口窗口中的 A）。非空时先静默迁移窗口块再入队，FIFO 顺序 = 创建序。
 */
function emit(machine: MachineState, block: CompleteBlock) {
  const item = finalize(block, machine.deps)
  if (item === null) return
  drainWindow(flushView(machine))
  pushItem(machine, item)
}

function pushItem(machine: MachineState, item: FifoItem) {
  fifoPush(machine.fifo, item)
  pump(flushView(machine))
}

function warnIfOpenB(machine: MachineState) {
  if (machine.window.some(block => block.kind === 'tool')) {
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

/** 实时输出：无可见部件则不发（与完整块的空块丢弃一致）。用于非预期工具事件与压缩块 K；不传 readable，不出媒体。 */
function renderRealtime(machine: MachineState, block: Block): void {
  const parts = machine.deps.render(block, machine.deps.prefsSnapshot())
  if (!hasVisibleParts(parts)) return
  enqueue(machine, parts)
}

/** 非预期 tool/call：不建 B、不开窗口；登记名字与参数只为给随后到达的结果用（block 缺省 = 无 owner，迟到结果按 C）。 */
function unexpectedCall(machine: MachineState, call: ToolCallData): void {
  machine.deps.logger.warn('unexpected tool/call: its step/turn already ended', { callId: call.callId, turn: call.turn, step: call.step })
  setTool(machine.calls, call.callId, call.name, undefined, call.arguments)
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
    argsRaw: record !== undefined && record !== null ? record.argsRaw : undefined,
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

// 空目标 A 的清因（clearEmptyTarget + settleUser）移入 flush.ts 的 flushFifo
// （fifo-restructure §3.3：空 A 在 flush render 后判定并清因）。

/**
 * claimed 未可见一律 WARN：claimed 的条目要么是唤醒锚点（没发成功气泡，格留给 idle 标记），
 * 要么已发过成功气泡（格已关）——再扣都会破坏用户侧计数。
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
 * 从宿主 inbox 撤回一条未 claim 的消息并当场结算（withdrawUnclaimed 与 removePending 共用）。
 * 宿主删除成功会同步 emit agent/inbox/discarded，这里当场结算，晚到的 discarded 因条目已删而 no-op。
 * 返回 false 表示消息已不在待办（如 /esc 后到达、已被重新唤醒的新回合领走）或宿主调用抛错
 * （warn 一条）：这时不删台账、不提示，留给后续的 claimed/discarded 事件。
 */
function withdrawOne(machine: MachineState, id: string): boolean {
  const withdraw = machine.deps.withdraw
  if (withdraw === undefined) return false
  let removed = false
  try {
    removed = withdraw(id)
  } catch (error) {
    machine.deps.logger.warn('withdraw failed', { id, error: error instanceof Error ? error.message : String(error) })
    return false
  }
  if (!removed) return false
  reportDiscard(machine, id)
  return true
}

/**
 * core 代用户撤回还没被领取的消息（status-flow §3.3）：`running → idle` 时调用，且在清
 * runAnchor 之前——被撤回的唤醒锚点按 WARN 处理。只动台账里未 claimed 的条目：已领取的由
 * failClaimed 按丢失处理；宿主退回的已领取消息和其它来源的通知不在台账里，不动。
 * 一条撤回失败不打断 idle 收尾（withdrawOne 内 warn 后返回）：后面的 runAnchor/zero 清理与
 * idle 标记都依赖本函数正常返回。
 */
function withdrawUnclaimed(machine: MachineState): void {
  for (const [id, entry] of [...machine.delivery.entries]) {
    if (entry.claimed) continue
    withdrawOne(machine, id)
  }
}

/** /pending remove：按稳定编号定位未 claim 的排队条目 → withdrawOne（成功即 reportDiscard）。三种失败共用 false。 */
function removePending(machine: MachineState, no: number): boolean {
  for (const [id, entry] of machine.delivery.entries) {
    if (entry.pending === undefined || entry.pending.no !== no || entry.claimed) continue
    return withdrawOne(machine, id)
  }
  return false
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
  machine.window.push(assistant)
  startWindow(machine, assistant)
}

function onAssistantAttempt(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：assistant/attempt 载荷（与 assistant/message 同形）。
  const data = event.data as AssistantMessageData
  const records = machine.deps.stream.expandAssistantStream(data.stream)
  recordFirstStream(machine, records)
  emit(machine, makeAttempt(nextId(machine), records, latestSnapshot(machine)))
}

/**
 * call 并入查找（fifo-restructure §3.1）：同 turn/step、仍在工具窗口的 A。
 * 查找域仅 window——A 入 FIFO 即截止 call 并入（窗口到期与保序收入同效），此后同
 * step call 建独立 B（块序与事件到达序一致）。!done 对 window 成员结构性恒真
 * （flushFifo 先出队再置 done、reset 置 done 后即清容器），保留作防御。
 */
function findWindowAssistant(machine: MachineState, turn: number | undefined, step: number | undefined): AssistantBlock | undefined {
  const match = (block: LiveBlock): block is AssistantBlock =>
    block.kind === 'assistant' && !block.done && turn === block.turn && step === block.step
  return machine.window.find(match)
}

function onToolCall(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：tool/call 载荷。
  const call = event.data as ToolCallData
  if (call.name === 'ask_user_question') {
    setHidden(machine.calls, call.callId)
    return
  }
  if (stepEnded(machine, call.turn, call.step)) return unexpectedCall(machine, call)
  const assistant = findWindowAssistant(machine, call.turn, call.step)
  if (assistant !== undefined) {
    // 仅 window 命中（A 入 FIFO 即截止 call 并入；无 deadline 检查——deadline
    // 已过、迁移 tick 未消费时 A 仍在 window，照常并入，见 §6 #15 已声明边界）。
    assistant.segments.push({ callId: call.callId, name: call.name, argsRaw: call.arguments })
    setTool(machine.calls, call.callId, call.name, assistant, call.arguments)
    return
  }
  const windowAssistant = machine.window.find(block => block.kind === 'assistant') as AssistantBlock | undefined
  if (windowAssistant !== undefined && (call.turn !== windowAssistant.turn || call.step !== windowAssistant.step)) {
    // call 与窗口 A 的 turn/step 不匹配（异常乱序）：A 居留不迁移，仅 warn。
    machine.deps.logger.warn('tool/call outside A turn/step window')
  }
  const tool = makeTool(nextId(machine), call, latestSnapshot(machine))
  setTool(machine.calls, call.callId, call.name, tool, call.arguments)
  machine.window.push(tool)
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
  const block = record.block
  if (block === undefined || block.done) {
    // 无 owner（非预期调用只登记名）或 owner 已随某次 flush 定稿：按 C 输出。
    emitResult()
    return
  }
  if (block.kind === 'assistant') {
    // A 回填不迁移：A 留在原容器等自己的窗口（fifo-restructure §3.1）。
    const segment = block.segments.find(candidate => candidate.callId === callId)
    if (segment === undefined) {
      machine.deps.logger.warn('tool result without segment', { callId })
      emitResult()
      return
    }
    segment.result = result
    return
  }
  // B 收到 result 立即入 FIFO（0 间隔「结果到达即发」锚点）；已在 FIFO 则仅回填（防重复入队）。
  block.result = result
  if (machine.window.includes(block)) {
    // 乱序兜底（fifo-restructure §3.2 规则 4）：先迁移创建序更早的窗口块。
    drainWindow(flushView(machine), block)
    enterFifo(flushView(machine), block)
  }
}

function onStepStart(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：step/start 载荷。
  const data = event.data as StepEventData
  machine.progress = { turn: data.turn, step: data.step, ended: false }
  warnIfOpenB(machine)
  drainWindow(flushView(machine))
  if (zeroEffectiveSec(machine.zero, machine.configuredSec) === 0) flush(flushView(machine), 'running')
  else pump(flushView(machine))
  beginStep(machine, event.time ?? machine.deps.clock.now())
}

function onStepEnd(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：step/end 载荷。
  const data = event.data as StepEventData
  if (data.turn === machine.progress.turn && data.step === machine.progress.step) machine.progress.ended = true
  closeUnfinishedTools(machine)
}

/**
 * step/end 时该 step 无结果的 B（fifo-restructure §3.5 双容器扫描）：
 * window 者标记 unfinished 后逐块迁移（逐块结算——现行行为，step/end 不在合并边界清单）；
 * FIFO 居留者（窗口到期已入队、可并入 result）仅标记，随其后的 flush 定稿为警告行。
 * 两条容器之外按调用登记再补两条（tool-renderers §4.6）：调用块此前已发出的另起一条实时警告；
 * 已并入 A 但 A 尚未发出的调用段标为未结束，由 renderAssistant 用警告行替换。
 */
function closeUnfinishedTools(machine: MachineState): void {
  for (const block of [...machine.window]) {
    if (block.kind !== 'tool') continue
    machine.deps.logger.warn('tool block still open at step/end: no result', { id: block.id, name: block.name })
    block.unfinished = true
    enterFifo(flushView(machine), block)
  }
  for (const item of machine.fifo.items) {
    if (!isLiveItem(item) || item.block.kind !== 'tool') continue
    const block = item.block
    if (block.unfinished === true || block.result !== undefined) continue
    if (block.turn === machine.progress.turn && block.step === machine.progress.step) {
      machine.deps.logger.warn('tool block still unfinished in fifo at step/end', { id: block.id, name: block.name })
      block.unfinished = true
    }
  }
  closeUnfinishedCalls(machine)
}

/**
 * 未结束工具调用的两条补充（tool-renderers §4.6），按调用登记扫描（仍登记 = 仍无结果）：
 * ① owner 已 done（调用块或所在 A 此前已发出）：另起一条实时警告；
 * ② owner 是未发出的 A：把该调用段标为未结束。
 * window / FIFO 里未 done 的 B 已由 closeUnfinishedTools 的两段容器扫描处理。已标记者不重复提示。
 */
function closeUnfinishedCalls(machine: MachineState): void {
  for (const [callId, record] of machine.calls) {
    if (record === null || record.block === undefined) continue
    const block = record.block
    if (block.kind === 'assistant') {
      const segment = block.segments.find(candidate => candidate.callId === callId)
      if (segment === undefined || segment.unfinished === true) continue
      segment.unfinished = true
      if (block.done) warnUnfinishedCall(machine, callId, record)
    } else if (block.done && block.unfinished !== true) {
      block.unfinished = true
      warnUnfinishedCall(machine, callId, record)
    }
  }
}

/** 调用块此前已发出的未结束调用：另起一条实时警告——复用 B 未结束的渲染路径与文案，不入 FIFO、无 footer。 */
function warnUnfinishedCall(machine: MachineState, callId: string, record: { name: string; argsRaw?: string }): void {
  const notice = makeTool(nextId(machine), { callId, name: record.name, arguments: record.argsRaw ?? '' }, {})
  notice.unfinished = true
  renderRealtime(machine, notice)
}

function onTurnStart(machine: MachineState, event: SessionEventEnvelope) {
  // 宿主边界收窄：turn/start 载荷。
  machine.progress = { turn: (event.data as TurnStartData).turn, step: 0, ended: false }
  setCompaction(machine.zero, false) // 缺失 compaction/end 的兜底
  machine.compactSummary = undefined
  noteTurn(machine.zero)
  warnIfOpenB(machine)
  drainWindow(flushView(machine))
  flush(flushView(machine), 'running')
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
  restart(flushView(machine))
  renderRealtime(machine, makeCompactStart(currentCtx(machine)))
}

function onCompactionSummary(machine: MachineState, event: SessionEventEnvelope) {
  if (machine.zero.compaction !== true) return // 压缩未打开：迟到的 summary
  // 宿主边界收窄：compaction/summary 载荷。
  const data = event.data as CompactionSummaryData
  machine.compactSummary = data.summary
  setCompaction(machine.zero, false)
  restart(flushView(machine))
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
  restart(flushView(machine))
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
 * tool：块仍在 window 才迁移——迟到 tick（已迁移/已 reset）no-op，
 * window 成员资格是 closed 删除后的唯一防线（fifo-restructure 不变量 4）。
 * flush：走 flushFifo 主体（不动窗口；footerStatus 取消费时 machine.status，
 * 入队序保证与 fire 时一致）。
 */
function handleTick(machine: MachineState, event: TickEvent) {
  switch (event.kind) {
    case 'tool': {
      const block = machine.window.find(candidate => candidate.id === event.id)
      if (block === undefined) return undefined // 块已迁移：迟到 tick，no-op
      return enterFifo(flushView(machine), block)
    }
    case 'flush':
      // interval 定时器到点：只定稿 FIFO 里已有的块，不迁移仍在工具窗口里的 A/B。
      return flushFifo(flushView(machine))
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
  const hadB = machine.window.some(block => block.kind === 'tool')
  if (hadB) machine.deps.logger.warn('tool block still open at idle')
  drainWindow(flushView(machine))
  clearCalls(machine.calls)
  if (hadB) {
    flush(flushView(machine), 'running') // 窗口 B 迁移后随 FIFO 既有块一起以 running footer 定稿，再发 D
    enqueue(machine, IDLE_TEXT)
  } else if (!flush(flushView(machine), 'idle')) {
    enqueue(machine, IDLE_TEXT)
  }
}

function onClaimed(machine: MachineState, message: { id: string }) {
  const looked = claim(machine.delivery, message.id)
  if (!looked.found) return
  const entry = looked.entry
  if (entry === undefined || entry.claimed) return // 重复 claim：no-op，不得二次发成功气泡
  entry.claimed = true
  entry.steer = false // claim 后不再用插话失败文案
  if (message.id === machine.runAnchor) return
  // 成功气泡按来源选文案（input-turn-control §3.3）：只有 /pending 排队的消息用 [排队消息]，其余非锚点一律 [插话]。
  enqueue(machine, entry.pending !== undefined ? FOLLOWUP_OK_TEXT : STEER_OK_TEXT)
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
  // getProjections 自 0.3.0-rc.1 起取代 deprecated 的 snapshot（不再回退调用）。
  // 必须以方法调用形式 feature-detect（类方法，裸函数引用丢 this）；
  // 缺失 → undefined，走 tokenMeter / lastUsage fallback。
  const view = read(() => {
    const projections = ctx.sessionProjections
    if (typeof projections.getProjections === 'function') {
      return projections.getProjections(mainAgent.session, ['contextPressure'])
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
// pump / restart / flush / flushFifo / drainWindow / enterFifo 移入 flush.ts
// （fifo-restructure §8 定稿管道，窄视图注入）；machine 侧统一经 flushView(machine) 调用。

/**
 * 入 send actor 并返回 { seq, promise }（seq 与 sendRealtime 同一序号空间）。
 * sendRealtime（.promise 薄壳）与 M4 的 token↔seq 台账共用此处；closed 后
 * { seq: 0, promise: false }（对齐 send actor close 语义，seq 0 = 未入队）。
 * string 入参自动包成 textBubble（实时旁路、状态气泡、失败补偿文案零改动）。
 */
function sendRealtimeSeq(machine: MachineState, input: string | Bubble): { seq: number; promise: Promise<boolean> } {
  if (machine.closed) {
    machine.deps.logger.warn('enqueue after close')
    return { seq: 0, promise: Promise.resolve(false) }
  }
  return machine.chain.enqueue(typeof input === 'string' ? textBubble(input) : input)
}

function enqueue(machine: MachineState, bubble: string | Bubble): Promise<boolean> {
  return sendRealtimeSeq(machine, bubble).promise
}

// ---------------------------------------------------------------- Core 接口

function inputBegin(machine: MachineState, id: string, options: InputBeginOptions = {}): boolean {
  if (machine.closed) return false
  if (machine.delivery.entries.has(id)) {
    machine.deps.logger.warn('inputBegin: duplicate message id')
    return true
  }
  const steer = options.steer === true
  // 排队消息不进入当前回合：不开用户输入原因、不 restart（restart 会 cancelTimer 后重新 ensureTimer，
  // 即重置聚合定时器 deadline，让每次 /pending add 把当前回合的输出再推迟一个间隔）。
  // 零间隔由它被 claim 时新回合的 turn/start 原因触发（output-flow §3.2.2.3）。
  const pending = options.queued === undefined ? undefined : { no: machine.pendingSeq++, ...options.queued }
  register(machine.delivery, id, {
    claimed: false,
    steer: steer && machine.status === 'running',
    pending,
  })
  if (pending === undefined) {
    noteUser(machine.zero)
    restart(flushView(machine))
  }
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
  restart(flushView(machine))
  return token
}

function onInteractionEnd(machine: MachineState, token: InteractionToken): boolean {
  if (!zeroEndInteraction(machine.zero, token)) return false
  restart(flushView(machine))
  return true
}

function setOutputInterval(machine: MachineState, sec: number) {
  machine.configuredSec = sec
  restart(flushView(machine))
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
  // 两容器块置 done（fifo-restructure §3.6）：此后无任何路径可再渲染/回填它们。
  for (const block of machine.window) {
    block.done = true
    machine.deps.clock.clearTimeout(block.timer)
  }
  machine.window.length = 0
  for (const item of machine.fifo.items) {
    if (isLiveItem(item)) item.block.done = true
  }
  machine.fifo.items.length = 0
  cancelTimer(machine)
  machine.zero = zeroClearAll()
  machine.pendingSeq = 0 // 排队编号随台账一起作废（/esc、自然耗尽不经 reset，编号继续）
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
    window: machine.window.map(block => ({
      id: block.id,
      kind: block.kind,
      done: block.done,
      segments: block.kind === 'assistant' ? block.segments.length : undefined,
      hasResult: block.kind === 'tool' ? block.result !== undefined : undefined,
      unfinished: block.kind === 'tool' ? block.unfinished === true : undefined,
    })),
    fifo: machine.fifo.items.map(item => isLiveItem(item)
      ? {
          id: item.block.id,
          kind: item.block.kind,
          live: true,
          done: item.block.done,
          segments: item.block.kind === 'assistant' ? item.block.segments.length : undefined,
          hasResult: item.block.kind === 'tool' ? item.block.result !== undefined : undefined,
          unfinished: item.block.kind === 'tool' ? item.block.unfinished === true : undefined,
          metrics: { ...item.block.metrics },
        }
      : { id: item.id, parts: item.parts, metrics: { ...item.metrics } }),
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
