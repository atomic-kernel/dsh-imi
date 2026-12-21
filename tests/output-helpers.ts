// output 单测共享 harness（不是测试文件本身）：fake clock/ctx/send/render/footer/metrics。
// 不依赖 presentation/foundation 的实现文件。
//
// 类型来源：运行时值仍从 dist/ 取；类型一律取自 src/（宿主面取 src/host.ts，零 DSH import）。
// 假对象（ctx/agent）只实现了被消费的成员，在交给真实代码的接缝处用 `as unknown as T` 收窄。

import type { Agent, HostContext, PressureView, SessionEvent, SessionProjectionsService, SessionRef, TokenMeterService } from '../src/host.js'
import type { Bubble, BubblePart } from '../src/backends.js'
import type { Block, BlockMetrics, ContentPart, LiveBlock, ToolResult, Usage } from '../src/output/blocks.js'
import type { MachineDeps, MachineState, RenderFn, FooterFn, Clock, Core, StreamHelpers, MetricsHelpers } from '../src/output/machine.js'
import type { RenderPrefs } from '../src/output/render.js'
import type { ReadableFn } from '../src/output/render.js'
import { render as realRender } from '../dist/src/output/render.js'
import type { ExpandedRecord } from '../src/output/stream.js'
import type { InteractionToken, ZeroTurn, ZeroUser } from '../src/output/zero.js'
import { createMachine } from '../dist/src/output/machine.js'
import { textBubble } from '../dist/src/backends.js'
import { bubbleToText } from '../dist/backends/shared/src/bubble.js'
import { createMachineEventPump } from './helpers/machine-event-pump.js'

// ---------------------------------------------------------------- 类型视图（测试读取面）

/** 测试假时钟：setTimeout 登记在表里，advance 同步触发到期回调（保持与宿主相同的同步调用栈）。 */
export interface FakeClock extends Clock {
  advance(ms: number): void
  pending(): number
}

/** 宿主事件监听（ctx.on 登记的 handler；载荷由各监听自己收窄）。 */
export type HostHandler = (...args: unknown[]) => void

export interface CtxOptions {
  /** sessionProjections.snapshot/getProjections 的返回（machine currentCtx 的首选来源）。 */
  projection?: (session: SessionRef, keys: string[]) => PressureView | undefined
  /** 0.2.2-rc.5 只有 snapshot()；`projectionsApi: 'getProjections'` 覆盖 0.3.0-rc.1 分支。 */
  projectionsApi?: 'getProjections'
  tokenMeter?: (session: SessionRef) => PressureView | undefined
}

/** 假 ctx：只有 on/dispatch（+ footer 消费的 sessionProjections/tokenMeter）；其余宿主服务不存在。
 *  marker 用来验证 machine 以方法形式调用（保 this）。 */
export interface FakeCtx {
  on(name: string, fn: HostHandler, options?: { prepend?: boolean }): () => void
  dispatch(name: string, ...args: unknown[]): void
  handlers: Map<string, HostHandler[]>
  sessionProjections: SessionProjectionsService & { marker: string }
  tokenMeter: TokenMeterService
}

/** 测试 render 回调的 duck-typing 视图：machine/flush 只把 A/B/C/E/N/回合结束块交给 render，
 *  回调按 kind 读 text/name/result/id（没有该字段的 kind 读到 undefined）。 */
export type BlockView = Block & { text?: string; id?: number; name?: string; result?: ToolResult }

/** inspect() 的 window 条目（A/B 块快照：segments 仅 A 有值，hasResult/unfinished 仅 B 有值）。 */
export interface InspectWindowItem {
  id: number
  kind: LiveBlock['kind']
  done: boolean
  segments: number | undefined
  hasResult: boolean | undefined
  unfinished: boolean | undefined
}

/** inspect() 的 fifo 条目并集视图：live 项（A/B 块引用）带 kind/live/done/segments/hasResult/unfinished，sealed 项带 parts。 */
export interface InspectFifoItem {
  id: number
  kind?: LiveBlock['kind']
  live?: true
  done?: boolean
  segments?: number
  hasResult?: boolean
  unfinished?: boolean
  parts?: BubblePart[]
  metrics: BlockMetrics
}

/** machine.inspect() 的快照形状（Core.inspect() 声明为 unknown；单测按此视图读取）。
 *  progress 对应 machine 内部未导出的 StepProgress。 */
export interface InspectView {
  status: MachineState['status']
  mainAgent: Agent | null
  runAnchor: string | null
  directWake: string | null
  configuredSec: number
  closed: boolean
  delivery: { size: number; pending: boolean; ids: string[] }
  zero: { user: ZeroUser | undefined; turn: ZeroTurn | undefined; interaction: InteractionToken | undefined; compaction: boolean }
  window: InspectWindowItem[]
  fifo: InspectFifoItem[]
  timer: unknown
  metrics: {
    ctxWindow: number | undefined
    lastUsage: Usage | undefined
    latest: BlockMetrics | null
    stepStartAt: number | undefined
    firstStreamRecordAt: number | undefined
  }
  calls: number
  progress: { turn: number | null; step: number; ended: boolean }
  /** inspect 只给出「是否有待输出的摘要」布尔值。 */
  compactSummary: boolean
}

/** turn/end 的 reason（machine 只读 kind；其余字段原样进入提示 JSON）。 */
export interface TurnEndReason {
  kind: string
  reason?: unknown
  error?: unknown
}

export interface AssistantMessageInput {
  turn?: number
  step?: number
  text?: string
  reasoning?: string
  interrupted?: boolean
  /** 宿主紧凑流记录（由注入的 stream.expandAssistantStream 展开）。 */
  stream?: unknown
  usage?: Usage
  content?: ContentPart[]
  time?: number
}

export interface AssistantAttemptInput {
  turn?: number
  step?: number
  stream?: unknown
  time?: number
}

export interface ToolCallInput {
  turn?: number
  step?: number
  callId?: string
  name?: string
  args?: string
  time?: number
}

export interface ToolResultInput {
  turn?: number
  step?: number
  callId?: string
  text?: string
  isError?: boolean
  error?: { name?: string; code?: string; reason?: string }
  meta?: unknown
  time?: number
}

export interface UserMessageInput {
  id?: string
  source?: string
  text?: string
  content?: ContentPart[]
}

export interface HarnessOptions {
  agentStatus?: 'idle' | 'running'
  toolSettleDelayMs?: number
  outputIntervalSec?: number
  ctx?: CtxOptions
  clock?: FakeClock
  prefsSnapshot?: MachineDeps['prefsSnapshot']
  send?: MachineDeps['send']
  /** 缺省 send 的返回值（按已发送气泡的文本形态计算）。 */
  sendResult?: (bubble: Bubble, sent: string[]) => boolean
  /** 测试 render 可返回字符串（harness 包成 textBubble）或部件数组；传 realRender 走真实渲染。 */
  render?: (block: Block, prefs: RenderPrefs, readable?: ReadableFn) => string | Bubble
  /** 宿主路径可读判定（抽图 / present 出文件用）；缺省真实 statSync。 */
  readable?: ReadableFn
  footer?: FooterFn
  stream?: StreamHelpers
  metrics?: MetricsHelpers
  withdraw?: (id: string) => boolean
  agent?: Agent
  /** false：不自动 attachMainAgent。 */
  attach?: boolean
  /** 历史字段：harness 不读。 */
  agentInstall?: boolean
}

export interface Harness {
  machine: Core
  ctx: FakeCtx
  /** createMachine 的注入（pushEvent 例外：由同步泵在创建时注入，见 createHarness）。 */
  deps: Omit<MachineDeps, 'pushEvent'> & { clock: FakeClock }
  /** 缺省 send 收到的逻辑气泡（原样）。 */
  bubbles: Bubble[]
  /** 缺省 send 收到的气泡折回的文本（纯文本气泡就是其文字）。 */
  sent: string[]
  /** logger.warn 收到的实参列表（首项为消息文本）。 */
  warnings: unknown[][]
  clock: FakeClock
  agent: Agent
  status(next: 'running' | 'idle'): void
  emitSession(event: SessionEvent): void
  emitAgent(name: string, payload?: Record<string, unknown>): void
  withdrawn: string[]
  inspect(): InspectView
  turnStart(turn?: number): void
  stepStart(turn?: number, step?: number): void
  stepEnd(turn?: number, step?: number): void
  turnEnd(turn?: number, reason?: TurnEndReason): void
  assistantMessage(input?: AssistantMessageInput): void
  assistantAttempt(input?: AssistantAttemptInput): void
  toolCall(input?: ToolCallInput): void
  toolResult(input?: ToolResultInput): void
  userMessage(input?: UserMessageInput): void
  requestContext(contextWindow: number | undefined): void
  compactionStart(): void
  compactionSummary(summary?: ContentPart[]): void
  compactionEnd(): void
  claimed(id: string): void
  discarded(id: string): void
  agentError(turn?: number): void
  disposed(): void
  /** 便捷：等发送链微任务排空。 */
  settle(): Promise<void>
}

// ---------------------------------------------------------------- 工厂

export function createClock(start = 1000): FakeClock {
  let now = start
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const handle = ++seq
      timers.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeout(handle) { timers.delete(handle as number) },
    advance(ms) {
      now += ms
      for (;;) {
        let due: { handle: number; timer: { at: number; fn: () => void } } | null = null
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

export function createCtx(options: CtxOptions = {}): FakeCtx {
  const handlers = new Map<string, HostHandler[]>()
  const ctx: FakeCtx = {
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
      [options.projectionsApi === 'getProjections' ? 'getProjections' : 'snapshot'](session: SessionRef, keys: string[]) {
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

export function defaultRender(block: Block): string {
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

function defaultTtft(stepStartAt: number | undefined, firstStreamRecordAt: number | undefined): number | undefined {
  if (!Number.isFinite(stepStartAt) || !Number.isFinite(firstStreamRecordAt)) return undefined
  // Number.isFinite 不是类型守卫：undefined 已被上一行排除，这里只为收窄。
  if (stepStartAt === undefined || firstStreamRecordAt === undefined || firstStreamRecordAt < stepStartAt) return undefined
  return firstStreamRecordAt - stepStartAt
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const clock = options.clock ?? createClock()
  const bubbles: Bubble[] = []
  const sent: string[] = []
  const warnings: unknown[][] = []
  // 回合异常结束时的撤回（status-flow §3.3）：默认只记录；测试用 h.discarded(id) 模拟宿主的 discarded。
  const withdrawn: string[] = []
  const sendResult = options.sendResult ?? (() => true)
  const deps: Harness['deps'] = {
    // machine 只调用 warn；info 是 Logger 的必选成员（未被调用）。
    logger: { warn: (...args) => { warnings.push(args) }, info: () => {} },
    config: {
      toolSettleDelayMs: options.toolSettleDelayMs ?? 500,
      outputIntervalSec: options.outputIntervalSec ?? 0,
    },
    prefsSnapshot: options.prefsSnapshot ?? (() => ({})),
    send: options.send ?? (async (bubble) => {
      bubbles.push(bubble)
      sent.push(bubbleToText(bubble))
      return sendResult(bubble, sent)
    }),
    render: (block, prefs, readable) => {
      const out = (options.render ?? defaultRender)(block, prefs, readable)
      return typeof out === 'string' ? textBubble(out) : out
    },
    readable: options.readable,
    footer: options.footer ?? ((status) => `footer:${status}`),
    stream: options.stream ?? {
      // 测试直接给展开后的记录：恒等展开。
      // 假 stream 只实现 machine 实际调用的两个方法；StreamHelpers 另声明的 isTokenDelta/firstTokenTime 未被 machine 使用。
      expandAssistantStream: (records: unknown) => records as ExpandedRecord[],
      firstRecordTime: (records: readonly ExpandedRecord[]) => records.length === 0
        ? undefined
        : Math.min(...records.map(record => record.time)),
    } as unknown as StreamHelpers,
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
  // M3：machine 事件经同步泵消费（真实运行时归事件循环；见 helpers/machine-event-pump.ts）
  const pump = createMachineEventPump()
  const machine = createMachine({ ...deps, pushEvent: pump.push })
  pump.attach(machine)
  // 假 ctx 只实现了 on/dispatch/sessionProjections/tokenMeter，按 HostContext 视图交给 machine.wire。
  machine.wire(ctx as unknown as HostContext)
  // 假 agent：只有 session.id 与 status（machine 只读 session/status，inbox 可选）。
  const agent: Agent = options.agent ?? ({ session: { id: 'main' }, status: options.agentStatus ?? 'idle' } as unknown as Agent)
  if (options.attach !== false) machine.attachMainAgent(agent)

  const status = (next: 'running' | 'idle') => { ctx.dispatch('agent/status', { agent, status: next }) }
  const emitSession = (event: SessionEvent) => { ctx.dispatch('session/event', agent.session, event) }
  const emitAgent = (name: string, payload: Record<string, unknown> = {}) => { ctx.dispatch(name, { agent, ...payload }) }

  const api: Harness = {
    machine, ctx, deps, bubbles, sent, warnings, clock, agent, status, emitSession, emitAgent,
    withdrawn,
    // Core.inspect() 声明为 unknown；单测按 InspectView 读取。
    inspect: () => machine.inspect() as InspectView,
    turnStart: (turn = 1) => emitSession({ type: 'turn/start', time: clock.now(), data: { turn } }),
    stepStart: (turn = 1, step = 1) => emitSession({ type: 'step/start', time: clock.now(), data: { turn, step } }),
    stepEnd: (turn = 1, step = 1) => emitSession({ type: 'step/end', time: clock.now(), data: { turn, step } }),
    turnEnd: (turn = 1, reason: TurnEndReason = { kind: 'completed' }) => emitSession({ type: 'turn/end', time: clock.now(), data: { turn, reason } }),
    assistantMessage: (input: AssistantMessageInput = {}) => {
      const {
        turn = 1, step = 1, text = 'hi', reasoning, interrupted = false,
        stream = [], usage, content, time = clock.now(),
      } = input
      const blocks: ContentPart[] = content ?? [
        ...reasoning === undefined ? [] : [{ type: 'reasoning', text: reasoning }],
        ...text === undefined ? [] : [{ type: 'text', text }],
      ]
      const data: { turn: number; step: number; message: { content: ContentPart[] }; stream: unknown; interrupted?: boolean; usage?: Usage } = {
        turn, step, message: { content: blocks }, stream,
      }
      if (interrupted) data.interrupted = true
      if (usage !== undefined) data.usage = usage
      emitSession({ type: 'assistant/message', time, data })
    },
    assistantAttempt: (input: AssistantAttemptInput = {}) => {
      const { turn = 1, step = 1, stream = [], time = clock.now() } = input
      emitSession({ type: 'assistant/attempt', time, data: { turn, step, stream } })
    },
    toolCall: (input: ToolCallInput = {}) => {
      const { turn = 1, step = 1, callId = 'c1', name = 'bash', args = '{}', time = clock.now() } = input
      emitSession({ type: 'tool/call', time, data: { turn, step, callId, name, arguments: args } })
    },
    toolResult: (input: ToolResultInput = {}) => {
      const { turn = 1, step = 1, callId = 'c1', text = 'out', isError = false,
        error, meta, time = clock.now() } = input
      const data: {
        turn: number
        step: number
        message: { role: 'tool'; content: ContentPart[]; source: { kind: 'tool'; callId: string }; isError: boolean }
        error?: ToolResultInput['error']
        meta?: unknown
      } = {
        turn,
        step,
        message: { role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', callId }, isError },
      }
      if (error !== undefined) data.error = error
      if (meta !== undefined) data.meta = meta
      emitSession({ type: 'tool/result', time, data })
    },
    userMessage: (input: UserMessageInput = {}) => {
      const { id = 'm1', source = 'user', text = 'hello', content } = input
      emitSession({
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
    // 便捷：等发送链微任务排空
    settle: async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() },
  }
  return api
}

export async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}
