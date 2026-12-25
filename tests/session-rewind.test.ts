// session controller 的 rewind/fork/trees/tree 方法单测（fake ctx，仿
// session-controller.test.mjs 的 makeEnv 模式）：宿主分叉接口合同（data.fork +
// createFromData 的调用形状）、能力探测与旧宿主回退、create-first 切换序、
// 失败路径（含孤儿子会话）、家族树构建与跨分支行寻址。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

import { createSessionController } from '../dist/src/session/index.js'
import { MruStore } from '../dist/src/window/mru.js'
import { renderTreeText, resolveTreeWindow } from '../dist/src/session/family.js'
import { fakeFork } from './helpers/acceptance-context.js'
import type { ForkEventLike } from './helpers/acceptance-context.js'
import { makeCtx, makeOutput, tempDir } from './session-helpers.js'
import type { ControllerDeps, CtxOverrides, FakeCtx, FakeOutput, ResultView } from './session-helpers.js'
import type { HostContext, ModelSelection, SessionEvent, SessionRef } from '../src/host.js'
import type { FamilyEvent, TreeModel } from '../src/session/family.js'
import type { PresetControllerLike, SessionController } from '../src/session/controller.js'

// ---------------------------------------------------------------- 事件与家族构造

/** builder 产出的测试事件（seq = 下标；data 是构造时的 Record）。 */
interface BuilderEvent extends FamilyEvent {
  readonly data: Record<string, unknown>
}

/** turn/step 定位选项（user/assistant/tool 行共用）。 */
interface StepOptions {
  turn?: number
  step?: number
}

/** user/message 行的 content 视图（断言用：首段文本）。 */
type UserContentView = Array<{ text: string }>

const firstText = (event: BuilderEvent): string => (event.data.content as UserContentView)[0].text

/** 顺序追加事件（seq = 当前长度）；claim = 领取型 agent/inbox/spliced（research §3）。 */
function builder() {
  const events: BuilderEvent[] = []
  const add = (type: string, data: Record<string, unknown> = {}): BuilderEvent => {
    const event: BuilderEvent = { type, seq: events.length, time: 1000 + events.length, data }
    events.push(event)
    return event
  }
  return {
    events,
    add,
    turnStart: (turn = 1) => add('turn/start', { turn }),
    turnEnd: (turn = 1, reason: Record<string, unknown> = { kind: 'completed' }) => add('turn/end', { turn, reason }),
    stepStart: (turn = 1, step = 1) => add('step/start', { turn, step }),
    stepEnd: (turn = 1, step = 1) => add('step/end', { turn, step }),
    claim: (target: 'next-turn' | 'next-step' = 'next-turn', removedCount = 1) =>
      add('agent/inbox/spliced', { target, start: 0, removedCount, inserted: [] }),
    user: (text: string, { turn = 1, step = 1, source = 'user' }: StepOptions & { source?: string } = {}) =>
      add('user/message', { id: `m${events.length}`, turn, step, role: 'user', content: [{ type: 'text', text }], source: { kind: source } }),
    assistant: (text: string, { turn = 1, step = 1 }: StepOptions = {}) =>
      add('assistant/message', { turn, step, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
    preset: (id: string) => add('agent-preset/selected', { agentPreset: id }),
  }
}

/** 复制父前缀 + 标记 + 自有事件（宿主 fork 子日志形状；seq 重排为下标）。 */
function seedChild(parentEvents: BuilderEvent[], ownEvents: BuilderEvent[]): { events: BuilderEvent[]; cut: number } {
  const events: BuilderEvent[] = [
    ...parentEvents.map(event => ({ ...event })),
    { type: 'session/end-seed', seq: -1, time: parentEvents.at(-1)?.time ?? 1000, data: { inherited: true } },
    ...ownEvents.map(event => ({ ...event })),
  ]
  return { events: events.map((event, index) => ({ ...event, seq: index })), cut: parentEvents.length }
}

/** 需求 §3 的树示例家族：root + b7e4f21c + c9f2a05e（当前）。 */
const EXAMPLE_IDS = {
  root: 'a3f8c2d1-1111-1111-1111-111111111111',
  b1: 'b7e4f21c-2222-2222-2222-222222222222',
  c9: 'c9f2a05e-3333-3333-3333-333333333333',
}

function exampleLogs() {
  const root = builder()
  root.turnStart(1)
  root.claim()
  root.stepStart(1, 1)
  root.user('帮我看看 README 里的命令有没有过时')
  root.assistant('我先对照命令目录检查了一遍，/whoami 和 /stop 已删除但 README 还提到')
  root.stepEnd(1, 1)
  root.turnEnd(1)

  const b1 = builder()
  b1.turnStart(1)
  b1.claim()
  b1.stepStart(1, 1)
  b1.user('只改 README，别动 CHANGELOG')
  b1.assistant('已删除 README 中 /whoami 和 /stop 的引用')
  b1.stepEnd(1, 1)
  b1.turnEnd(1)

  const c9 = builder()
  c9.turnStart(1)
  c9.claim()
  c9.stepStart(1, 1)
  c9.user('把过时的命令从文档里全删掉')
  c9.assistant('已删除 /whoami、/stop、/cancel 的所有残留引用，共 3 处')
  c9.stepEnd(1, 1)
  c9.turnEnd(1)
  c9.turnStart(2)
  c9.claim()
  c9.stepStart(2, 1)
  c9.user('再提交一下')

  return { root, b1, c9, branchB1: seedChild(root.events, b1.events), branchC9: seedChild(root.events, c9.events) }
}

// ---------------------------------------------------------------- fake 环境

/** fake agent 的 session：SessionRef + events 数组（fake 存储）+ header.id。 */
type RewindSession = SessionRef & { events: SessionEvent[]; header: { id: string } }

/** rewind 用 fake agent：controller 经 currentAgent 消费的 Agent 成员 + ops 侦察记录；
 *  inbox 只实现 clear（Agent.inbox 还声明了 remove），所以不 extends Agent，取回时按视图收窄。 */
interface RewindAgent {
  id: string
  ops: { selects: ModelSelection[]; cancels: unknown[]; clears: boolean[]; status: string }
  session: RewindSession
  status: string
  model: {
    current(): ModelSelection | undefined
    select(selection: { provider: string; model: string; reasoningEffort?: string }): void
  }
  cancel(options: { kind: string }): void
  steer(message: unknown): void
  followup(message: unknown): void
  inbox: { clear(): void }
}

/** makeAgent 产物：agent、其 session、侦察记录。 */
interface RewindFixture {
  agent: RewindAgent
  session: RewindSession
  ops: RewindAgent['ops']
}

interface RewindAgentOptions {
  id: string
  cwd?: string
  events?: ForkEventLike[]
  inheritedEventCount?: number
  header?: SessionRef['header']
  selection?: ModelSelection
  /** 旧宿主形态：只有 snapshotEvents（gated 回退路径），无 readEvents/readonlyView。 */
  preFork?: boolean
  /** fork 全权钩子（记录 + 「resolve 即写存储」+ fakeFork 种子）；缺省直接 fakeFork。 */
  forkHook?: (
    source: { id: string; events: readonly ForkEventLike[]; header: { cwd?: string } },
    childId: string,
    options: { at: number; meta?: Record<string, unknown> },
  ) => Promise<unknown>
}

function makeAgent({
  id,
  cwd,
  events = [],
  inheritedEventCount = 0,
  header = {},
  selection = { provider: 'p', model: 'm', reasoningEffort: 'high' },
  preFork = false,
  forkHook,
}: RewindAgentOptions): RewindFixture {
  const ops: RewindAgent['ops'] = { selects: [], cancels: [], clears: [], status: 'idle' }
  const session: RewindSession = {
    id,
    header: { id, cwd, ...header },
    events,
    inheritedEventCount,
    snapshotEvents: () => events.map(event => ({ ...event })),
    ...(preFork ? {} : {
      readEvents: async () => events.map(event => ({ ...event })),
      readonlyView: () => ({
        header: { ...session.header },
        inheritedEventCount,
        readEvents: async () => events.map(event => ({ ...event })),
        fork: (childId: string, options: { at: number; meta?: Record<string, unknown> }) =>
          (forkHook !== undefined
            ? forkHook({ id, events, header: session.header }, childId, options)
            : fakeFork({ id, events, header: session.header }, childId, options)),
      }),
    }),
  }
  const agent: RewindAgent = {
    id,
    ops,
    session,
    get status() { return ops.status },
    set status(value) { ops.status = value },
    model: {
      current() { return { ...selection } },
      select(next) { ops.selects.push({ ...next }); selection = { ...selection, ...next } },
    },
    cancel(cause) { ops.cancels.push(cause) },
    steer() {},
    followup() {},
    inbox: { clear() { ops.clears.push(true) } },
  }
  return { agent, session, ops }
}

/** createFromData 收到的选项视图。 */
interface CreateFromDataOptionsView {
  mode: string
  agentOptions?: { provider?: string; model?: string; reasoningEffort?: string }
  setup?: (agentCtx: unknown, agent?: unknown) => unknown
  [key: string]: unknown
}

/** persisted 会话条目：驱动 list/open。 */
interface PersistedEntry {
  events: FamilyEvent[]
  cut: number
  header?: {
    cwd?: string
    createdAt?: number
    parentSession?: string
    agentPreset?: string
    origin?: string
    delegationDepth?: number
  }
}

interface RewindEnvState {
  /** 宿主 fork 调用（live readonlyView 与 sessionData open 的 fork 都记录于此）。 */
  forkCalls: Array<{ childId: string; at: number; meta: Record<string, unknown> }>
  createFromDataCalls: CreateFromDataOptionsView[]
  /** fake 存储里的子会话（fork resolve 即写入，模拟宿主「两步失败窗口」的孤儿留存）。 */
  storedSessions: Map<string, { events: FamilyEvent[]; cut: number; header: Record<string, unknown> }>
  disposed: string[]
  setupCalls: string[]
  initialId: string | null
}

/**
 * - options.persisted: Map<id, {events, cut, header}>（持久化会话；驱动 list/sessionData.open）
 * - options.initial: 传给首个 agents.create 的注入（id/events/cut/header/selection）
 * - options.createError: createFromData 抛错（fork 已 resolve → 孤儿子会话留存）
 * - options.forkError: 宿主 fork 抛错
 * - options.attachFails: attachMainAgent 抛错
 * - options.presets: preset controller stub
 * - options.listError: list() 抛错
 * - options.openError: open() 抛错
 * - options.preFork: 旧宿主形态（无 sessionData/createFromData/readonlyView/readEvents）
 */
interface RewindEnvOptions {
  persisted?: Map<string, PersistedEntry>
  initial?: RewindAgentOptions
  createError?: Error
  forkError?: Error
  attachFails?: boolean
  presets?: Partial<PresetControllerLike>
  listError?: Error
  openError?: Error
  preFork?: boolean
  ctx?: CtxOverrides
  config?: ControllerDeps['config']
  ensure?: boolean
}

interface RewindEnv {
  controller: SessionController
  ctx: FakeCtx
  output: FakeOutput
  state: RewindEnvState
  warnings: string[]
  prefsDir: string
  startCwd: string
  persisted: Map<string, PersistedEntry>
}

async function makeEnv(t: TestContext, options: RewindEnvOptions = {}): Promise<RewindEnv> {
  const dir = tempDir(t)
  const startCwd = join(dir, 'work')
  mkdirSync(startCwd, { recursive: true })
  const warnings: string[] = []
  const output = makeOutput()
  if (options.attachFails === true) {
    let attaches = 0
    const attach = output.attachMainAgent
    output.attachMainAgent = agent => {
      attaches += 1
      if (attaches > 1) throw new Error('attach failed')
      attach(agent)
    }
  }
  let clockNow = 5000
  const nextTime = () => { clockNow += 1; return clockNow }

  const persisted = options.persisted ?? new Map<string, PersistedEntry>()
  let createdFirst = false
  const state: RewindEnvState = {
    forkCalls: [],
    createFromDataCalls: [],
    storedSessions: new Map(),
    disposed: [],
    setupCalls: [],
    initialId: null,
  }

  /** fork 的 fake 实现：记录调用 + fakeFork 种子 + 「resolve 即写存储」。 */
  const forkWith = (
    source: { id: string; events: readonly FamilyEvent[]; header: { cwd?: string } },
    childId: string,
    forkOptions: { at: number; meta?: Record<string, unknown> },
  ): Promise<unknown> => {
    if (options.forkError !== undefined) return Promise.reject(options.forkError)
    state.forkCalls.push({ childId, at: forkOptions.at, meta: forkOptions.meta ?? {} })
    return fakeFork(source, childId, forkOptions).then(child => {
      const view = child as unknown as { header: Record<string, unknown>; inheritedEventCount: number; readEvents(): Promise<FamilyEvent[]> }
      return view.readEvents().then(events => {
        state.storedSessions.set(childId, { events, cut: view.inheritedEventCount, header: view.header })
        return child
      })
    })
  }

  /** 所有 fake fork 的统一入口：forkWith（记录 + 存储 + fakeFork）。 */
  const forkHook: NonNullable<RewindAgentOptions['forkHook']> = (source, childId, forkOptions) =>
    forkWith(source, childId, forkOptions)

  /** createFromData：按 data 视图（events 快照、inheritedEventCount、header meta）构造 FakeAgent。 */
  async function childFromData(
    data: { header?: Record<string, unknown>; inheritedEventCount?: number; readEvents?(): Promise<readonly unknown[]> },
    createOptions: CreateFromDataOptionsView,
  ): Promise<RewindFixture> {
    const raw = typeof data.readEvents === 'function' ? await data.readEvents() : []
    const events = (Array.isArray(raw) ? raw : []).map(event => ({ ...event })) as ForkEventLike[]
    const header = data.header ?? {}
    const fixture = makeAgent({
      id: String(header.id ?? `child-${state.createFromDataCalls.length + 1}`),
      cwd: typeof header.cwd === 'string' ? header.cwd : undefined,
      events,
      inheritedEventCount: typeof data.inheritedEventCount === 'number' ? data.inheritedEventCount : 0,
      header: {
        parentSession: typeof header.parentSession === 'string' ? header.parentSession : undefined,
        agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : undefined,
        createdAt: typeof header.createdAt === 'number' ? header.createdAt : nextTime(),
      },
      selection: {
        provider: createOptions.agentOptions?.provider,
        model: createOptions.agentOptions?.model,
        reasoningEffort: createOptions.agentOptions?.reasoningEffort,
      },
      forkHook,
    })
    return fixture
  }

  const sessionData = {
    async open(id: string, { mode }: { mode: string }) {
      assert.equal(mode, 'read')
      if (options.openError !== undefined) throw options.openError
      const entry = persisted.get(id)
      if (entry === undefined) {
        throw Object.assign(new Error(`session not found: ${id}`), { name: 'SessionPersistenceNotFoundError' })
      }
      const events = entry.events.map(event => ({ ...event }))
      const header = entry.header ?? {}
      return {
        header: {
          id,
          cwd: header.cwd,
          createdAt: header.createdAt ?? 100,
          parentSession: header.parentSession,
          agentPreset: header.agentPreset,
          origin: header.origin,
          delegationDepth: header.delegationDepth,
        },
        inheritedEventCount: entry.cut,
        readEvents: async () => events.map(event => ({ ...event })),
        fork: (childId: string, forkOptions: { at: number; meta?: Record<string, unknown> }) =>
          forkWith({ id, events, header: { cwd: header.cwd } }, childId, forkOptions),
      }
    },
  }

  const ctx = makeCtx({
    agents: {
      async create(createOptions: Record<string, unknown>) {
        // 仅首个会话（ensureSession）走 create；分支一律 createFromData。
        const isFirst = !createdFirst
        createdFirst = true
        if (!isFirst) throw new Error('agents.create called for a branch (expected createFromData)')
        const fixture = options.initial !== undefined
          ? makeAgent({ cwd: startCwd, ...options.initial, preFork: options.preFork === true, forkHook })
          : makeAgent({
            id: String(createOptions.sessionId ?? 'initial'),
            preFork: options.preFork === true,
            cwd: typeof (createOptions.meta as { cwd?: string } | undefined)?.cwd === 'string'
              ? (createOptions.meta as { cwd?: string }).cwd : startCwd,
            selection: {
              provider: (createOptions.agentOptions as { provider?: string } | undefined)?.provider,
              model: (createOptions.agentOptions as { model?: string } | undefined)?.model,
              reasoningEffort: (createOptions.agentOptions as { reasoningEffort?: string } | undefined)?.reasoningEffort,
            },
            forkHook,
          })
        state.initialId = fixture.agent.id
        return {
          agent: fixture.agent,
          async dispose() { state.disposed.push(fixture.agent.id) },
        }
      },
      async createFromData(data: unknown, createOptions: CreateFromDataOptionsView) {
        state.createFromDataCalls.push({ ...createOptions })
        if (options.createError !== undefined) throw options.createError
        const view = data as { header?: Record<string, unknown>; inheritedEventCount?: number; readEvents?(): Promise<readonly unknown[]> }
        const fixture = await childFromData(view, createOptions)
        if (typeof createOptions.setup === 'function') {
          state.setupCalls.push(String(view.header?.id ?? 'child'))
          await createOptions.setup({}, fixture.agent)
        }
        return {
          agent: fixture.agent,
          async dispose() { state.disposed.push(fixture.agent.id) },
        }
      },
      async resume() { throw new Error('not configured') },
      get: () => undefined,
      ...(options.preFork === true ? {} : {}),
    },
    sessionPersistence: {
      async list() {
        if (options.listError !== undefined) throw options.listError
        return [...persisted.entries()].map(([id, entry]) => ({
          header: {
            id,
            cwd: entry.header?.cwd,
            createdAt: entry.header?.createdAt ?? 100,
            parentSession: entry.header?.parentSession,
            agentPreset: entry.header?.agentPreset,
            origin: entry.header?.origin,
            delegationDepth: entry.header?.delegationDepth,
          },
        }))
      },
      async open(id) {
        if (options.openError !== undefined) throw options.openError
        const entry = persisted.get(id)
        if (entry === undefined) {
          throw Object.assign(new Error(`session not found: ${id}`), { name: 'SessionPersistenceNotFoundError' })
        }
        return {
          header: { ...entry.header, id, cwd: entry.header?.cwd },
          inheritedEventCount: entry.cut,
          async read() { return { events: entry.events.map(event => ({ ...event })) } },
          async close() {},
        }
      },
    },
    // 旧宿主形态：无 get('sessionData')（forkHostCapable → upgrade-required）。
    ...(options.preFork === true ? {} : { get: (name: string) => (name === 'sessionData' ? sessionData : undefined) } as CtxOverrides),
    ...options.ctx,
  })
  ctx.warnings = warnings
  ctx.logger.warn = message => warnings.push(String(message))

  const prefsDir = join(dir, 'prefs')
  // 假宿主：ctx/output 缺少量产成员（见 session-helpers 的 Fake* 注释），presets 只有部分成员。
  const controller = createSessionController({
    ctx: ctx as unknown as HostContext,
    config: options.config ?? {},
    output: output as unknown as ControllerDeps['output'],
    presets: (options.presets ?? null) as unknown as PresetControllerLike | null,
    dirs: { prefsDir, startCwd, mruFile: join(prefsDir, 'last-used.json') },
    now: () => 1000,
  })
  await controller.init()
  if (options.ensure !== false) {
    if (options.initial !== undefined) state.initialId = options.initial.id ?? null
    await controller.ensureSession()
  }
  return { controller, ctx, output, state, warnings, prefsDir, startCwd, persisted }
}

/** 当前活动 agent（fake 形状；ensure 已保证非空）。 */
function activeAgentOf(env: RewindEnv): RewindAgent {
  // 假 agent 视图：controller 返回的是本文件 makeAgent 的产物（inbox 只有 clear，见 RewindAgent）。
  const agent = env.controller.currentAgent() as unknown as RewindAgent | null
  assert.ok(agent, 'currentAgent 为空：makeEnv 已 ensureSession')
  return agent
}

// ---------------------------------------------------------------- rewind

test('rewind(n) creates the branch via data.fork + createFromData with the exact contract and switches', async (t) => {
  const presetMounts: Array<string | undefined> = []
  const env = await makeEnv(t, {
    presets: {
      list: () => [],
      current: () => 'standard',
      available: () => true,
      select: async () => ({ code: 'ok' }),
      seededCreateOptions: async recorded => ({
        agentPreset: recorded,
        setup: async () => { presetMounts.push(recorded) },
      }),
    },
  })
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.preset('minimal')
  conversation.turnStart(2); conversation.claim(); conversation.stepStart(2, 1); conversation.user('second')
  const active = activeAgentOf(env)
  active.session.events.push(...conversation.events)
  const sourceId = env.controller.statusFields().sessionId
  env.output.calls.length = 0
  const permissionSets: unknown[][] = []
  // header.id 不在 SessionRef.header 的类型上（fake session 写了 id）：按视图读取。
  env.ctx.permissionPresets.set = (session, name) => { permissionSets.push([(session?.header as { id?: string } | undefined)?.id, name]) }

  const result: ResultView = await env.controller.rewind(0) // 候选最新在前：序号 0 = second
  assert.equal(result.code, 'ok')
  assert.equal(result.receipt, 'message')
  assert.equal(result.restoreText, 'second')
  assert.equal(typeof result.id, 'string')

  // 宿主 fork 合同：at = 轮首消息的领取锚定（turn/start(8) − 1 = 7）；meta 只带 parentSession + agentPreset。
  const fork = env.state.forkCalls.at(-1)
  assert.ok(fork) // 上一行 rewind 已调 fork
  assert.equal(fork.childId, result.id)
  assert.equal(fork.at, 7)
  assert.deepEqual(fork.meta, { parentSession: sourceId, agentPreset: 'minimal' })
  // createFromData 合同：mode:'create'（两版统一）、agentOptions、setup。
  const create = env.state.createFromDataCalls.at(-1)
  assert.ok(create) // 上一行 rewind 已调 createFromData
  assert.equal(create.mode, 'create')
  assert.equal(typeof create.setup, 'function')
  assert.deepEqual(create.agentOptions, { provider: 'p', model: 'm', reasoningEffort: 'max' })
  // 子会话日志：前缀（含 preset 事件）+ 标记；inheritedEventCount = at + 1（宿主 fork 合同）。
  assert.ok(env.state.storedSessions.has(result.id as string)) // fork resolve 即写存储
  const newAgent = env.controller.currentAgent() as unknown as RewindAgent | null
  assert.notEqual(newAgent, active)
  assert.ok(newAgent) // 切换后 currentAgent 是新分支
  assert.equal(newAgent.session.header.parentSession, sourceId)
  assert.equal(newAgent.session.header.agentPreset, 'minimal')
  assert.equal(newAgent.session.inheritedEventCount, 8)
  assert.equal(newAgent.session.events.at(-1)!.type, 'session/end-seed')
  assert.equal(newAgent.session.events.length, 9)

  // setup 顺序：select → inbox.clear → preset mount
  assert.deepEqual(newAgent.ops.selects, [{ provider: 'p', model: 'm', reasoningEffort: 'max' }])
  assert.deepEqual(newAgent.ops.clears, [true])
  assert.deepEqual(presetMounts, ['minimal'])

  // 切换段：reset + attach；旧会话 cancel + dispose；新分支应用窗口 permissionPreset；MRU 记新 id
  assert.deepEqual(env.output.calls, ['reset', 'attach'])
  assert.deepEqual(active.ops.cancels, [{ kind: 'user' }])
  assert.deepEqual(env.state.disposed, [sourceId])
  assert.deepEqual(permissionSets, [[result.id, 'workspace-write']])
  const fields = env.controller.statusFields()
  assert.equal(fields.hasSession, true)
  assert.equal(fields.sessionId, result.id)
  assert.deepEqual(await new MruStore(join(env.prefsDir, 'last-used.json')).read(),
    new Map([[sourceId, 1000], [result.id, 1000]]))
})

test('rewind on a steer message keeps the completed steps before it (claim anchoring)', async (t) => {
  const env = await makeEnv(t)
  const conversation = builder()
  // 轮内两步：第一步完成；插话在第二步被领取（research §5：插话切在上一个 step/end）。
  conversation.turnStart(1)
  conversation.claim(); conversation.stepStart(1, 1); conversation.user('anchor')
  conversation.assistant('a1'); conversation.stepEnd(1, 1)
  conversation.claim(); conversation.stepStart(1, 2); conversation.user('steer')
  conversation.assistant('a2'); conversation.stepEnd(1, 2); conversation.turnEnd(1)
  const active = activeAgentOf(env)
  active.session.events.push(...conversation.events)

  const result: ResultView = await env.controller.rewind(0) // 候选最新在前：序号 0 = steer
  assert.equal(result.code, 'ok')
  const fork = env.state.forkCalls.at(-1)!
  assert.equal(fork.at, conversation.events.find(event => event.type === 'step/end')!.seq) // 保留前步
  // 子分支含第一步、不含插话与其后步骤。
  const newAgent = env.controller.currentAgent() as unknown as RewindAgent | null
  assert.ok(newAgent)
  const texts = JSON.stringify(newAgent.session.events)
  assert.ok(texts.includes('anchor'))
  assert.ok(texts.includes('a1'))
  assert.ok(!texts.includes('steer'))
  assert.ok(!texts.includes('a2'))
})

test('rewind createFromData failure keeps the old session and leaves the orphan child stored', async (t) => {
  const env = await makeEnv(t, { createError: new Error('seed rejected') })
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.turnStart(2); conversation.claim(); conversation.stepStart(2, 1); conversation.user('second')
  activeAgentOf(env).session.events.push(...conversation.events)
  const before = env.controller.statusFields()
  env.output.calls.length = 0

  const result = await env.controller.rewind(0)
  assert.deepEqual(result, { code: 'create-failed', reason: 'seed rejected' })
  assert.deepEqual(env.controller.statusFields(), before)
  assert.deepEqual(env.output.calls, [])
  // 两步失败窗口：fork 已 resolve → 孤儿子会话留存存储（不做清理，需求红线）。
  assert.equal(env.state.forkCalls.length, 1)
  assert.ok(env.state.storedSessions.size === 1)
})

test('rewind fork failure returns create-failed without createFromData', async (t) => {
  const env = await makeEnv(t, { forkError: new Error('INVALID_BOUNDARY') })
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.turnStart(2); conversation.claim(); conversation.stepStart(2, 1); conversation.user('second')
  activeAgentOf(env).session.events.push(...conversation.events)
  const result = await env.controller.rewind(0)
  assert.deepEqual(result, { code: 'create-failed', reason: 'INVALID_BOUNDARY' })
  assert.equal(env.state.createFromDataCalls.length, 0)
  assert.equal(env.state.storedSessions.size, 0)
})

test('rewind attach failure disposes the branch and leaves no session', async (t) => {
  const env = await makeEnv(t, { attachFails: true })
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.turnStart(2); conversation.claim(); conversation.stepStart(2, 1); conversation.user('second')
  activeAgentOf(env).session.events.push(...conversation.events)

  const result = await env.controller.rewind(0)
  assert.equal(result.code, 'create-failed')
  assert.equal(env.controller.statusFields().hasSession, false)
})

test('rewind gates: no session, running, out-of-range', async (t) => {
  const env = await makeEnv(t, { ensure: false })
  assert.deepEqual(await env.controller.rewind(1), { code: 'no-session' })

  const env2 = await makeEnv(t)
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  activeAgentOf(env2).session.events.push(...conversation.events)
  activeAgentOf(env2).status = 'running'
  assert.deepEqual(await env2.controller.rewind(1), { code: 'running' })
  activeAgentOf(env2).status = 'idle'
  assert.deepEqual(await env2.controller.rewind(9), { code: 'not-found', arg: '9' })
})

test('listRewind returns newest-first previews with the more flag', async (t) => {
  const env = await makeEnv(t)
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  for (let i = 2; i <= 12; i++) {
    conversation.turnStart(i); conversation.claim(); conversation.stepStart(i, 1); conversation.user(`msg ${i}`)
    conversation.stepEnd(i, 1); conversation.turnEnd(i)
  }
  activeAgentOf(env).session.events.push(...conversation.events)
  const result: ResultView = await env.controller.listRewind()
  assert.equal(result.code, 'ok')
  assert.equal((result.items as string[]).length, 10)
  assert.equal((result.items as string[])[0], 'msg 12')
  assert.equal(result.more, true)

  const env2 = await makeEnv(t, { ensure: false })
  assert.deepEqual(await env2.controller.listRewind(), { code: 'no-session' })
})

// ---------------------------------------------------------------- fork

test('forkSession copies the whole log via fork, disposes the handle, never switches', async (t) => {
  const presetMounts: Array<string | undefined> = []
  const env = await makeEnv(t, {
    presets: {
      list: () => [],
      current: () => 'standard',
      available: () => true,
      select: async () => ({ code: 'ok' }),
      seededCreateOptions: async recorded => ({
        agentPreset: recorded,
        setup: async () => { presetMounts.push(recorded) },
      }),
    },
  })
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.preset('cordis')
  const sourceId = env.controller.statusFields().sessionId
  const active = activeAgentOf(env)
  active.session.events.push(...conversation.events)
  env.output.calls.length = 0

  const result: ResultView = await env.controller.forkSession()
  assert.equal(result.code, 'ok')
  assert.equal(typeof result.id, 'string')

  // 宿主 fork 合同：at = 日志末事件（7）；meta 只带 parentSession + agentPreset。
  const fork = env.state.forkCalls.at(-1)!
  assert.equal(fork.childId, result.id)
  assert.equal(fork.at, 7)
  assert.deepEqual(fork.meta, { parentSession: sourceId, agentPreset: 'cordis' })
  const create = env.state.createFromDataCalls.at(-1)!
  assert.equal(create.mode, 'create')
  // 子日志 = 前缀（含 preset 事件）+ 标记；inheritedEventCount = at + 1。
  const stored = env.state.storedSessions.get(result.id as string)!
  assert.ok(stored)
  assert.equal(stored.cut, 8)
  assert.equal(stored.events.length, 9)
  assert.equal(stored.events.at(-1)!.type, 'session/end-seed')

  // 立即释放句柄；不切换前台（无 reset/attach）、不动 cwd、不 touch MRU
  assert.deepEqual(env.state.disposed, [result.id])
  assert.deepEqual(env.output.calls, [])
  assert.equal(env.controller.currentAgent(), active)
  assert.equal(env.controller.statusFields().sessionId, sourceId)
  assert.deepEqual(await new MruStore(join(env.prefsDir, 'last-used.json')).read(),
    new Map([[sourceId, 1000]]))

  // setup：只挂 preset（不 select、不清 inbox）
  assert.ok(env.state.setupCalls.length >= 1)
  assert.deepEqual(presetMounts, ['cordis'])
})

test('forkSession on an empty log fails with the host INVALID_BOUNDARY contract', async (t) => {
  const env = await makeEnv(t) // ensure 建了会话，日志为空（无事件）
  const result: ResultView = await env.controller.forkSession()
  assert.equal(result.code, 'create-failed')
  assert.match(String(result.reason), /fork boundary -?1/)
  assert.equal(env.state.createFromDataCalls.length, 0)
  assert.equal(env.controller.statusFields().hasSession, true)
})

test('fork create failure returns create-failed without touching the current session', async (t) => {
  const env = await makeEnv(t, { createError: new Error('nope') })
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  activeAgentOf(env).session.events.push(...conversation.events)
  const result = await env.controller.forkSession()
  assert.deepEqual(result, { code: 'create-failed', reason: 'nope' })
  assert.equal(env.controller.statusFields().hasSession, true)
  // 孤儿子会话留存（fork 已 resolve）。
  assert.equal(env.state.storedSessions.size, 1)
})

// ---------------------------------------------------------------- trees / tree

async function makeTreeEnv(t: TestContext, { includeCurrentInList = true }: { includeCurrentInList?: boolean } = {}) {
  const { root, branchB1, branchC9 } = exampleLogs()
  const persisted = new Map<string, PersistedEntry>()
  if (includeCurrentInList) {
    persisted.set(EXAMPLE_IDS.c9, {
      events: branchC9.events,
      cut: branchC9.cut,
      header: { cwd: '~/code/dsh-imi', createdAt: 300, parentSession: EXAMPLE_IDS.root },
    })
  }
  persisted.set(EXAMPLE_IDS.b1, {
    events: branchB1.events,
    cut: branchB1.cut,
    header: { cwd: '~/code/dsh-imi', createdAt: 200, parentSession: EXAMPLE_IDS.root },
  })
  persisted.set(EXAMPLE_IDS.root, {
    events: root.events,
    cut: 0,
    header: { cwd: '~/code/dsh-imi', createdAt: 100 },
  })
  const env = await makeEnv(t, {
    persisted,
    initial: {
      id: EXAMPLE_IDS.c9,
      events: branchC9.events.map(event => ({ ...event })),
      inheritedEventCount: branchC9.cut,
      header: { cwd: '~/code/dsh-imi', createdAt: 300, parentSession: EXAMPLE_IDS.root },
    },
  })
  return { env, root, branchB1, branchC9 }
}

test('treeList renders the requirement example through the controller (abs 0 -1; line numbers start at 0)', async (t) => {
  const { env } = await makeTreeEnv(t)
  const result: ResultView = await env.controller.treeList()
  assert.equal(result.code, 'ok')
  // ok 结果在 src 里是宽化 Record：tree 按 TreeModel 视图读取。
  const tree = result.tree as TreeModel
  const window = resolveTreeWindow({ mode: 'abs', from: 0, to: Infinity }, tree.currentLine, tree.totalRows)
  assert.ok(window) // abs 0 -1 覆盖全部行
  const text = renderTreeText(tree, window, {
    header: count => `会话树（${count} 个会话）：`,
    noBody: '（无正文）',
    currentMark: '· 当前',
    cursor: '◀',
  })
  assert.equal(text, [
    '会话树（3 个会话）：',
    '    a3f8c2d1 · ~/code/dsh-imi',
    '      0  u 帮我看看 README 里的命令有没有过时',
    '      1  a 我先对照命令目录检查了一遍，/whoami 和 /stop 已删除但 README 还提到',
    '      ├ 分支 b7e4f21c（从 #1 后分叉）',
    '        2  u 只改 README，别动 CHANGELOG',
    '        3  a 已删除 README 中 /whoami 和 /stop 的引用',
    '      └ 分支 c9f2a05e（从 #1 后分叉）· 当前',
    '        4  u 把过时的命令从文档里全删掉',
    '        5  a 已删除 /whoami、/stop、/cancel 的所有残留引用，共 3 处',
    '        6  u 再提交一下 ◀',
  ].join('\n'))
})

test('treeList falls back to the live overlay when the current session is unlisted', async (t) => {
  const { env } = await makeTreeEnv(t, { includeCurrentInList: false })
  const result: ResultView = await env.controller.treeList()
  assert.equal(result.code, 'ok')
  assert.equal((result.tree as TreeModel).count, 3)
  assert.equal((result.tree as TreeModel).totalRows, 7)
})

test('treeList: family over 24 sessions errors with the count; read failures error', async (t) => {
  // root + 24 个子分支 + 当前（root 的子）：家族 26 个 → 超限
  const persisted = new Map<string, PersistedEntry>()
  persisted.set('root', { events: [], cut: 0, header: { cwd: '/w', createdAt: 0 } })
  for (let i = 1; i <= 24; i++) {
    persisted.set(`s-${String(i).padStart(2, '0')}`, {
      events: [], cut: 0, header: { cwd: '/w', createdAt: i, parentSession: 'root' },
    })
  }
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  const activeAgent = makeAgent({
    id: 'live-1', cwd: '/w', events: conversation.events,
    header: { parentSession: 'root' },
  })
  const env = await makeEnv(t, { persisted, ensure: false })
  env.ctx.agents.create = async () => ({ agent: activeAgent.agent, async dispose() {} })
  await env.controller.ensureSession()
  const result = await env.controller.treeList()
  assert.deepEqual(result, { code: 'family-too-large', count: 26 })

  const { env: env2, branchB1: corruptSource } = await makeTreeEnv(t, { })
  // 成员仍被 list 列出，但日志损坏（seq ≠ 下标）→ openMemberData 抛错 → error。
  env2.persisted.get(EXAMPLE_IDS.b1)!.events = corruptSource.events.map((event, index) => ({ ...event, seq: index + 1 }))
  const result2 = await env2.controller.treeList()
  assert.equal(result2.code, 'error')
})

test('treeRewind: cross-branch u row (line 2) forks from that branch log with restoreText', async (t) => {
  const { env, branchB1 } = await makeTreeEnv(t)
  const result: ResultView = await env.controller.treeRewind(2)
  assert.equal(result.code, 'ok')
  assert.equal(result.receipt, 'message')
  assert.equal(result.restoreText, '只改 README，别动 CHANGELOG')

  const fork = env.state.forkCalls.at(-1)!
  assert.equal(fork.childId, result.id)
  // 切口 = b1 自有首轮的领取锚定：turn/start(seq 8) − 1 = 7（root 前缀 + b1 标记之前）。
  assert.equal(fork.at, 7)
  assert.deepEqual(fork.meta, { parentSession: EXAMPLE_IDS.b1 })
  const create = env.state.createFromDataCalls.at(-1)!
  assert.equal(create.mode, 'create')
  // 子会话日志：前缀 0..7（root 6 条 + 上一代标记）+ 新标记 = 9 条；inherited = 8。
  const newAgent = env.controller.currentAgent() as unknown as RewindAgent | null
  assert.ok(newAgent)
  assert.equal(newAgent.session.header.parentSession, EXAMPLE_IDS.b1)
  assert.equal(newAgent.session.inheritedEventCount, 8)
  assert.equal(newAgent.session.events.length, 9)
  assert.equal(newAgent.session.events[7]!.type, 'session/end-seed')
  assert.equal(newAgent.session.events[8]!.type, 'session/end-seed')
  assert.equal(env.controller.statusFields().sessionId, result.id)
  assert.ok(branchB1) // 上方构造引用（保持 exampleLogs 形状）
})

test('treeRewind: assistant row keeps the whole step and the host appends the forked closer', async (t) => {
  const { env, branchB1 } = await makeTreeEnv(t)
  const result: ResultView = await env.controller.treeRewind(3)
  assert.equal(result.code, 'ok')
  assert.equal(result.receipt, 'reply')
  assert.equal(result.restoreText, undefined)

  const fork = env.state.forkCalls.at(-1)!
  // 切口 = 该步 step/end（seq 13）。
  assert.equal(fork.at, branchB1.events.filter(event => event.type === 'step/end').at(-1)!.seq)
  assert.deepEqual(fork.meta, { parentSession: EXAMPLE_IDS.b1 })
  const newAgent = env.controller.currentAgent() as unknown as RewindAgent | null
  assert.ok(newAgent)
  assert.equal(newAgent.session.inheritedEventCount, 14)
  assert.equal(newAgent.session.events.length, 16)
  assert.equal(newAgent.session.events[14]!.type, 'session/end-seed')
  const closer = newAgent.session.events[15]!
  assert.equal(closer.type, 'turn/end')
  assert.deepEqual(closer.data, { turn: 1, reason: { kind: 'forked' } })
})

test('treeRewind: the root first-turn u row is refused; out-of-range rows are not found', async (t) => {
  const { env } = await makeTreeEnv(t)
  assert.deepEqual(await env.controller.treeRewind(0), { code: 'first-message' })
  assert.deepEqual(await env.controller.treeRewind(99), { code: 'not-found', arg: '99' })
  const env2 = await makeEnv(t, { ensure: false })
  assert.deepEqual(await env2.controller.treeRewind(0), { code: 'no-session' })
})

test('treeRewind: too-large family maps to not-found; running gate first', async (t) => {
  const persisted = new Map<string, PersistedEntry>()
  persisted.set('root', { events: [], cut: 0, header: { cwd: '/w', createdAt: 0 } })
  for (let i = 1; i <= 24; i++) {
    persisted.set(`s-${String(i).padStart(2, '0')}`, {
      events: [], cut: 0, header: { cwd: '/w', createdAt: i, parentSession: 'root' },
    })
  }
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  const activeAgent = makeAgent({
    id: 'live-1', cwd: '/w', events: conversation.events,
    header: { parentSession: 'root' },
  })
  const env = await makeEnv(t, { persisted, ensure: false })
  env.ctx.agents.create = async () => ({ agent: activeAgent.agent, async dispose() {} })
  await env.controller.ensureSession()
  assert.deepEqual(await env.controller.treeRewind(0), { code: 'not-found', arg: '0' })

  activeAgent.ops.status = 'running'
  assert.deepEqual(await env.controller.treeRewind(0), { code: 'running' })
})

// ---------------------------------------------------------------- 旧宿主（DSH < 0.2.3-alpha.4）：能力探测与 gated 回退

test('pre-fork host: the three executors report upgrade-required; list and trees still work', async (t) => {
  const conversation = builder()
  conversation.turnStart(1); conversation.claim(); conversation.stepStart(1, 1); conversation.user('first')
  conversation.assistant('a1'); conversation.stepEnd(1, 1); conversation.turnEnd(1)
  conversation.turnStart(2); conversation.claim(); conversation.stepStart(2, 1); conversation.user('second')
  const env = await makeEnv(t, { preFork: true, initial: { id: 's-old', events: conversation.events } })
  // 执行命令 → 升级提示（探测先于序号/行号校验：越界也回升级错误）。
  assert.deepEqual(await env.controller.rewind(0), { code: 'upgrade-required' })
  assert.deepEqual(await env.controller.rewind(999), { code: 'upgrade-required' })
  assert.deepEqual(await env.controller.forkSession(), { code: 'upgrade-required' })
  assert.deepEqual(await env.controller.treeRewind(0), { code: 'upgrade-required' })

  // 列表照常：live 读 gated 回退 snapshotEvents（deprecated 例外路径）。
  // 'first' 是根会话第一轮（其 turn/start 之前没有任何事件）→ 预过滤不列出（与正常路径同口径）。
  const list: ResultView = await env.controller.listRewind()
  assert.equal(list.code, 'ok')
  assert.deepEqual(list.items, ['second'])

  // /trees 渲染照常：live 走 gated 回退、成员走 persistence 回退（无 sessionData）。
  const tree: ResultView = await env.controller.treeList()
  assert.equal(tree.code, 'ok')
  assert.equal((tree.tree as TreeModel).count, 1)
  assert.equal((tree.tree as TreeModel).totalRows, 3) // u(first) a(a1) u(second)
  assert.equal(env.state.forkCalls.length, 0) // 没有任何宿主 fork 调用
})
