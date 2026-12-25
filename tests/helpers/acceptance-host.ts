// L2 FakeHost: assemble the real window core (session + interactions + input +
// output machine + presentation) against a fake DSH ctx. No real dsh process,
// no network, no real timers.
//
// The fake side only emulates host contracts documented in docs/research:
// session event broadcast, agent status/inbox notifications, waterfall
// answerers, services used by session/input.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMachine } from '../../dist/src/output/machine.js'
import { render } from '../../dist/src/output/render.js'
import { textBubble } from '../../dist/src/backends.js'
import { footer, formatCtx } from '../../dist/src/output/footer.js'
import {
  expandAssistantStream, isTokenDelta, firstRecordTime, firstTokenTime,
} from '../../dist/src/output/stream.js'
import { computeTtft, computeTps, computeThinkingMs } from '../../dist/src/output/metrics.js'
import { createSessionController } from '../../dist/src/session/index.js'
import { createInteractions } from '../../dist/src/interactions/index.js'
import { createInputController } from '../../dist/src/input/index.js'
import type {
  Agent, AgentHandle, AgentDefaultModelService, AgentModel, AttachmentService, HostContext, Logger, LlmService, ModelSelection,
  PressureView, SessionEvent, SessionProjectionsService, SessionReadHandle, SessionRef,
  SessionSnapshot, SkillEntry, TokenMeterService, TurnBoundary, WorkingDirectoryService,
} from '../../src/host.js'
import type { Core, MetricsHelpers, StreamHelpers } from '../../src/output/machine.js'
import type { SessionController } from '../../src/session/index.js'
import type { Interactions } from '../../src/interactions/index.js'
import type { InputController } from '../../src/input/index.js'
import type { AskUserQuestionItem } from '../../src/interactions/parse.js'
import type { UserMessage } from '../../src/input/delivery.js'
import type { CoreConfig } from '../../src/config.js'
import { createClock, settleMicrotasks } from './acceptance-clock.js'
import type { FakeClock } from './acceptance-clock.js'
import { createFakeBackend } from './acceptance-backend.js'
import type { FakeBackend, SendCall } from './acceptance-backend.js'
import { createFakeCtx, createFakeSession, fakeFork } from './acceptance-context.js'
import type {
  FakeCtx, FakeSession, FakeSessionEvent, FakeSessionListener,
} from './acceptance-context.js'
import { createMachineEventPump } from './machine-event-pump.js'
import type { InspectableCore, MachineInspectView } from './acceptance-machine.js'
import { assistantMessage, turnStart } from './acceptance-events.js'
import type { FakeEvent } from './acceptance-events.js'

/** 核心配置（src/config.ts CoreConfig 去掉 backend 键：fake host 不经 backend 装配）。 */
export type WindowCoreConfig = Omit<CoreConfig, 'backend'>

const DEFAULT_CORE = {
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  reasoningEffort: 'high',
  permissionPreset: 'workspace-write',
  toolSettleDelayMs: 500,
  outputIntervalSec: 0,
  argsLineWidth: 150,
  toolResultsLineWidth: 500,
  textResultsLineWidth: 10000,
  separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
  markdown: false,
}

const STREAM: StreamHelpers = { expandAssistantStream, isTokenDelta, firstRecordTime, firstTokenTime }
const METRICS: MetricsHelpers = { computeTtft, computeTps, computeThinkingMs }

/** 假 agent 的 inbox（与真实 DSH 同形：nextStep/nextTurn 两条队列 + byId 索引）。 */
export interface FakeInbox {
  nextStep: UserMessage[]
  nextTurn: UserMessage[]
  byId: Map<string, UserMessage>
  cleared: number
  clear(): void
  remove(id: string): boolean
}

/** 假 agent 的 model：current() 恒回当前 selection（宿主 AgentModel 允许 null/undefined，fake 不会）。 */
export interface FakeAgentModel extends Omit<AgentModel, 'current'> {
  current(): ModelSelection
}

/**
 * L2 假 agent：宿主 Agent 合同 + 测试 spy 面（steer/followup/cancel 记录、turnSeq、selection）。
 * session 是 fake session（可 append 事件）；steer/followup 收到的是 input 层构造的 UserMessage。
 */
export interface FakeAgent extends Agent {
  session: FakeSession
  turnSeq: number
  /** 当前开着的 step 号（0 = 无开步）；h.step/finishTurn 按 real-host 形状写 step/end。 */
  stepSeq: number
  inbox: FakeInbox
  selection: ModelSelection
  steerCalls: UserMessage[]
  followupCalls: UserMessage[]
  cancelCalls: Array<{ kind: string }>
  model: FakeAgentModel
  steer(message: UserMessage): void
  followup(message: UserMessage): void
  cancel(cause: { kind: string }, options?: { keepInbox?: boolean }): void
}

function makeAgent({ session, host, selection }: { session: FakeSession; host: WindowHost; selection: ModelSelection }): FakeAgent {
  // 方法内引用 agent 自身：显式注解避免自引用推断（ts7022/7023）。
  const agent: FakeAgent = {
    session,
    id: session.header.id,
    status: 'idle',
    turnSeq: 0,
    stepSeq: 0,
    inbox: {
      nextStep: [],
      nextTurn: [],
      byId: new Map(),
      cleared: 0,
      clear() {
        agent.inbox.cleared += 1
        const queued = [...agent.inbox.nextStep.splice(0), ...agent.inbox.nextTurn.splice(0)]
        for (const message of queued) agent.inbox.byId.delete(message.id)
      },
      // 与真实 DSH 同形：remove 只删仍未领取的消息，并同步 emit discarded（status-flow §3.3）。
      remove(id) {
        const message = agent.inbox.byId.get(id)
        if (message === undefined) return false
        for (const queue of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
          const index = queue.findIndex(item => item.id === id)
          if (index !== -1) queue.splice(index, 1)
        }
        agent.inbox.byId.delete(id)
        host.ctx.dispatch('agent/inbox/discarded', { agent, message })
        return true
      },
    },
    selection: { ...selection },
    steerCalls: [],
    followupCalls: [],
    cancelCalls: [],
    model: {
      current: () => ({ ...agent.selection }),
      select(next) {
        agent.selection = { ...agent.selection, ...next }
        host.log.push(['model.select', agent.id, next])
      },
    },
    steer(message) {
      agent.steerCalls.push(message)
      agent.inbox.byId.set(message.id, message)
      agent.inbox.nextStep.push(message)
    },
    followup(message) {
      agent.followupCalls.push(message)
      agent.inbox.byId.set(message.id, message)
      agent.inbox.nextTurn.push(message)
      if (agent.status === 'idle') {
        host.setAgentStatus(agent, 'running')
        agent.turnSeq += 1
        host.emitAgent(agent, turnStart(agent.turnSeq, host.clock.now()))
      }
    },
    cancel(cause, { keepInbox } = {}) {
      agent.cancelCalls.push(cause)
      if (keepInbox === true) return
      const queued = [...agent.inbox.nextStep.splice(0), ...agent.inbox.nextTurn.splice(0)]
      for (const message of queued) {
        agent.inbox.byId.delete(message.id)
        host.ctx.dispatch('agent/inbox/discarded', { agent, message })
      }
    },
  }
  return agent
}

/** fake host 使用的目录（prefs/mru/startCwd/home 均可注入；缺省都在 root 下）。 */
export interface WindowDirs {
  root: string
  prefsDir: string
  mruFile: string
  startCwd: string
  home: string
}

export interface WindowHostOptions {
  /** 核心配置覆盖（叠在 DEFAULT_CORE 之上）。 */
  config?: Partial<WindowCoreConfig>
  /** 'pre-fork' = 模拟 DSH < 0.2.3-alpha.4 的旧宿主：无 sessionData/createFromData/readonlyView/
   *  readEvents（live 读 gated 回退 snapshotEvents），三条执行命令回升级提示。 */
  hostShape?: 'default' | 'pre-fork'
  dirs?: Partial<WindowDirs>
  clock?: FakeClock
  backend?: FakeBackend
  skills?: SkillEntry[]
  /** ctx.sessionProjections.getProjections 固定回的投影值（L2 不支持按 session 计算）。 */
  projection?: PressureView
  /** ctx.tokenMeter.contextPressure 固定回的投影值。 */
  tokenMeter?: PressureView
}

/** h.approval() 的入参（经 fake waterfall 投递给 interactions 的 approval/request）。 */
export interface ApprovalOptions {
  toolName?: string
  reason?: string
  displayReason?: { zh?: string; en?: string }
  /** 缺省为当前 agent；外部 agent 用于验证 next() 委派。 */
  agent?: Agent
  signal?: AbortSignal
}

export interface ApprovalRequestView {
  agent: Agent | null
  toolName: string
  reason?: string
  displayReason?: { zh?: string; en?: string }
  signal?: AbortSignal
}

/** 问卷条目：宿主 AskUserQuestionItem + 测试用的 id。 */
export interface QuestionItem extends AskUserQuestionItem {
  id?: string
}

/** h.question() 的入参（经 fake waterfall 投递给 interactions 的 user-questions/request）。 */
export interface QuestionOptions {
  questions?: QuestionItem[]
  /** 缺省为当前 agent；外部 agent 用于验证 next() 委派。 */
  agent?: Agent
  signal?: AbortSignal
}

export interface QuestionRequestView {
  agent: Agent | null
  questions: QuestionItem[]
  signal?: AbortSignal
}

/** createWindowHost 的返回值：装配好的 core 句柄 + fake 控制面。 */
export interface WindowHost {
  clock: FakeClock
  config: WindowCoreConfig
  dirs: WindowDirs
  root: string
  ctx: FakeCtx & FakeHostServices
  services: HostServices
  backend: FakeBackend
  session: SessionController
  /** inspect() 按 MachineInspectView 收窄（Core 上声明为 unknown）。 */
  machine: InspectableCore
  interactions: Interactions
  input: InputController
  warnings: string[]
  log: Array<[string, ...unknown[]]>
  /** 当前 active agent（无会话时 null）；fake 的 agents.create/resume 只产出 FakeAgent。 */
  readonly agent: FakeAgent | null
  readonly texts: string[]
  /** discardStaged 删掉的暂存路径（媒体路由用例断言）。 */
  readonly discarded: string[]
  readonly sendCalls: SendCall[]
  /** 提交一条气泡（可带引用气泡）；string 自动包 textBubble。 */
  inputText(text: string, quote?: string): Promise<void>
  settle(): Promise<void>
  advance(ms: number): Promise<void>
  setAgentStatus(agent: FakeAgent, next: string): void
  /** 会话事件走 agent.session.append，其余走 ctx.dispatch。 */
  emitAgent(agent: FakeAgent, event: FakeEvent | undefined): void
  /** claim = next-step 全部 + next-turn 队首（可按 count 截断），逐条 emit claimed。 */
  claimNext(agent: FakeAgent, options?: { turn?: number; count?: number }): UserMessage[]
  /** 用户消息进 live 日志（按 id 或对象），并从 byId 移除。 */
  showMessage(agent: FakeAgent, message: UserMessage | string): UserMessage
  finishTurn(agent: FakeAgent, reason?: string, options?: { idle?: boolean }): void
  finishAbort(agent: FakeAgent): void
  approval(options?: ApprovalOptions): { request: ApprovalRequestView; promise: Promise<unknown> }
  question(options?: QuestionOptions): { request: QuestionRequestView; promise: Promise<unknown> }
  assistant(agent?: FakeAgent, inputEvent?: FakeEvent): void
  step(agent?: FakeAgent, options?: { turn?: number; step?: number }): void
  /** 闭合当前开着的 step（real-host 形状：step/end 在下一步的领取与 step/start 之前）。 */
  stepEnd(agent?: FakeAgent, options?: { turn?: number; step?: number }): void
  turnStart(agent?: FakeAgent): void
  close(): Promise<void>
}

export async function createWindowHost(options: WindowHostOptions = {}): Promise<WindowHost> {
  const clock = options.clock ?? createClock()
  const backend = options.backend ?? createFakeBackend({ clock })
  const config: WindowCoreConfig = { ...DEFAULT_CORE, ...(options.config ?? {}) }
  const root = options.dirs?.root ?? await mkdtemp(join(tmpdir(), 'dsh-imi-acceptance-'))
  const dirs: WindowDirs = {
    root,
    prefsDir: options.dirs?.prefsDir ?? join(root, 'prefs'),
    mruFile: options.dirs?.mruFile ?? join(root, 'mru.json'),
    startCwd: options.dirs?.startCwd ?? root,
    home: options.dirs?.home ?? root,
  }

  const warnings: string[] = []
  const log: Array<[string, ...unknown[]]> = []
  const logger: Logger = {
    warn: (...args) => { warnings.push(args.map(String).join(' ')); log.push(['warn', ...args]) },
    info: (...args) => { log.push(['info', ...args]) },
    debug: (...args) => { log.push(['debug', ...args]) },
  }

  const services = createHostServices({
    clock, config, dirs, skills: options.skills,
    projection: options.projection, tokenMeter: options.tokenMeter,
    preFork: options.hostShape === 'pre-fork',
  })
  const base = createFakeCtx({ projection: options.projection, tokenMeter: options.tokenMeter, logger })
  // Object.assign 返回交叉类型：fake ctx 的事件面 + 宿主服务面（llm 等由此在类型上就位）。
  const ctx = Object.assign(base, services.ctx)
  ctx.llm = {
    ...ctx.llm,
    listProviders: () => [
      { id: 'deepseek-official', name: 'DeepSeek' },
      { id: 'myds', name: 'MYDS' },
    ],
    listModels: async (provider) => [{ provider, id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }],
  }
  // 假宿主 ctx（整体 shim）：实现了 core 实际调用的服务面；HostContext 合同里的 baseUrl/loader/effect
  // core 不触及、fake 不提供，sessionPersistence.open 对无日志会话只回 { close }——交给 core 时一次收窄。
  const hostCtx = ctx as unknown as HostContext

  // M3：machine 事件经同步泵消费（真实运行时归事件循环；见 machine-event-pump.ts）
  // M4：最终在 interactions 创建后 pump.attach(machine, interactions) 绑定 Sent 消费。
  const pump = createMachineEventPump()
  const machine = createMachine({
    logger,
    config: {
      toolSettleDelayMs: config.toolSettleDelayMs,
      outputIntervalSec: config.outputIntervalSec,
    },
    prefsSnapshot: () => session.prefsSnapshot(),
    send: text => backend.send(text),
    pushEvent: pump.push,
    clock,
    render,
    footer,
    stream: STREAM,
    metrics: METRICS,
    // 与 lifecycle 同样的装配：回合异常结束时经当前 agent 的 inbox.remove 撤回（status-flow §3.3）。
    withdraw: (id) => {
      const inbox = session.currentAgent()?.inbox
      return typeof inbox?.remove === 'function' ? inbox.remove(id) === true : false
    },
  // inspect() 在 Core 上声明为 unknown（非冻结接口）；按 machine.ts inspect() 的真实形状收窄（MachineInspectView）。
  }) as InspectableCore

  const session = createSessionController({
    ctx: hostCtx,
    config,
    output: machine,
    dirs,
    now: () => clock.now(),
  })
  await session.init()

  const interactions = createInteractions({
    ctx: hostCtx,
    machine,
    getMainAgent: () => session.currentAgent(),
    logger,
    pushEvent: pump.push,
  })
  // 假 discardStaged：只记录路径，不碰文件系统。
  const discarded: string[] = []
  const discardStaged = (...bubbles: readonly unknown[]): void => {
    for (const bubble of bubbles) {
      if (!Array.isArray(bubble)) continue
      for (const part of bubble) {
        const { type, path } = part as { type?: unknown; path?: unknown }
        if ((type === 'file' || type === 'image') && typeof path === 'string') discarded.push(path)
      }
    }
  }
  const input = createInputController({
    ctx: hostCtx,
    logger,
    session,
    output: machine,
    interactions,
    presentation: { formatCtx },
    discardStaged,
    // cua 行的挂载不属于本 harness；`/cua` 一律按不可用回复。
    cua: {
      status: () => ({ code: 'unavailable' }),
      set: async () => ({ code: 'unavailable' }),
    },
  })

  const unwireMachine = machine.wire(hostCtx)
  const unwireInteractions = interactions.wire()
  // M4：pump 绑定 interactions（Sent 事件的 fail-closed 消费）。
  pump.attach(machine, interactions)

  function findAgent(): FakeAgent | null {
    // controller 按 Agent 合同返回 active agent；fake 的 agents.create/resume 只产出 FakeAgent，这里收回 spy 面。
    return session.currentAgent() as FakeAgent | null
  }

  function setAgentStatus(agent: FakeAgent, next: string): void {
    if (agent.status === next) return
    agent.status = next
    ctx.dispatch('agent/status', { agent, status: next })
  }

  function emitAgent(agent: FakeAgent, event: FakeEvent | undefined): void {
    if (event === undefined) return
    // Session events are delivered through the agent session, not agent event bus.
    if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'step/start'
        || event.type === 'assistant/message' || event.type === 'tool/call'
        || event.type === 'tool/result' || event.type === 'user/message'
        || event.type.startsWith('compaction/')) {
      agent.session.append(event.type, event.data, { time: event.time })
      return
    }
    ctx.dispatch(event.type, event)
  }

  function claimNext(agent: FakeAgent, { turn = agent.turnSeq, count }: { turn?: number; count?: number } = {}): UserMessage[] {
    // 领取型 agent/inbox/spliced（real-host 形状：先清空 next-step、再取一条 next-turn；
    // 空队列不写事件——userCutAt 的锚定扫描按此合同工作）。
    const stepTaken = agent.inbox.nextStep.splice(0)
    if (stepTaken.length > 0) {
      agent.session.append('agent/inbox/spliced', {
        target: 'next-step', start: 0, removedCount: stepTaken.length, inserted: [],
      }, { time: clock.now() })
    }
    const turnTaken = agent.inbox.nextTurn.length > 0 ? agent.inbox.nextTurn.shift()! : undefined
    if (turnTaken !== undefined) {
      agent.session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [],
      }, { time: clock.now() })
    }
    const claimed = [...stepTaken, ...(turnTaken !== undefined ? [turnTaken] : [])]
    const take = count === undefined ? claimed : claimed.slice(0, count)
    for (const message of take) {
      ctx.dispatch('agent/inbox/claimed', { agent, message, turn })
    }
    return take
  }

  function showMessage(agent: FakeAgent, message: UserMessage | string): UserMessage {
    const actual = typeof message === 'string' ? agent.inbox.byId.get(message) : message
    if (actual === undefined) throw new Error(`unknown message: ${String(message)}`)
    agent.session.append('user/message', {
      id: actual.id,
      role: 'user',
      content: actual.content,
      source: actual.source ?? { kind: 'user' },
    }, { time: clock.now() })
    agent.inbox.byId.delete(actual.id)
    return actual
  }

  function finishTurn(agent: FakeAgent, reason = 'completed', { idle = true }: { idle?: boolean } = {}): void {
    const turn = agent.turnSeq
    if (agent.stepSeq > 0) {
      agent.session.append('step/end', { turn, step: agent.stepSeq }, { time: clock.now() })
      agent.stepSeq = 0
    }
    agent.session.append('turn/end', { turn, reason: { kind: reason } }, { time: clock.now() })
    if (idle) setAgentStatus(agent, 'idle')
  }

  function finishAbort(agent: FakeAgent): void {
    const turn = agent.turnSeq
    if (agent.stepSeq > 0) {
      agent.session.append('step/end', { turn, step: agent.stepSeq }, { time: clock.now() })
      agent.stepSeq = 0
    }
    // 与真实 DSH 同形：/esc 取消的 reason 带 user 原因。
    agent.session.append('turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } }, { time: clock.now() })
    setAgentStatus(agent, 'idle')
  }

  async function settle(): Promise<void> {
    await settleMicrotasks(24)
  }

  async function advance(ms: number): Promise<void> {
    clock.advance(ms)
    await settle()
    if (clock.errors.length > 0) throw clock.errors[0]
  }

  function makeRequestAgent(agent?: Agent): Agent | null {
    return agent ?? findAgent()
  }

  function approval({ toolName = 'bash', reason, displayReason, agent, signal }: ApprovalOptions = {}): { request: ApprovalRequestView; promise: Promise<unknown> } {
    const request: ApprovalRequestView = {
      agent: makeRequestAgent(agent),
      toolName,
      reason,
      ...(displayReason === undefined ? {} : { displayReason }),
    }
    if (signal !== undefined) request.signal = signal
    const promise = ctx.waterfall(
      'approval/request',
      request,
      () => Promise.resolve('unavailable'),
    )
    return { request, promise }
  }

  function question({ questions, agent, signal }: QuestionOptions = {}): { request: QuestionRequestView; promise: Promise<unknown> } {
    const request: QuestionRequestView = {
      agent: makeRequestAgent(agent),
      questions: questions ?? [],
    }
    if (signal !== undefined) request.signal = signal
    const promise = ctx.waterfall(
      'user-questions/request',
      request,
      () => Promise.reject(Object.assign(new Error('NO_PROVIDER'), { code: 'NO_PROVIDER' })),
    )
    return { request, promise }
  }

  const host: WindowHost = {
    clock,
    config,
    dirs,
    root,
    ctx,
    services,
    backend,
    session,
    machine,
    interactions,
    input,
    warnings,
    log,
    get agent() { return findAgent() },
    get texts() { return backend.texts() },
    discarded,
    get sendCalls() { return backend.calls },
    async inputText(text, quote) {
      await input.handleInput(textBubble(text), quote === undefined ? [] : textBubble(quote))
      await settle()
    },
    async settle() { await settle() },
    async advance(ms) { await advance(ms) },
    setAgentStatus,
    emitAgent,
    claimNext,
    showMessage,
    finishTurn,
    finishAbort,
    approval,
    question,
    assistant(agent, inputEvent) {
      // 缺省取当前 agent：无会话时为 null，append 的 TypeError 与旧行为一致。
      const actual = (agent ?? findAgent())!
      const event = inputEvent ?? assistantMessage({})
      actual.session.append(event.type, event.data, { time: event.time })
    },
    step(agent, { turn, step } = {}) {
      // 缺省取当前 agent：无会话时为 null，append 的 TypeError 与旧行为一致。
      const actual = (agent ?? findAgent())!
      const t = turn ?? actual.turnSeq
      const s = step ?? 1
      // real-host 形状：开新步前闭合上一步（多步轮的插话语义依赖 step/end 在位）。
      if (actual.stepSeq > 0 && actual.stepSeq !== s) {
        actual.session.append('step/end', { turn: t, step: actual.stepSeq }, { time: clock.now() })
        actual.stepSeq = 0
      }
      actual.stepSeq = s
      actual.session.append('step/start', { turn: t, step: s }, { time: clock.now() })
    },
    stepEnd(agent, { turn, step } = {}) {
      // 缺省取当前 agent：无会话时为 null，append 的 TypeError 与旧行为一致。
      const actual = (agent ?? findAgent())!
      const t = turn ?? actual.turnSeq
      const s = step ?? actual.stepSeq
      if (actual.stepSeq <= 0) return
      actual.session.append('step/end', { turn: t, step: s }, { time: clock.now() })
      actual.stepSeq = 0
    },
    turnStart(agent) {
      // 缺省取当前 agent：无会话时为 null，属性访问的 TypeError 与旧行为一致。
      const actual = (agent ?? findAgent())!
      actual.turnSeq += 1
      actual.stepSeq = 0
      actual.session.append('turn/start', { turn: actual.turnSeq }, { time: clock.now() })
    },
    async close() {
      let firstError: unknown
      const attempt = async (fn: () => void | Promise<void>, label: string) => {
        try { await fn() } catch (error) { firstError ??= error; logger.warn(`close ${label}: ${error}`) }
      }
      await attempt(() => { input.close() }, 'input.close')
      await attempt(() => { machine.closeOutput() }, 'machine.closeOutput')
      await attempt(() => { interactions.reset() }, 'interactions.reset')
      await attempt(() => { unwireMachine() }, 'unwireMachine')
      await attempt(() => { unwireInteractions() }, 'unwireInteractions')
      await attempt(() => session.release(), 'session.release')
      if (options.dirs?.root === undefined) {
        await rm(root, { recursive: true, force: true })
      }
      if (firstError) throw firstError
    },
  }

  // Services need the live host for agent creation helpers.
  services.attach(host)
  return host
}

/** 持久化快照行（ctx.sessionPersistence.list 的条目形状；无会话实体的行只有它）。 */
export interface HostSnapshot {
  id: string
  header: SessionSnapshot['header']
}

/** ctx.commands.execute 的调用记录。 */
export interface ExecuteCall {
  agent: FakeAgent
  line: string
  attachments: string[]
  signal: AbortSignal | undefined
}

/** fake services 的可变状态（测试直接改写 goalResult/compactMode/… 来模拟宿主分支）。 */
export interface HostServicesState {
  host: WindowHost | null
  agents: Map<string, FakeAgent>
  sessions: Map<string, FakeSession>
  snapshots: HostSnapshot[]
  disposable: unknown[]
  executeCalls: ExecuteCall[]
  openCalls: string[]
  disposeCalls: string[]
  setupCalls: string[]
  goalResult: { kind: string; text: string } | undefined
  goalError: Error | null
  compactMode: 'auto' | 'hang' | 'no-end'
  compactText: string
  skills: SkillEntry[]
  skillListError: Error | null
  modelInfoError: Error | null
  callConfigError: Error | null
  permissionValues: Map<string, string>
  currentPreset: string
  createError: Error | null
  createFromDataError: Error | null
  resumeError: Error | null
  openError: Error | null
  listError: Error | null
}

/** fake ctx.sessionData：只实现 open('read')（family 成员一次打开，含 fork 源）。 */
export interface FakeSessionDataService {
  open(id: string, options: { mode: string }): Promise<unknown>
}

/** ctx.agents.createFromData 的参数（session controller 的使用面）。 */
export interface CreateFromDataArgs {
  mode?: string
  agentOptions?: CreateAgentArgs['agentOptions']
  setup?: CreateAgentArgs['setup']
}

/** ctx.agents.create 的参数（session controller 的使用面）。 */
export interface CreateAgentArgs {
  sessionId?: string
  meta?: { cwd?: string; parentSession?: string; agentPreset?: string; isSeeded?: boolean }
  agentOptions?: ModelSelection
  /** seed 复制为初始事件（自带 seq）。 */
  seed?: FakeSessionEvent[]
  inheritedEventCount?: number
  setup?: (agentCtx: unknown, agent: FakeAgent) => void | Promise<void>
}

/** ctx.agents.resume 的参数。 */
export interface ResumeAgentArgs {
  resumeSessionId: string
  agentOptions?: ModelSelection
  setup?: (agentCtx: unknown, agent: FakeAgent) => void | Promise<void>
}

/** fake ctx.agents：HostContext 合同的 create/resume/turnBoundaryOf + fake 的 get(id) 查询面。 */
export interface FakeAgentsService {
  create(args: CreateAgentArgs): Promise<AgentHandle>
  /** 宿主分叉接口上层（pre-fork 宿主构造后删除）。 */
  createFromData?(data: unknown, args: CreateFromDataArgs): Promise<AgentHandle>
  resume(args: ResumeAgentArgs): Promise<AgentHandle>
  get(id: string): FakeAgent | null
  // 与真实 DSH 投影同形：turn/start 置 openTurnStartSeq = seq、turn/end 置 null；
  // lastTurn = 最近 turn/start 的 turn。presets/index.ts 的 sessionStarted 与 /pending 门禁都读它。
  turnBoundaryOf(session: FakeSession): TurnBoundary
}

/** fake ctx.commands：execute 直接操作 fake agent 的 session（追加 compaction 事件）。 */
export interface FakeCommandsService {
  execute(agent: FakeAgent, line: string, attachments: string[], signal?: AbortSignal): Promise<unknown>
}

/** fake ctx.sessionPersistence：open 按会话有无日志回只读句柄或仅 { close }。 */
export interface FakePersistenceService {
  list(): Promise<SessionSnapshot[]>
  stat(id: string): Promise<SessionSnapshot | undefined>
  open(id: string, access?: 'read' | 'write'): Promise<SessionReadHandle | { close(): Promise<void> }>
}

/** fake ctx.permissionPresets：按 session.header.id 记值。 */
export interface FakePermissionPresetsService {
  readonly names?: string[]
  readonly defaultPreset?: string
  resolve(name: string): unknown
  current(session: FakeSession): string | undefined
  set(session: FakeSession, name: string): void
}

/** fake ctx.llm：services 提供 resolve 面，createWindowHost 再叠上 listProviders/listModels。 */
export type FakeLlmService = Pick<LlmService, 'resolveCallConfig' | 'resolveModelInfo'>
  & Partial<Pick<LlmService, 'listProviders' | 'listModels'>>

/** createHostServices 产出的宿主服务面（Object.assign 到 fake ctx 上）。 */
export interface FakeHostServices {
  commands: FakeCommandsService
  /** 媒体入库的假服务：图片回显引用、文件消费流；imageHostPath 回固定路径。 */
  attachments: AttachmentService
  skills: { list(): Promise<SkillEntry[]> }
  agents: FakeAgentsService
  sessionPersistence: FakePersistenceService
  /** fake ctx.sessionData（open('read') 从同源存储构造只读数据视图）。 */
  sessionData: FakeSessionDataService
  /** ctx.get('sessionData')：宿主分叉接口的可选服务（pre-fork 宿主不提供）。 */
  get?(name: string): unknown
  permissionPresets: FakePermissionPresetsService
  workingDirectory: WorkingDirectoryService
  llm: FakeLlmService
  agentDefaultModel: AgentDefaultModelService
  sessionProjections: SessionProjectionsService
  tokenMeter: TokenMeterService
}

export interface HostServices {
  ctx: FakeHostServices
  state: HostServicesState
  attach(host: WindowHost): void
  addSession(options: AddSessionOptions): FakeSession
  createAgent(options: CreateAgentOptions): FakeAgent
  snapshots: HostSnapshot[]
  readonly executeCalls: ExecuteCall[]
  readonly disposeCalls: string[]
  readonly setupCalls: string[]
}

export interface AddSessionOptions {
  id: string
  cwd?: string
  origin?: string
  createdAt?: number
}

export interface CreateAgentOptions {
  id: string
  cwd: string
  agentOptions?: ModelSelection
  origin?: string
  meta?: { parentSession?: string; agentPreset?: string }
  seed?: FakeSessionEvent[]
  inheritedEventCount?: number
  preFork?: boolean
}

interface HostServicesDeps {
  clock: FakeClock
  config: WindowCoreConfig
  dirs: WindowDirs
  skills?: SkillEntry[]
  projection?: PressureView
  tokenMeter?: PressureView
  preFork: boolean
}

function createHostServices({ clock, config, dirs, skills, projection, tokenMeter, preFork }: HostServicesDeps): HostServices {
  const state: HostServicesState = {
    host: null,
    agents: new Map(),
    sessions: new Map(),
    snapshots: [],
    disposable: [],
    executeCalls: [],
    openCalls: [],
    disposeCalls: [],
    setupCalls: [],
    goalResult: { kind: 'success', text: 'Goal set.' },
    goalError: null,
    compactMode: 'auto',
    compactText: 'Compacted 1 history item.',
    skills: skills ?? [],
    skillListError: null,
    modelInfoError: null,
    callConfigError: null,
    permissionValues: new Map(),
    currentPreset: config.permissionPreset ?? 'workspace-write',
    createError: null,
    createFromDataError: null,
    resumeError: null,
    openError: null,
    listError: null,
  }

  function attach(host: WindowHost): void { state.host = host }

  function addSession({ id, cwd = dirs.startCwd, origin = 'main', createdAt = clock.now() }: AddSessionOptions): FakeSession {
    const session = createFakeSession({ id, cwd, origin, clock, header: { createdAt }, preFork })
    state.sessions.set(id, session)
    state.snapshots.push({ id, header: session.header })
    return session
  }

  function createAgent({ id, cwd, agentOptions = {}, origin = 'main', meta = {}, seed, inheritedEventCount }: CreateAgentOptions): FakeAgent {
    // services.attach(host) 在 createWindowHost 末尾执行，agents.create/resume 只会晚于它被调用。
    const host = state.host!
    // seed/meta 与宿主合同同形：复制 seed 为初始事件、记 inheritedEventCount、
    // header 带 parentSession/agentPreset（家族树可见）。
    const session = createFakeSession({
      id,
      cwd,
      origin,
      clock,
      events: Array.isArray(seed) ? seed.map(event => ({ ...event })) : undefined,
      header: {
        ...(meta.parentSession !== undefined ? { parentSession: meta.parentSession } : {}),
        ...(meta.agentPreset !== undefined ? { agentPreset: meta.agentPreset } : {}),
      },
      inheritedEventCount: inheritedEventCount ?? 0,
    })
    session.onEvent = (current, event) => host.ctx.dispatch('session/event', current, event)
    const selection: ModelSelection = {
      provider: agentOptions.provider ?? config.provider,
      model: agentOptions.model ?? config.model,
      reasoningEffort: agentOptions.reasoningEffort ?? config.reasoningEffort,
    }
    const agent = makeAgent({ session, host, selection })
    state.sessions.set(id, session)
    state.agents.set(id, agent)
    if (!state.snapshots.some(snapshot => snapshot.id === id)) {
      state.snapshots.push({ id, header: { ...session.header } })
    }
    return agent
  }

  const ctx: FakeHostServices = {
    attachments: {
      async saveImage(input) {
        return { attachmentId: 'sha256:echo', mediaType: input.mediaType, bytes: input.data.byteLength, width: 1, height: 1 }
      },
      async saveFileStream(input) {
        let bytes = 0
        for await (const chunk of input.data) bytes += chunk.byteLength
        return { attachmentId: 'sha256:file', name: input.name ?? 'file', bytes }
      },
      imageHostPath: () => '/host/echo.png',
    },
    commands: {
      async execute(agent, line, attachments, signal) {
        state.executeCalls.push({ agent, line, attachments, signal })
        if (line.startsWith('/goal')) {
          if (state.goalError !== null) throw state.goalError
          if (state.goalResult === undefined) return undefined
          return { commandId: 'cmd-goal', result: state.goalResult }
        }
        if (line === '/compact') {
          const mode = state.compactMode
          agent.session.append('compaction/start', { compactionId: 'comp-1', turn: null }, { time: clock.now() })
          if (mode === 'hang') {
            return new Promise(resolve => {
              const onAbort = () => {
                signal?.removeEventListener('abort', onAbort)
                agent.session.append('compaction/end', {
                  compactionId: 'comp-1', turn: null, error: 'cancelled',
                }, { time: clock.now() })
                resolve({ commandId: 'cmd-compact', result: { kind: 'error', text: 'Compaction cancelled.' } })
              }
              signal?.addEventListener('abort', onAbort, { once: true })
            })
          }
          if (mode === 'no-end') {
            return { commandId: 'cmd-compact', result: { kind: 'success', text: '' } }
          }
          agent.session.append('compaction/summary', {
            compactionId: 'comp-1',
            summary: [{ type: 'text', text: 'summary' }],
            shadowedRange: { start: 0, end: 0 },
          }, { time: clock.now() })
          agent.session.append('compaction/end', { compactionId: 'comp-1', turn: null }, { time: clock.now() })
          return { commandId: 'cmd-compact', result: { kind: 'success', text: state.compactText } }
        }
        return undefined
      },
    },
    skills: {
      async list() {
        if (state.skillListError !== null) throw state.skillListError
        return state.skills.map(skill => ({ ...skill }))
      },
    },
    agents: {
      async create(args) {
        if (state.createError !== null) throw state.createError
        const id = args.sessionId ?? `session-${state.agents.size + 1}`
        const cwd = args.meta?.cwd ?? dirs.startCwd
        const agent = createAgent({
          id,
          cwd,
          agentOptions: args.agentOptions,
          meta: args.meta ?? {},
          seed: args.seed,
          inheritedEventCount: args.inheritedEventCount,
        })
        if (typeof args.setup === 'function') {
          state.setupCalls.push(id)
          await args.setup({}, agent)
        }
        let disposed = false
        return {
          agent,
          async dispose() {
            if (disposed) return
            disposed = true
            state.disposeCalls.push(id)
            state.agents.delete(id)
          },
        }
      },
      async createFromData(data: unknown, args: {
        mode?: string
        agentOptions?: CreateAgentArgs['agentOptions']
        setup?: CreateAgentArgs['setup']
      }) {
        if (state.createFromDataError !== null) throw state.createFromDataError
        // data = 宿主 fork 返回的子数据视图（fakeFork 形状）：readEvents 取完整子日志。
        const view = data as {
          header?: { id?: string; cwd?: string; parentSession?: string; agentPreset?: string }
          inheritedEventCount?: number
          readEvents?(): Promise<FakeSessionEvent[]>
        }
        const events = typeof view.readEvents === 'function' ? await view.readEvents() : []
        const id = view.header?.id ?? `session-${state.agents.size + 1}`
        const agent = createAgent({
          id,
          cwd: view.header?.cwd ?? dirs.startCwd,
          agentOptions: args.agentOptions ?? {},
          meta: {
            ...(view.header?.parentSession !== undefined ? { parentSession: view.header.parentSession } : {}),
            ...(view.header?.agentPreset !== undefined ? { agentPreset: view.header.agentPreset } : {}),
          },
          seed: events.map(event => ({ ...event })),
          inheritedEventCount: view.inheritedEventCount ?? 0,
        })
        if (typeof args.setup === 'function') {
          state.setupCalls.push(id)
          await args.setup({}, agent)
        }
        let disposed = false
        return {
          agent,
          async dispose() {
            if (disposed) return
            disposed = true
            state.disposeCalls.push(id)
            state.agents.delete(id)
          },
        }
      },
      async resume(args) {
        if (state.resumeError !== null) throw state.resumeError
        const id = args.resumeSessionId
        const snapshot = state.snapshots.find(item => item.id === id)
        const cwd = snapshot?.header?.cwd ?? dirs.startCwd
        const agent = createAgent({ id, cwd, agentOptions: args.agentOptions })
        let disposed = false
        return {
          agent,
          async dispose() {
            if (disposed) return
            disposed = true
            state.disposeCalls.push(id)
            state.agents.delete(id)
          },
        }
      },
      get(id) { return state.agents.get(id) ?? null },
      turnBoundaryOf(session) {
        let openTurnStartSeq: number | null = null
        let lastTurn = 0
        for (const event of session?.events ?? []) {
          if (event.type === 'turn/start') {
            openTurnStartSeq = event.seq
            // turn/start 载荷视图（与 machine.ts 的 TurnStartData 同形）。
            lastTurn = (event.data as { turn?: number } | undefined)?.turn ?? lastTurn
          } else if (event.type === 'turn/end') {
            openTurnStartSeq = null
          }
        }
        return { openTurnStartSeq, lastTurn }
      },
    },
    sessionData: {
      async open(id: string, { mode }: { mode: string }) {
        // 与 ctx.sessionPersistence 同源的 fake 存储；只实现 read（family 成员一次打开）。
        if (mode !== 'read') throw new Error(`fake sessionData.open only supports read, got ${mode}`)
        if (state.openError !== null) throw state.openError
        const session = state.sessions.get(id)
        if (session === undefined) {
          const error = new Error(`session not found: ${id}`)
          error.name = 'SessionPersistenceNotFoundError'
          throw error
        }
        const events = session.events.map(event => ({ ...event }))
        return {
          header: {
            id,
            cwd: session.header.cwd,
            createdAt: session.header.createdAt,
            parentSession: session.header.parentSession,
            agentPreset: session.header.agentPreset,
            origin: session.header.origin,
            delegationDepth: session.header.delegationDepth,
          },
          inheritedEventCount: session.inheritedEventCount,
          readEvents: async () => events.map(event => ({ ...event })),
          fork: (childId: string, options: { at: number; meta?: Record<string, unknown> }) =>
            fakeFork({ id, events, header: session.header }, childId, options),
        }
      },
    },
    ...(preFork ? {} : { get: (name: string): unknown => (name === 'sessionData' ? (ctx as unknown as { sessionData: unknown }).sessionData : undefined) }),
    sessionPersistence: {
      async list() {
        if (state.listError !== null) throw state.listError
        return state.snapshots.map(snapshot => ({
          id: snapshot.id,
          header: { ...snapshot.header },
        }))
      },
      async stat(id) {
        const snapshot = state.snapshots.find(item => item.id === id)
        return snapshot === undefined ? undefined : { id, header: { ...snapshot.header } }
      },
      async open(id, access = 'read') {
        state.openCalls.push(id)
        if (state.openError !== null) throw state.openError
        if (!state.snapshots.some(item => item.id === id) && !state.sessions.has(id)) {
          const error = new Error(`session not found: ${id}`)
          error.name = 'SessionPersistenceNotFoundError'
          throw error
        }
        const session = state.sessions.get(id)
        if (session !== undefined && access === 'read') {
          return {
            header: { ...session.header },
            inheritedEventCount: session.inheritedEventCount ?? 0,
            async read() { return { events: session.events.map(event => ({ ...event })) } },
            close: async () => {},
          }
        }
        return { close: async () => {} }
      },
    },
    permissionPresets: {
      names: ['read-only', 'workspace-write', 'danger-full-access'],
      defaultPreset: 'workspace-write',
      current(session) {
        return state.permissionValues.get(session?.header?.id) ?? state.currentPreset
      },
      set(session, name) {
        state.permissionValues.set(session?.header?.id, name)
        state.currentPreset = name
      },
      resolve(name) {
        if (!['read-only', 'workspace-write', 'danger-full-access'].includes(name)) {
          throw new Error(`unknown permission: ${name}`)
        }
        return name
      },
    },
    workingDirectory: {
      get(session) { return session?.header?.cwd ?? dirs.startCwd },
    },
    llm: {
      async resolveModelInfo(provider, model) {
        if (state.modelInfoError !== null) throw state.modelInfoError
        if (!provider || !model) throw new Error('invalid route')
        return { provider, model }
      },
      async resolveCallConfig(options) {
        if (state.callConfigError !== null) throw state.callConfigError
        return options
      },
    },
    agentDefaultModel: {
      currentSelection() {
        return { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort }
      },
    },
    sessionProjections: projection === undefined ? ctxProjectionStub() : {
      getProjections: () => projection,
    },
    tokenMeter: tokenMeter === undefined ? ctxTokenMeterStub() : {
      contextPressure: () => tokenMeter,
    },
  }

  // pre-fork（DSH < 0.2.3-alpha.4）：剔除宿主分叉接口上层——forkHostCapable 探测不到 → 升级提示。
  if (preFork) {
    delete (ctx.agents as unknown as Record<string, unknown>).createFromData
  }

  function ctxProjectionStub() {
    return { getProjections: () => ({ values: {} }) }
  }
  function ctxTokenMeterStub() {
    return { contextPressure: () => undefined }
  }

  return {
    ctx,
    state,
    attach,
    addSession,
    createAgent,
    get snapshots() { return state.snapshots },
    set snapshots(value) { state.snapshots = value },
    get executeCalls() { return state.executeCalls },
    get disposeCalls() { return state.disposeCalls },
    get setupCalls() { return state.setupCalls },
  }
}
