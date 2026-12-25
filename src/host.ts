// 宿主面本地类型：宿主面不引入 DSH/Cordis 类型包；import 其它 DSH 依赖是允许的，但须在 package.json 声明。
// 成员以「实际使用面」为准逐个声明——只声明 core 调用过的合同，不完整复刻
// 宿主类型（那是 DSH 的职责）。宿主事件 payload 与返回值在消费模块内以局部
// view interface 收窄；防御性读取（safe/?.）是既有行为，类型化不删运行时校验。

/** Cordis/DSH 宿主注入的 logger（console 风格，支持 %s/%o 格式化）。 */
export interface Logger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  debug?(message: string, ...args: unknown[]): void
}

/** 监听 disposer（ctx.on 的返回值）。 */
export type Dispose = () => void

/** 模型路由选择（agent.model.current() / agentDefaultModel.currentSelection()）。 */
export interface ModelSelection {
  provider?: string
  model?: string
  reasoningEffort?: string
}

/** agent.model：current 返回当前路由；select 切换路由。 */
export interface AgentModel {
  current(): ModelSelection | null | undefined
  select(selection: { provider: string; model: string; reasoningEffort?: string }): void
}

/** 会话事件（只读消费：presets 判 turn/start、family 切口/行枚举）。
 * seq 连续从 0（`seq = log.length` 宿主合同）；真实宿主无 `events` 属性，
 * live 读取走 `readEvents()`（DSH ≥ 0.2.3-alpha.4），缺失时 gated 回退 `snapshotEvents()`。 */
export interface SessionEvent {
  type?: string
  seq?: number
  time?: number
  data?: unknown
  /** 宿主 append 的表层操作：正常追加为 `'append'`；模型侧替换副本为 `{ op: 'replace', startSeq, endSeq }`。 */
  surfaceOp?: string | { op?: string; startSeq?: number; endSeq?: number }
  /** 结果 / 替换副本指向的来源事件 seq：正常工具结果指向 `tool/call`，替换副本指向被替换的事件。 */
  sourceEventSeqs?: number[]
}

/** DSH agent 的 session 引用（只读消费面）。 */
export interface SessionRef {
  id: string
  header: {
    cwd?: string
    parentSession?: string
    createdAt?: number
    agentPreset?: string
    origin?: string
    delegationDepth?: number
    isSeeded?: boolean
  }
  /** 旧 fake/兼容形状（presets 的 turnBoundaryOf 缺失回退消费）；真实宿主为 undefined。
   *  live 读取不使用本成员（走 readEvents，缺失时 gated 回退 snapshotEvents）。 */
  events?: SessionEvent[]
  /** 完整日志（含继承前缀）的冻结快照。@deprecated——本仓库唯一调用点是 readLiveSource
   *  的 gated 回退（AGENTS.md 原则 4：readEvents 缺失的旧宿主替代路径），不新增调用。 */
  snapshotEvents?(): unknown
  /** 完整日志（含继承前缀）的异步只读快照（范围在调用开始时冻结）；DSH ≥ 0.2.3-alpha.4
   *  提供，live 读取首选。 */
  readEvents?(): Promise<readonly SessionEvent[]>
  /** fork 数据视图（宿主 ReadonlySessionData 的本地形状，live Session 与 read-open data 同形）；
   *  DSH ≥ 0.2.3-alpha.4 提供，分叉能力按方法存在性探测。 */
  readonlyView?(): unknown
  /** fork 继承前缀长度（含标记位）；0.2.2-rc.5/0.3.0-rc.1 均为公开只读属性。 */
  inheritedEventCount?: number
}

/** DSH agent：create/resume 返回、core 侧只读驱动。steer/followup 是 input 投递面
 *  （DSH Agent 合同必带；缺方法走调用处 catch，与 .mjs 版一致）。 */
export interface Agent {
  id: string
  status: string
  session: SessionRef
  model: AgentModel
  cancel(options: { kind: string }): void
  steer(message: unknown): void
  followup(message: unknown): void
  /** inbox.remove：回合异常结束时撤回尚未被领取的消息（status-flow §3.3）；旧宿主/fake 可能没有。
   * inbox.clear：rewind 语义清掉继承 inbox fold 恢复的 pending 输入（/fork 不清）。 */
  inbox?: { remove(messageId: string): boolean; clear?(): void }
}

/** ctx.agents.create/resume 返回的句柄。 */
export interface AgentHandle {
  agent: Agent
  dispose(): Promise<void>
}

/** ctx.sessionPersistence.list() 的会话快照（mru.recentSessions / family 消费面）。 */
export interface SessionSnapshot {
  header: {
    id: string
    cwd?: string
    createdAt?: number
    origin?: string
    parentSession?: string
    delegationDepth?: number
    agentPreset?: string
  }
}

/** sessionPersistence.open(id, 'read') 的只读句柄（family 读其它分支日志；
 * precheck 的写面在 precheck.ts 本地视图，不在此重复）。 */
export interface SessionReadHandle {
  header?: {
    cwd?: string
    parentSession?: string
    createdAt?: number
    origin?: string
    delegationDepth?: number
    agentPreset?: string
  }
  inheritedEventCount?: number
  read(): Promise<{ events?: SessionEvent[] }>
  close(): Promise<void>
}

/** 宿主 ReadonlySessionData 的本地视图：live `readonlyView()` 与
 *  `ctx.sessionData.open(id, { mode: 'read' })` 的返回同形。header 与 inheritedEventCount
 *  用于家族成员；readEvents 喂 family；fork 是分叉源（按方法存在性探测）。 */
export interface SessionDataView {
  readonly header?: {
    id?: string
    cwd?: string
    parentSession?: string
    createdAt?: number
    origin?: string
    delegationDepth?: number
    agentPreset?: string
  }
  readonly inheritedEventCount?: number
  readEvents?(): Promise<readonly unknown[]>
  fork?(childId: string, options: { at: number; meta?: Record<string, unknown> }): Promise<unknown>
}

/** ctx.get('sessionData') 使用面（可选注入，与 /cua 的 configEditor 访问法相同）。 */
export interface SessionDataServiceView {
  open(id: string, options: { mode: 'read' }): Promise<unknown>
}

/** ctx.llm 使用面。 */
export interface LlmService {
  resolveCallConfig(selection: {
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<unknown>
  resolveModelInfo(provider: string, model: string): Promise<unknown>
  listProviders?(): Array<{ id?: string }>
  listModels(providerId: string): Promise<Array<{ id?: string }>>
}

/** ctx.permissionPresets 使用面。 */
export interface PermissionPresetsService {
  readonly names?: string[]
  readonly defaultPreset?: string
  resolve(name: string): unknown
  current(session: SessionRef): string | undefined
  set(session: SessionRef, name: string): void
}

/** skills.list 的 scope 视图（cwd + 可选 agent scope）。 */
export interface SkillView {
  cwd?: string
  scope?: unknown
}

export interface SkillEntry {
  name?: string
  userInvocable?: boolean
  description?: string
  invocation?: { userInvocable?: boolean }
}

/** ctx.skills 使用面。 */
export interface SkillsService {
  list(view?: SkillView): Promise<SkillEntry[]>
}

/** ctx.commands 使用面（/compact、/goal 透传）。 */
export interface CommandsService {
  execute(
    agent: Agent,
    command: string,
    args: string[],
    signal?: AbortSignal,
  ): Promise<unknown>
}

/** turn 边界投影（presets 判「有 turn」用）。 */
export interface TurnBoundary {
  openTurnStartSeq: number | null
  lastTurn: number
}

export interface AgentsService {
  create(options: Record<string, unknown>): Promise<AgentHandle>
  resume(options: Record<string, unknown>): Promise<AgentHandle>
  /** 宿主分叉接口上层（DSH ≥ 0.2.3-alpha.4）：`data.fork` 的返回交给它建 agent。
    * 0.3.0-rc.3 必填 `mode: 'create'`；0.4.0-alpha.1 忽略但接受。 */
  createFromData?(data: unknown, options: {
    mode: 'create'
    agentOptions?: unknown
    setup?: unknown
  }): Promise<AgentHandle>
  turnBoundaryOf(session: SessionRef): TurnBoundary | undefined
}

export interface SessionPersistenceService {
  list(): Promise<SessionSnapshot[]>
  open?(sessionId: string, access: 'read'): Promise<SessionReadHandle>
}

/** contextPressure 投影（machine footer 消费面）。 */
export interface PressureView {
  projectedTokens?: number
  pressureTokens?: number
  contextWindow?: number
  values?: { contextPressure?: PressureView }
}

/** ctx.sessionProjections 使用面。getProjections 自 DSH 0.3.0-rc.1 起取代已 @deprecated 的
 * snapshot()（本仓库不再声明/调用 snapshot：目标宿主都有 getProjections，缺失时
 * currentCtx 走 tokenMeter/lastUsage 回退链）。声明为可选，消费点按方法调用形式
 * feature-detect 以保 this。 */
export interface SessionProjectionsService {
  getProjections?(session: SessionRef, fields: string[]): PressureView | undefined
}

export interface TokenMeterService {
  contextPressure(session: SessionRef): PressureView | undefined
}

export interface WorkingDirectoryService {
  get?(session: SessionRef): string | null | undefined
}

export interface AgentDefaultModelService {
  currentSelection?(): ModelSelection | undefined
}

/** ctx.agentPresets 使用面（presets/index 消费）。 */
export interface AgentPreset {
  id?: string
  name?: string
}

export interface AgentPresetsRegistry {
  register(definition: unknown): unknown
  mount?(session: SessionRef, preset: unknown, options?: unknown): unknown
}

/** loader 行选项使用面（EntryOptions 子集）：`!!js` 节点是不求值的 `{ __jsExpr }`，由宿主 loader 求值。 */
export interface LoaderRowOptions {
  id?: string
  name: string
  disabled?: boolean | { __jsExpr: string }
  group?: boolean
  inject?: string[]
  config?: unknown
  [key: string]: unknown
}

/** ctx.loader.entries() 的条目（presets/index 只读 baseUrl；cua 读行 id / disabled）。 */
export interface LoaderEntry {
  /** 完整行 id：根树行无前缀，include 树的行带 `include:`。 */
  id?: string
  /** 行自身或祖先被禁用（`!!js` 每次读取时求值）。 */
  disabled?: boolean
  options?: LoaderRowOptions
  parent?: { tree?: { ctx?: { baseUrl?: string } } }
}

export interface LoaderService {
  entries(): Iterable<LoaderEntry>
  /** 在 loader 根树（内存树，不落盘）创建一行；返回完整行 id。 */
  create(options: LoaderRowOptions): Promise<string>
  /** 停止并移除一行。 */
  remove(id: string): void
}

/** ctx.get('configEditor') 使用面（/cua 改 ui-cua 行的配置，与 dsh web 同一条通路）。 */
export interface ConfigEditorService {
  /** 可编辑的行（id 不唯一的行会被宿主剔除）。 */
  entries(): Iterable<LoaderEntry>
  /**
   * 校验、写进 profile 自己的 cordis.patch.yml 并在进程内应用（volatile 字段原地生效）；
   * 行不在任何 profile 层、被更高层覆盖或插件拒绝配置时抛错，文件不变。
   * `change` 收到该行当前的原始 config，返回完整的新 config。
   */
  edit(
    entry: LoaderEntry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

// ---- ctx.attachments 使用面（media.md §3.2）：只为入站 admission 与 /pending list 出图。

/** 入库后的图片引用（内容寻址；字节与归一化都由 DSH 持有）。 */
export interface ImageAttachmentRef {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
  name?: string
}

/** 入库后的文件引用。 */
export interface FileAttachmentRef {
  attachmentId: string
  name: string
  bytes: number
}

/** ctx.attachments 使用面：逐张存图、流式存文件、取归一化图的宿主路径（基类默认 undefined）。 */
export interface AttachmentService {
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<ImageAttachmentRef>
  saveFileStream(input: { data: AsyncIterable<Uint8Array>; name?: string }): Promise<FileAttachmentRef>
  imageHostPath(ref: ImageAttachmentRef): string | undefined
}

/**
 * Cordis 宿主 ctx（使用面子集）。on/extend/effect 是 Cordis 插件机制的合同；
 * 其余是 inject 声明的 12 个服务，加可选访问的 workingDirectory（DSH ≥ 0.2.1-alpha.2 提供，
 * 不在 inject 里）。类型只覆盖本仓库实际调用过的成员。
 */
export interface HostContext {
  logger: Logger
  on(name: string, handler: (...args: unknown[]) => void, options?: { prepend?: boolean }): Dispose
  effect(teardown: () => void | Promise<void> | Dispose): Dispose
  extend?(options: { baseUrl: string }): HostContext
  baseUrl: string
  agents: AgentsService
  commands: CommandsService
  sessionPersistence: SessionPersistenceService
  sessionProjections: SessionProjectionsService
  tokenMeter: TokenMeterService
  workingDirectory?: WorkingDirectoryService
  permissionPresets: PermissionPresetsService
  skills: SkillsService
  llm: LlmService
  agentDefaultModel?: AgentDefaultModelService
  agentPresets?: AgentPresetsRegistry
  loader: LoaderService
  /** 附件服务（dsh-base 已含 attachment-local；缺失即加载失败）。 */
  attachments: AttachmentService
}
