// input 单测共享 FakeHost（不是测试文件本身）。不启 DSH、不写 HOME、无真实 timer/sleep。

import { createInputController } from '../dist/src/input/index.js'
import { bubbleToText } from '../dist/backends/shared/src/bubble.js'
import { textBubble } from '../dist/src/backends.js'
import type { Bubble } from '../src/backends.js'
import type { InputController, InputControllerDeps } from '../src/input/index.js'
import type { UserContent, UserMessage } from '../src/input/delivery.js'
import type { AttachmentService } from '../src/host.js'
import type {
  Agent, CommandsService, HostContext, LlmService, Logger, SkillEntry, SkillView, SkillsService,
} from '../src/host.js'
import type { SessionController, SessionsWindow, StatusFields } from '../src/session/controller.js'
import type { SessionResult } from '../src/session/results.js'
import type { PresetSelectResult } from '../src/presets/index.js'
import type { CuaController, CuaSwitch } from '../src/cua.js'
import type { Interactions } from '../src/interactions/index.js'
import type { Core, InputBeginOptions } from '../src/output/machine.js'
import type { PendingMark } from '../src/output/delivery.js'
import type { RenderPrefs } from '../src/output/render.js'
import type { CuaSwitches } from '../src/cua.js'

/** 投递内容的文字视图：所有 text 块按 \n 连接（媒体块不显示），供断言。 */
export function textOf(content: UserContent): string {
  return content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

/** fake 记录到的一次调用（按 type 区分；测试按 type 过滤后读字段）。 */
export type HostCall =
  | { type: 'steer'; message: UserMessage }
  | { type: 'followup'; message: UserMessage }
  | { type: 'cancel'; cause: { kind: string } }
  | { type: 'ensureSession' }
  | { type: 'prepareNew'; path: string | undefined }
  | { type: 'resume'; target: string }
  | { type: 'listSessions'; window: SessionsWindow }
  | { type: 'setModel'; provider: string; model: string }
  | { type: 'setReasoning'; effort: string }
  | { type: 'setPermission'; name: string }
  | { type: 'setOutputInterval'; sec: number }
  | { type: 'presetList' }
  | { type: 'setPreset'; id: string }
  | { type: 'setShowTools'; pattern: RegExp; maxArgLines: number }
  | { type: 'setShowToolsResult'; pattern: RegExp; maxResultLines: number }
  | { type: 'setShowThinking'; enabled: boolean; maxLines: number; maxWidth: number }
  | { type: 'setShowCompactSummary'; maxLines: number }
  | { type: 'setShowSubagentResult'; on: unknown }
  | { type: 'listRewind' }
  | { type: 'rewind'; index: number }
  | { type: 'forkSession' }
  | { type: 'treeList' }
  | { type: 'treeRewind'; lineNo: number }
  | { type: 'inputBegin'; id: string; options: InputBeginOptions | undefined }
  | { type: 'noteDirectWake'; id: string }
  | { type: 'clearDirectWake'; id: string }
  | { type: 'inputDeliveryFailed'; id: string; reason: string }
  | { type: 'pendingList' }
  | { type: 'removePending'; no: number }
  | { type: 'sendRealtime'; bubble: Bubble }
  | { type: 'discardStaged'; path: string }
  | { type: 'saveImage'; input: { data: Uint8Array; mediaType: string; name?: string } }
  | { type: 'saveFileStream'; name: string | undefined; bytes: number }
  | { type: 'interactionInput'; text: string }
  | { type: 'interactionReset' }
  | { type: 'execute'; args: Parameters<CommandsService['execute']> }
  | { type: 'skillsList'; view: SkillView | undefined }
  | { type: 'cuaStatus' }
  | { type: 'cuaSet'; name: CuaSwitch; value: boolean }

/** fake agent：input 的投递面（status/steer/followup/cancel）；缺 id/session/model，注入时按 Agent 视图收窄。 */
export interface FakeAgent {
  status: string
  steer(message: UserMessage): void
  followup(message: UserMessage): void
  cancel(cause: { kind: string }): void
}

/** fake session controller：实现 input 消费的全部方法（缺 init/release，注入时按 SessionController 视图收窄）。
 *  setPreset 的真实返回是 PresetSelectResult（src 的 SessionController 类型写成 SessionResult，见迁移报告）。 */
export interface FakeSession {
  currentAgent(): FakeAgent | null
  isRunning(): boolean
  inTurn(): boolean
  /** 宿主是否有 /pending 依赖的投影；false = 模拟 DSH < 0.2.2-alpha.2。 */
  pendingSupported(): boolean
  ensureSession(): Promise<FakeAgent>
  statusFields(): StatusFields
  prepareNew: SessionController['prepareNew']
  resume: SessionController['resume']
  listSessions: SessionController['listSessions']
  presetList(): Promise<Array<{ id: string }>>
  presetCurrent(): string | null | undefined
  presetAvailable(): boolean
  setPreset(id: string): Promise<PresetSelectResult>
  setModel: SessionController['setModel']
  setReasoning: SessionController['setReasoning']
  setPermission: SessionController['setPermission']
  setOutputInterval: SessionController['setOutputInterval']
  prefsSnapshot(): RenderPrefs
  setShowTools: SessionController['setShowTools']
  setShowToolsResult: SessionController['setShowToolsResult']
  setShowThinking: SessionController['setShowThinking']
  setShowCompactSummary: SessionController['setShowCompactSummary']
  setShowSubagentResult: SessionController['setShowSubagentResult']
  listRewind(): Promise<SessionResult>
  rewind: SessionController['rewind']
  forkSession(): Promise<SessionResult>
  treeList(): Promise<SessionResult>
  treeRewind: SessionController['treeRewind']
}

/** fake output machine：input 消费面 + setOutputInterval。 */
export type FakeOutput = Pick<Core,
  'inputBegin' | 'noteDirectWake' | 'clearDirectWake' | 'inputDeliveryFailed' | 'pendingList' | 'removePending'
  | 'sendRealtime' | 'currentCtx'> & {
  setOutputInterval(sec: number): void
}

/** fake interactions：分流消费面 + reset。 */
export type FakeInteractions = Pick<Interactions, 'isActive' | 'handleInput'> & { reset(): void }

/** fake cua 控制器：`/cua` 消费面（status / set）；dangerFullAccess 由 interactions 消费，这里不需要。 */
export type FakeCua = Pick<CuaController, 'status' | 'set'>

/** fake ctx.attachments：图片回显引用，文件消费流后给引用；imageHostPath 可编程。 */
export interface FakeAttachments extends AttachmentService {
  calls: HostCall[]
}

/** fake 宿主 ctx：只实现 input 消费的 commands/skills/llm/attachments 面（缺 logger/on/agents 等，注入时按 HostContext 视图收窄）。 */
export interface FakeCtx {
  commands: { execute: CommandsService['execute'] }
  llm: Pick<LlmService, 'listProviders' | 'listModels'>
  skills: Pick<SkillsService, 'list'>
  attachments: FakeAttachments
}

/** 各 session 方法的可编程返回值（缺省项由 listRewind/rewind 等自行回退）。 */
export interface HostResults {
  prepareNew: SessionResult
  setPreset: PresetSelectResult
  resume: SessionResult
  listSessions: SessionResult
  setModel: SessionResult
  setReasoning: SessionResult
  setPermission: SessionResult
  listRewind?: SessionResult
  rewind?: SessionResult
  forkSession?: SessionResult
  treeList?: SessionResult
  treeRewind?: SessionResult
}

/** fake 的可变开关/数据（用例按需改写）。 */
export interface HostState {
  active: FakeAgent | null
  inTurn: boolean
  /** false = 模拟宿主缺 turnBoundaryOf（DSH < 0.2.2-alpha.2）；缺省为 true。 */
  pendingSupported?: boolean
  inputBeginResult: boolean
  sendRealtimeResult: boolean
  pendingList: PendingMark[]
  removePendingResult: boolean
  interactionsActive: boolean
  interactionConsumed: boolean
  interactionThrows: boolean
  ensureFails: boolean
  steerThrows: boolean
  followupThrows: boolean
  cancelThrows: boolean
  skillsList: SkillEntry[]
  skillsListThrows: boolean
  /** ctx.commands.execute 的返回值（宿主结果形状，input 侧按 view 消费）；undefined 也合法。 */
  executeResult: unknown
  executeThrows: boolean
  presetAvailable: boolean
  cuaAvailable: boolean
  /** fake cua 的运行中值（set 成功后更新）。 */
  cuaPrefs: CuaSwitches
  cuaSaveFailed: boolean
  cuaSetThrows: boolean
  presetList: Array<{ id: string; order: number }>
  presetCurrent: string | null
  results: HostResults
  fields: StatusFields
  prefs: RenderPrefs
  /** discardStaged 删掉的暂存路径（按调用顺序）。 */
  discarded: string[]
  /** saveImage / saveFileStream / imageHostPath 抛错开关。 */
  saveImageThrows: boolean
  saveFileStreamThrows: boolean
  imageHostPathThrows: boolean
  /** imageHostPath 的返回（undefined = 跳过该图）。 */
  imageHostPathResult: string | undefined
}

/** state 覆盖：results 可只给部分项（Object.assign 整体替换 state.results，缺项在 fake 里按 undefined 运行时回退）。 */
export type HostStateOverrides = Partial<Omit<HostState, 'results'>> & { results?: Partial<HostResults> }

export interface HostOverrides {
  state?: HostStateOverrides
  fields?: Partial<StatusFields>
  prefs?: Partial<RenderPrefs>
  results?: Partial<HostResults>
  session?: Partial<FakeSession>
  output?: Partial<FakeOutput>
  ctx?: Partial<FakeCtx>
  presentation?: Partial<InputControllerDeps['presentation']>
  cua?: Partial<FakeCua>
}

export interface FakeHost {
  /** 真实 controller 的测试壳：string 入参自动包 textBubble，省略的 quote 归一为 []（生产签名两参必填、只收 Bubble）。 */
  controller: Omit<InputController, 'handleInput'> & {
    handleInput(input: Bubble | string, quote?: Bubble | string): Promise<void>
  }
  calls: HostCall[]
  warnings: unknown[][]
  agent: FakeAgent
  fields: StatusFields
  prefs: RenderPrefs
  session: FakeSession
  output: FakeOutput
  interactions: FakeInteractions
  cua: FakeCua
  ctx: FakeCtx
  logger: Logger
  presentation: InputControllerDeps['presentation']
  state: HostState
  attachments: FakeAttachments
  sends(): string[]
  types(): HostCall['type'][]
  setRunning(running?: boolean): void
  setNoSession(): void
}

export function createHost(overrides: HostOverrides = {}): FakeHost {
  const calls: HostCall[] = []
  const warnings: unknown[][] = []
  const record = <T extends HostCall>(entry: T): T => { calls.push(entry); return entry }

  const agent: FakeAgent = {
    status: 'idle',
    steer(message) {
      record({ type: 'steer', message })
      if (state.steerThrows) throw new Error('steer boom')
    },
    followup(message) {
      record({ type: 'followup', message })
      if (state.followupThrows) throw new Error('followup boom')
    },
    cancel(cause) {
      record({ type: 'cancel', cause })
      if (state.cancelThrows) throw new Error('cancel boom')
    },
  }

  const fields: StatusFields = {
    hasSession: true,
    sessionId: 's-1',
    cwd: '/work',
    nextCwd: '/work',
    model: { provider: 'deepseek-official', model: 'deepseek-flash' },
    effort: 'high',
    permission: 'workspace-write',
    running: false,
  }

  const prefs: RenderPrefs = {
    showTools: { pattern: /.*/, maxArgLines: 1 },
    showToolsResult: { pattern: /.*/, maxResultLines: 20 },
    showThinking: { enabled: true, maxLines: 3, maxWidth: 80 },
    showCompactSummary: { maxLines: 3 },
    showSubagentResult: true,
    argsLineWidth: 150,
    toolResultsLineWidth: 500,
    textResultsLineWidth: 10000,
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
    markdown: false,
  }

  const state: HostState = {
    active: agent,
    inTurn: false,
    pendingSupported: true,
    inputBeginResult: true,
    sendRealtimeResult: true,
    pendingList: [],
    removePendingResult: false,
    interactionsActive: false,
    interactionConsumed: true,
    interactionThrows: false,
    ensureFails: false,
    steerThrows: false,
    followupThrows: false,
    cancelThrows: false,
    skillsList: [],
    skillsListThrows: false,
    executeResult: { commandId: 'c-1', result: { kind: 'success', text: '宿主输出' } },
    executeThrows: false,
    presetAvailable: true,
    cuaAvailable: true,
    cuaPrefs: { enabled: true, systemInput: false, dangerFullAccess: false },
    cuaSaveFailed: false,
    cuaSetThrows: false,
    presetList: [
      { id: 'standard', order: 1 },
      { id: 'minimal', order: 3 },
    ],
    presetCurrent: 'standard',
    results: {
      prepareNew: { code: 'ok', cwd: '/work' },
      setPreset: { code: 'same', id: 'standard', saved: true },
      resume: { code: 'ok', id: 's-2' },
      listSessions: { code: 'ok', items: [{ index: 0, id: 's-1', name: '工作', cwd: '/work', current: true }] },
      setModel: { code: 'ok', provider: 'deepseek-official', model: 'deepseek-flash' },
      setReasoning: { code: 'ok', effort: 'high' },
      setPermission: { code: 'ok', name: 'workspace-write' },
    },
    fields,
    prefs,
    discarded: [],
    saveImageThrows: false,
    saveFileStreamThrows: false,
    imageHostPathThrows: false,
    imageHostPathResult: '/host/echo.png',
  }

  const session: FakeSession = {
    currentAgent: () => state.active,
    isRunning: () => state.active !== null && state.active.status === 'running',
    inTurn: () => state.inTurn === true,
    pendingSupported: () => state.pendingSupported !== false,
    ensureSession: async () => {
      record({ type: 'ensureSession' })
      if (state.ensureFails) throw new Error('会话不可用')
      state.active = agent
      return agent
    },
    statusFields: () => fields,
    prepareNew: async (path) => {
      record({ type: 'prepareNew', path })
      return state.results.prepareNew
    },
    resume: async (target) => {
      record({ type: 'resume', target })
      return state.results.resume
    },
    listSessions: async (window) => {
      record({ type: 'listSessions', window })
      return state.results.listSessions
    },
    setModel: async (provider, model) => {
      record({ type: 'setModel', provider, model })
      return state.results.setModel
    },
    setReasoning: async (effort) => {
      record({ type: 'setReasoning', effort })
      return state.results.setReasoning
    },
    setPermission: async (name) => {
      record({ type: 'setPermission', name })
      return state.results.setPermission
    },
    // 块体：setOutputInterval 合同是 Promise<void>，记录值不返回。
    setOutputInterval: async (sec) => { record({ type: 'setOutputInterval', sec }) },
    presetList: async () => {
      record({ type: 'presetList' })
      return state.presetList
    },
    presetCurrent: () => state.presetCurrent,
    presetAvailable: () => state.presetAvailable,
    setPreset: async (id) => {
      record({ type: 'setPreset', id })
      return state.results.setPreset
    },
    prefsSnapshot: () => prefs,
    // 五个 setter 与 setOutputInterval 同理：合同是 Promise<void>，只记录不返回。
    setShowTools: async (pattern, maxArgLines) => { record({ type: 'setShowTools', pattern, maxArgLines }) },
    setShowToolsResult: async (pattern, maxResultLines) => { record({ type: 'setShowToolsResult', pattern, maxResultLines }) },
    setShowThinking: async (enabled, maxLines, maxWidth) => { record({ type: 'setShowThinking', enabled, maxLines, maxWidth }) },
    setShowCompactSummary: async (maxLines) => { record({ type: 'setShowCompactSummary', maxLines }) },
    setShowSubagentResult: async (on) => { record({ type: 'setShowSubagentResult', on }) },
    listRewind: async () => {
      record({ type: 'listRewind' })
      return state.results.listRewind ?? { code: 'no-session' }
    },
    rewind: async (index) => {
      record({ type: 'rewind', index })
      return state.results.rewind ?? { code: 'ok', id: 's-rewind', receipt: 'message' }
    },
    forkSession: async () => {
      record({ type: 'forkSession' })
      return state.results.forkSession ?? { code: 'ok', id: 's-fork' }
    },
    treeList: async () => {
      record({ type: 'treeList' })
      return state.results.treeList ?? { code: 'ok', tree: {
        currentId: 's-1',
        count: 1,
        rootId: 's-1',
        rootCwd: '/work',
        totalRows: 0,
        currentLine: null,
        rows: [],
        display: [],
        branches: new Map(),
      } }
    },
    treeRewind: async (lineNo) => {
      record({ type: 'treeRewind', lineNo })
      return state.results.treeRewind ?? { code: 'ok', id: 's-tree', receipt: 'reply' }
    },
  }

  const output: FakeOutput = {
    inputBegin: (id, options) => {
      record({ type: 'inputBegin', id, options })
      return state.inputBeginResult
    },
    noteDirectWake: (id) => record({ type: 'noteDirectWake', id }),
    clearDirectWake: (id) => record({ type: 'clearDirectWake', id }),
    inputDeliveryFailed: (id, reason) => record({ type: 'inputDeliveryFailed', id, reason }),
    pendingList: () => {
      record({ type: 'pendingList' })
      return state.pendingList
    },
    removePending: (no) => {
      record({ type: 'removePending', no })
      return state.removePendingResult
    },
    sendRealtime: async (bubble) => {
      record({ type: 'sendRealtime', bubble: typeof bubble === 'string' ? textBubble(bubble) : bubble })
      return state.sendRealtimeResult
    },
    currentCtx: () => ({ used: 13000, window: 64000 }),
    setOutputInterval: (sec) => record({ type: 'setOutputInterval', sec }),
  }

  const interactions: FakeInteractions = {
    isActive: () => state.interactionsActive,
    handleInput: async (text) => {
      record({ type: 'interactionInput', text })
      if (state.interactionThrows) throw new Error('interaction boom')
      return state.interactionConsumed
    },
    reset: () => record({ type: 'interactionReset' }),
  }

  const cua: FakeCua = {
    status: () => {
      record({ type: 'cuaStatus' })
      return state.cuaAvailable ? { code: 'ok', prefs: { ...state.cuaPrefs } } : { code: 'unavailable' }
    },
    set: async (name, value) => {
      record({ type: 'cuaSet', name, value })
      if (state.cuaSetThrows) throw new Error('cua set boom')
      if (!state.cuaAvailable) return { code: 'unavailable' }
      state.cuaPrefs = { ...state.cuaPrefs, [name]: value }
      return { code: 'ok', value, saved: !state.cuaSaveFailed }
    },
  }

  const attachments: FakeAttachments = {
    calls,
    async saveImage(input) {
      record({ type: 'saveImage', input })
      if (state.saveImageThrows) throw new Error('saveImage boom')
      return { attachmentId: 'sha256:echo', mediaType: input.mediaType, bytes: input.data.byteLength, width: 1, height: 1 }
    },
    async saveFileStream(input) {
      let bytes = 0
      for await (const chunk of input.data) bytes += chunk.byteLength
      record({ type: 'saveFileStream', name: input.name, bytes })
      if (state.saveFileStreamThrows) throw new Error('saveFileStream boom')
      return { attachmentId: 'sha256:file', name: input.name ?? 'file', bytes }
    },
    imageHostPath(_ref) {
      if (state.imageHostPathThrows) throw new Error('imageHostPath boom')
      return state.imageHostPathResult
    },
  }

  const ctx: FakeCtx = {
    attachments,
    commands: {
      execute: async (...args) => {
        record({ type: 'execute', args })
        if (state.executeThrows) throw new Error('execute boom')
        return state.executeResult
      },
    },
    llm: {
      listProviders: () => [
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'myds', name: 'MYDS' },
      ],
      listModels: async (provider) => {
        if (provider === 'deepseek-official') {
          return [{ provider, id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }]
        }
        if (provider === 'myds') {
          return [{ provider, id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }]
        }
        return []
      },
    },
    skills: {
      list: async (view) => {
        record({ type: 'skillsList', view })
        if (state.skillsListThrows) throw new Error('list boom')
        return state.skillsList
      },
    },
  }

  const logger: Logger = {
    warn: (...args) => { warnings.push(args) },
    info: () => {},
    debug: () => {},
  }

  const presentation: InputControllerDeps['presentation'] = {
    formatCtx: (used, window) => {
      // undefined 与非有限值同路径回占位（类型收窄用，语义不变）。
      if (used === undefined || window === undefined
        || !Number.isFinite(used) || !Number.isFinite(window) || window <= 0) return '--/-- (--%)'
      return `${Math.round(used / 1000)}k/${Math.round(window / 1000)}k (${Math.round((used / window) * 100)}%)`
    },
  }

  Object.assign(state, overrides.state)
  Object.assign(fields, overrides.fields)
  Object.assign(prefs, overrides.prefs)
  if (overrides.results) Object.assign(state.results, overrides.results)
  if (overrides.session) Object.assign(session, overrides.session)
  if (overrides.output) Object.assign(output, overrides.output)
  if (overrides.ctx) Object.assign(ctx, overrides.ctx)
  if (overrides.presentation) Object.assign(presentation, overrides.presentation)
  if (overrides.cua) Object.assign(cua, overrides.cua)

  // 假宿主：session 缺 init/release、ctx 缺 logger/on/agents 等服务（input 不消费），按接口视图注入。
  // 假 discardStaged：只记录路径，不碰文件系统。
  const discardStaged = (...bubbles: readonly unknown[]): void => {
    for (const bubble of bubbles) {
      if (!Array.isArray(bubble)) continue
      for (const part of bubble) {
        const { type, path } = part as { type?: unknown; path?: unknown }
        if ((type === 'file' || type === 'image') && typeof path === 'string') record({ type: 'discardStaged', path })
      }
    }
  }

  const controller = createInputController({
    ctx: ctx as unknown as HostContext,
    logger,
    session: session as unknown as SessionController,
    output,
    interactions,
    presentation,
    discardStaged,
    cua,
  })

  return {
    controller: {
      handleInput: (input, quote) => controller.handleInput(
        typeof input === 'string' ? textBubble(input) : input,
        quote === undefined ? [] : typeof quote === 'string' ? textBubble(quote) : quote,
      ),
      close: () => controller.close(),
    },
    calls,
    warnings,
    agent,
    fields,
    prefs,
    session,
    output,
    interactions,
    cua,
    ctx,
    logger,
    presentation,
    state,
    attachments,
    sends: () => calls.filter(call => call.type === 'sendRealtime').map(call => bubbleToText(call.bubble)),
    types: () => calls.map(call => call.type),
    setRunning(running = true) {
      agent.status = running ? 'running' : 'idle'
      fields.running = running
    },
    setNoSession() {
      state.active = null
      fields.hasSession = false
    },
  }
}
