// L1 acceptance harness: real output machine + real presentation pure
// functions + fake context/agent/session/backend + virtual clock.
// Only the frozen Core API and DSH events are used; inspect() is debug-only.

import { createMachine } from '../../dist/src/output/machine.js'
import { render } from '../../dist/src/output/render.js'
import { footer, formatCtx } from '../../dist/src/output/footer.js'
import {
  expandAssistantStream, isTokenDelta, firstRecordTime, firstTokenTime,
} from '../../dist/src/output/stream.js'
import { computeTtft, computeTps, computeThinkingMs } from '../../dist/src/output/metrics.js'
import type { Agent, HostContext, PressureView, SessionRef } from '../../src/host.js'
import type {
  Core, MetricsHelpers, StreamHelpers,
} from '../../src/output/machine.js'
import type { BlockMetrics, Usage } from '../../src/output/blocks.js'
import type { RenderPrefs } from '../../src/output/render.js'
import type { InteractionToken, ZeroTurn, ZeroUser } from '../../src/output/zero.js'
import { createClock, settleMicrotasks } from './acceptance-clock.js'
import type { FakeClock } from './acceptance-clock.js'
import { createFakeBackend } from './acceptance-backend.js'
import type { FakeBackend, SendCall } from './acceptance-backend.js'
import { createFakeCtx, createFakeAgent, createFakeSession } from './acceptance-context.js'
import type { FakeAgentIdentity, FakeCtx, FakeSession, FakeSessionEvent } from './acceptance-context.js'
import type { FakeEvent } from './acceptance-events.js'
import { createMachineEventPump } from './machine-event-pump.js'

export function defaultPrefs(): RenderPrefs {
  return {
    showTools: { pattern: /.*/, maxArgLines: 1 },
    showToolsResult: { pattern: /.*/, maxResultLines: 20 },
    showThinking: { enabled: true, maxLines: 20 },
    showCompactSummary: { maxLines: 3 },
    showSubagentResult: true,
    argsLineWidth: 150,
    toolResultsLineWidth: 500,
    textResultsLineWidth: 10000,
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
    markdown: false,
  }
}

export const STREAM: StreamHelpers = Object.freeze({
  expandAssistantStream,
  isTokenDelta,
  firstRecordTime,
  firstTokenTime,
})

export const METRICS: MetricsHelpers = Object.freeze({ computeTtft, computeTps, computeThinkingMs })

/** inspect() 里 A/B 块的一行（window 与 live FIFO 项同形）。 */
export interface BlockInspectRow {
  id: number
  kind: string
  done: boolean
  segments: number | undefined
  hasResult: boolean | undefined
  unfinished: boolean | undefined
}

/** sealed FIFO 项（C/E/N/回合结束提示）在 inspect() 里的一行。 */
export interface SealedFifoRow {
  id: number
  text: string
  metrics: BlockMetrics
}

/**
 * machine.inspect() 的快照视图。Core.inspect() 按设计声明为 unknown（非冻结接口、仅测试/调试），
 * 这里按 src/output/machine.ts inspect() 的真实形状收窄，供验收断言读取 fifo/delivery/zero/window。
 */
export interface MachineInspectView {
  status: 'running' | 'idle'
  mainAgent: Agent | null
  runAnchor: string | null
  directWake: string | null
  configuredSec: number
  closed: boolean
  delivery: { size: number; pending: boolean; ids: string[] }
  zero: {
    user: ZeroUser | undefined
    turn: ZeroTurn | undefined
    interaction: InteractionToken | undefined
    compaction: boolean
  }
  window: BlockInspectRow[]
  fifo: Array<(BlockInspectRow & { live: true; metrics: BlockMetrics }) | SealedFifoRow>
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
  compactSummary: boolean
}

/** Core + 有类型的 inspect()（machine.ts 的 inspect 返回值即 MachineInspectView；Omit 以免交叉后调用仍取 unknown 签名）。 */
export type InspectableCore = Omit<Core, 'inspect'> & { inspect(): MachineInspectView }

export interface MachineHarnessOptions {
  clock?: FakeClock
  backend?: FakeBackend
  toolSettleDelayMs?: number
  outputIntervalSec?: number
  prefs?: RenderPrefs
  projection?: PressureView | ((session: SessionRef, keys: string[]) => PressureView | undefined)
  tokenMeter?: PressureView | ((session: SessionRef) => PressureView | undefined)
  agentStatus?: 'idle' | 'running'
  attach?: boolean
  session?: FakeSession
  /** idle 撤回注入（缺省只记录到 withdrawn）。 */
  withdraw?: (id: string) => boolean
}

/** L1 harness：真实 machine + 假 ctx/agent/session/backend + 虚拟时钟。 */
export interface MachineHarness {
  machine: InspectableCore
  ctx: FakeCtx
  session: FakeSession
  agent: FakeAgentIdentity
  backend: FakeBackend
  clock: FakeClock
  prefs: RenderPrefs
  warnings: string[]
  withdrawn: string[]
  emit(event: FakeEvent): FakeSessionEvent
  append(type: string, data?: unknown, time?: number): FakeSessionEvent
  status(next: string): void
  claimed(id: string, turn?: number): void
  discarded(id: string): void
  disposed(): void
  agentError(turn?: number, step?: number, error?: Error): void
  settle(): Promise<void>
  advance(ms: number): Promise<void>
  texts(): string[]
  sendCalls(): SendCall[]
  inspect(): MachineInspectView
  assertNoHandlerErrors(): void
}

export function createMachineHarness(options: MachineHarnessOptions = {}): MachineHarness {
  const clock = options.clock ?? createClock()
  const warnings: string[] = []
  // 回合异常结束时的撤回（status-flow §3.3）：默认只记录；测试用 h.discarded(id) 模拟宿主的 discarded。
  const withdrawn: string[] = []
  const logger = {
    warn: (...args: unknown[]) => warnings.push(args.map(value => String(value)).join(' ')),
    info: () => {},
    debug: () => {},
  }
  const backend = options.backend ?? createFakeBackend({ clock })
  const ctx = createFakeCtx({
    projection: options.projection,
    tokenMeter: options.tokenMeter,
    logger,
  })
  const session = options.session ?? createFakeSession({ clock })
  const agent = createFakeAgent({ session, status: options.agentStatus ?? 'idle' })
  const prefs = options.prefs ?? defaultPrefs()

  // M3：machine 事件经同步泵消费（真实运行时归事件循环；见 machine-event-pump.ts）
  const pump = createMachineEventPump()
  const machine = createMachine({
    logger,
    config: {
      toolSettleDelayMs: options.toolSettleDelayMs ?? 500,
      outputIntervalSec: options.outputIntervalSec ?? 0,
    },
    prefsSnapshot: () => prefs,
    send: bubble => backend.send(bubble),
    pushEvent: pump.push,
    clock,
    render,
    footer,
    stream: STREAM,
    metrics: METRICS,
    withdraw: options.withdraw ?? ((id) => {
      withdrawn.push(id)
      return true
    }),
  // inspect() 在 Core 上声明为 unknown（非冻结接口）；这里按 machine.ts inspect() 的真实形状收窄（MachineInspectView）。
  }) as InspectableCore
  pump.attach(machine)

  // L1 假 ctx 只实现 machine 读的面（on/logger/sessionProjections/tokenMeter），HostContext 的其余服务不提供。
  machine.wire(ctx as unknown as HostContext)
  session.onEvent = (current, event) => ctx.dispatch('session/event', current, event)
  if (options.attach !== false) {
    // L1 最小 agent 只带 id/status/session：machine 的 attachMainAgent 只读这三项。
    machine.attachMainAgent(agent as unknown as Agent)
  }

  const emit = (event: FakeEvent): FakeSessionEvent => {
    if (!event || typeof event.type !== 'string') throw new Error('emit: invalid event')
    return session.append(event.type, event.data, { time: event.time })
  }

  // advance 内引用 harness.settle：显式注解避免自引用推断（ts7022/7023）。
  const harness: MachineHarness = {
    machine,
    ctx,
    session,
    agent,
    backend,
    clock,
    prefs,
    warnings,
    withdrawn,
    emit,
    append: (type, data, time) => session.append(type, data, { time }),
    status(next) {
      if (agent.status === next) return
      agent.status = next
      ctx.dispatch('agent/status', { agent, status: next })
    },
    claimed(id, turn = 1) {
      ctx.dispatch('agent/inbox/claimed', { agent, message: { id }, turn })
    },
    discarded(id) {
      ctx.dispatch('agent/inbox/discarded', { agent, message: { id } })
    },
    disposed() {
      ctx.dispatch('agent/disposed', { agent })
    },
    agentError(turn = 1, step = 1, error = new Error('boom')) {
      ctx.dispatch('agent/error', { agent, turn, step, error })
    },
    async settle() {
      await settleMicrotasks(24)
    },
    async advance(ms) {
      clock.advance(ms)
      await harness.settle()
      if (clock.errors.length > 0) throw clock.errors[0]
    },
    texts: () => backend.texts(),
    sendCalls: () => backend.calls,
    inspect: () => machine.inspect(),
    assertNoHandlerErrors() {
      if (ctx.errors.length > 0) throw ctx.errors[0].error
    },
  }
  return harness
}
