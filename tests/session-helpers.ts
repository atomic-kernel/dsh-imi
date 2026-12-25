// session 单测共享 harness：fake ctx/services/output/temp dirs。不是测试文件。
// 不 import 生产 session 之外的模块；实际 output machine 只在 switch 集成测试里用。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type {
  AgentDefaultModelService, LlmService, ModelSelection, PermissionPresetsService,
  SessionReadHandle, SessionRef, SessionSnapshot, TurnBoundary, WorkingDirectoryService,
} from '../src/host.js'

/** session 结果（src/session/results.ts 的 SessionResult）的宽化视图：按字段名读取而不先按 code 收窄
 *  （断言仍逐字段进行；用于结果码来自用例表的循环）。 */
export type ResultView = { code: string; [key: string]: unknown }

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-imi-session-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export interface AgentOptions {
  id?: string
  cwd?: string
  status?: string
  /** null = 无路由（agent.model.current() 返回 undefined）。 */
  selection?: ModelSelection | null
  permission?: string
}

/** fake agent：session controller 消费面（status/model/cancel/session）+ ops 侦察记录；
 *  缺 id/steer/followup/inbox，注入 ctx.agents 时按 Agent 视图收窄。 */
export interface FakeAgent {
  ops: { selects: ModelSelection[]; cancels: unknown[] }
  session: SessionRef
  status: string
  model: {
    current(): ModelSelection | undefined
    select(value: ModelSelection): void
  }
  cancel(cause: unknown): void
}

/** makeAgent 产物：agent、其 session、侦察记录，以及 selection/permission 的读写面。 */
export interface AgentFixture {
  agent: FakeAgent
  session: SessionRef
  ops: { selects: ModelSelection[]; cancels: unknown[] }
  selection: ModelSelection | null
  permission: string
}

/** fake agents.create/resume 句柄（AgentHandle 形状，agent 为 FakeAgent）。 */
export interface FakeHandle {
  agent: FakeAgent
  dispose(): Promise<void>
}

/** makeHandle 产物：多了 disposed 计数（spy）。 */
export interface CountedHandle extends FakeHandle {
  readonly disposed: number
}

export interface HandleOptions {
  dispose?: () => unknown
  disposeFails?: boolean
}

/** fake output：controller 只消费 resetOutputState/attachMainAgent（缺 setOutputInterval，注入时按视图收窄）。 */
export interface FakeOutput {
  calls: string[]
  resetOutputState(): void
  attachMainAgent(agent: unknown): void
}

/** machine.inspect() 的使用面视图（Core.inspect() 声明为 unknown；仅测试/调试用）。 */
export interface InspectView {
  mainAgent: unknown
  delivery: { size: number }
}

/** session controller 工厂参数（createSessionController 的行内参数类型）。 */
export type ControllerDeps = NonNullable<Parameters<typeof import('../src/session/controller.js').createSessionController>[0]>

/** fake sessionPersistence：open 多数用例只实现 close（假句柄），list 回 SessionSnapshot。 */
export interface FakePersistence {
  list(): Promise<SessionSnapshot[]>
  open?(sessionId: string): Promise<Partial<SessionReadHandle>>
}

/** fake agents 服务：缺 turnBoundaryOf（controller 按宿主缺投影处理），用例可按需补上；get 可省略。
 *  createFromData 可选（宿主分叉接口上层；旧宿主形态的 fake 不提供）。 */
export interface FakeAgents {
  create(options: Record<string, unknown>): Promise<FakeHandle>
  resume(options: Record<string, unknown>): Promise<FakeHandle>
  createFromData?(data: unknown, options: Record<string, unknown>): Promise<FakeHandle>
  get?(): undefined
  turnBoundaryOf?(session: SessionRef): TurnBoundary | undefined
}

/** fake logger：只有 warn/debug（controller 只消费这两个；Logger.info 不实现）。 */
export interface FakeLogger {
  warn(message: string): void
  debug?(): void
}

/** session 单测的 fake 宿主 ctx：只实现 controller 消费的服务面（缺 on/effect/baseUrl/
 *  sessionProjections/tokenMeter/loader，注入时按 HostContext 视图收窄）。 */
export interface FakeCtx {
  logger: FakeLogger
  agentDefaultModel: AgentDefaultModelService
  permissionPresets: PermissionPresetsService
  workingDirectory: WorkingDirectoryService
  llm: Pick<LlmService, 'resolveModelInfo' | 'resolveCallConfig'>
  sessionPersistence: FakePersistence
  agents: FakeAgents
  /** makeCtx 挂上的 spy：warn 日志行。 */
  warnings: string[]
}

export type CtxOverrides = Partial<Omit<FakeCtx, 'warnings'>>

export function makeAgent({
  id = 's1',
  cwd = '/work',
  status = 'idle',
  selection = { provider: 'p', model: 'm', reasoningEffort: 'high' },
  permission = 'workspace-write',
}: AgentOptions = {}): AgentFixture {
  const ops: AgentFixture['ops'] = { selects: [], cancels: [] }
  let currentStatus = status
  let currentSelection: ModelSelection | null = selection === null ? null : { ...selection }
  const session: SessionRef = { id, header: { cwd } }
  const agent: FakeAgent = {
    ops,
    session,
    get status() { return currentStatus },
    set status(value) { currentStatus = value },
    model: {
      current() { return currentSelection === null ? undefined : { ...currentSelection } },
      select(value) {
        currentSelection = { ...value }
        ops.selects.push({ ...value })
      },
    },
    cancel(cause) {
      ops.cancels.push(cause)
      if (currentStatus === 'running') currentStatus = 'idle'
    },
  }
  return {
    agent,
    session,
    ops,
    get selection() { return currentSelection === null ? null : { ...currentSelection } },
    set selection(value) { currentSelection = value },
    get permission() { return permission },
    set permission(value) { permission = value },
  }
}

export function makeHandle(agent: FakeAgent, { dispose, disposeFails = false }: HandleOptions = {}): CountedHandle {
  let disposed = 0
  return {
    agent,
    get disposed() { return disposed },
    async dispose() {
      disposed += 1
      if (disposeFails) throw new Error('dispose failed')
      if (typeof dispose === 'function') await dispose()
    },
  }
}

export function makeOutput({ attachFails = false }: { attachFails?: boolean } = {}): FakeOutput {
  const calls: string[] = []
  return {
    calls,
    resetOutputState() { calls.push('reset') },
    attachMainAgent(agent) {
      calls.push('attach')
      if (attachFails) throw new Error('attach failed')
    },
  }
}

export function makeCtx(overrides: CtxOverrides = {}): FakeCtx {
  const warnings: string[] = []
  const ctx: FakeCtx = {
    logger: {
      warn: (message) => warnings.push(message),
      debug: () => {},
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }),
    },
    permissionPresets: {
      names: ['workspace-write', 'danger-full-access'],
      defaultPreset: 'workspace-write',
      resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      set: () => {},
      current: () => 'workspace-write',
    },
    workingDirectory: { get: () => '/work' },
    llm: {
      resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
      resolveCallConfig: async config => config,
    },
    sessionPersistence: {
      list: async () => [],
      open: async () => {
        throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' })
      },
    },
    agents: {
      create: async () => {
        throw new Error('not configured')
      },
      resume: async () => {
        throw new Error('not configured')
      },
      get: () => undefined,
    },
    ...overrides,
    warnings,
  }
  return ctx
}
