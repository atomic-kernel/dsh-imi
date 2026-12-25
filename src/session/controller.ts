// 窗口/会话 controller：settings 与 active 会话事实分离，管理 create/new/resume/list/
// status/settings/release；窗口属性（window.json）在 init 恢复、命令修改时写回。
// 零 DSH import；DSH 能力全部经 ctx 注入。

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { startupCwd, resolveNewDirectory } from '../window/cwd.js'
import { PrefsStore, resolveSettings, type ModelRoute, type Settings, type WindowRaw } from '../window/prefs.js'
import { MruStore, recentSessions, mruPath, type RecentSession } from '../window/mru.js'
import { createDisplayPrefs, type DisplayPrefs } from '../window/display-prefs.js'
import {
  error, invalidDir, loadFailed, notFound, ok, precheckFailed,
  running, same, usage, createFailed, firstMessage, familyTooLarge, outOfRange, noSession, upgradeRequired, WARN,
  type SessionResult,
} from './results.js'
import { precheckResumable, type PersistenceLike } from './precheck.js'
import {
  assistantCutAt, buildTree, clampRange, computeFamily, recordedPresetOf, rewindCandidates, userCutAt,
  type FamilyEvent, type FamilyMember, type TreeModel,
} from './family.js'
import { digestTitle, sessionName } from './title.js'
import type {
  Agent, AgentHandle, HostContext, Logger, ModelSelection, SessionDataView,
  SessionDataServiceView, SessionReadHandle,
} from '../host.js'
import type { Core } from '../output/machine.js'
import type { RenderPrefs } from '../output/render.js'

const CREATE_FAILED = '会话不可用'

function reasonOf(error_: unknown): string {
  return error_ instanceof Error ? error_.message : String(error_)
}

function safe<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

function safeString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function validInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 86400
}

/** statusFields 返回的窗口/会话状态快照（input /status 消费面）。 */
export interface StatusFields {
  hasSession: boolean
  sessionId?: string | null
  cwd: string | null
  nextCwd?: string
  model: ModelRoute | null
  effort: string | null
  permission: string | null
  running: boolean
}

interface ActiveSession {
  id: string | null
  handle: AgentHandle
  agent: Agent
}

/** preset controller 使用面（可选注入；session 只用这几个方法）。 */
export interface PresetControllerLike {
  reload?(): Promise<void>
  createOptions?(): Promise<{ agentPreset?: unknown; setup?: unknown }>
  resumeOptions?(id: string): Promise<{ setup?: unknown }>
  /** rewind/fork/tree 新分支：挂来源会话记录的 preset。 */
  seededCreateOptions?(recorded: string | undefined): Promise<{ agentPreset?: unknown; setup?: unknown }>
  list(): Array<{ id: string }>
  current(agent: Agent | null): string | null | undefined
  available(): boolean
  select(agent: Agent | null, id: string): Promise<SessionResult>
}

export interface SessionControllerDirs {
  prefsDir?: string
  mruFile?: string
  startCwd?: string
  home?: string
}

/**
 * /sessions 的编号窗口（input 层 `parseSessionsWindow` 产出、controller 消费）：0 起的闭区间，
 * 端点是自然数或 Infinity（`-1` = 无穷大），已保证 end >= start（唯一例外是数量为 0 的空窗口
 * { start: 0, end: -1 }）；有交集时由 listSessions 收拢，没有交集时回 out-of-range。类型在 session 层定义，
 * input 层 `import type` 消费（与 TreeWindowSpec 放 family.ts 同向）。
 */
export interface SessionsWindow {
  start: number
  end: number
}

export interface SessionController {
  init(): Promise<void>
  statusFields(): StatusFields
  currentAgent(): Agent | null
  isRunning(): boolean
  /** /pending 门禁：存在开放回合——agent.status === 'running' 且
   *  ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq !== null。
   *  读取失败、宿主无该投影、返回 undefined 一律按 false（与 isRunning 的「失败按 running」方向相反）。 */
  inTurn(): boolean
  /** /pending 依赖的宿主投影 ctx.agents.turnBoundaryOf 是否存在（DSH ≥ 0.2.2-alpha.2）。
   *  缺席时 /pending 回升级提示，而不是落进「当前没有运行中的回合」——那句话会让人以为是时机问题。 */
  pendingSupported(): boolean
  ensureSession(): Promise<Agent>
  prepareNew(rawPath: string | undefined): Promise<SessionResult>
  resume(rawTarget: string): Promise<SessionResult>
  listSessions(window: SessionsWindow): Promise<SessionResult>
  presetList(): Promise<Array<{ id: string }>>
  presetCurrent(): string | null | undefined
  presetAvailable(): boolean
  setPreset(id: string): Promise<SessionResult>
  setModel(provider: string, model: string): Promise<SessionResult>
  setReasoning(effort: string): Promise<SessionResult>
  setPermission(name: string): Promise<SessionResult>
  setOutputInterval(sec: number): Promise<void>
  prefsSnapshot(): RenderPrefs
  setShowTools(pattern: RegExp, maxArgLines: number): Promise<void>
  setShowToolsResult(pattern: RegExp, maxResultLines: number): Promise<void>
  setShowThinking(enabled: boolean, maxLines: number, maxWidth: number): Promise<void>
  setShowCompactSummary(maxLines: number): Promise<void>
  setShowSubagentResult(on: unknown): Promise<void>
  listRewind(): Promise<SessionResult>
  rewind(index: number): Promise<SessionResult>
  forkSession(): Promise<SessionResult>
  treeList(): Promise<SessionResult>
  treeRewind(lineNo: number): Promise<SessionResult>
  release(): Promise<void>
}

/**
 * @param deps.ctx - 注入 agents/sessionPersistence/permissionPresets/llm/
 *   agentDefaultModel/workingDirectory/logger 的宿主 ctx。
 * @param [deps.config] - 核心配置（provider/model/... 展示与默认路由）
 * @param deps.output - 冻结 output machine 接口 {resetOutputState,attachMainAgent}
 * @param [deps.presets] - preset controller（optional；无名册时省略）
 * @param [deps.dirs] - 测试注入（prefsDir/mruFile/startCwd/home）
 * @param [deps.now] - MRU 时间注入（测试）
 */
export function createSessionController(
  {
    ctx,
    config = {},
    output,
    presets = null,
    dirs = {},
    now,
  }: {
    ctx: HostContext
    config?: {
      provider?: string
      model?: string
      reasoningEffort?: string
      permissionPreset?: string
      outputIntervalSec?: number
      argsLineWidth?: number
      toolResultsLineWidth?: number
      textResultsLineWidth?: number
      separator?: string
      markdown?: boolean
    }
    output: Pick<Core, 'resetOutputState' | 'attachMainAgent' | 'setOutputInterval'>
    presets?: PresetControllerLike | null
    dirs?: SessionControllerDirs
    now?: () => number
  } = {} as never,
): SessionController {
  if (!ctx || typeof ctx !== 'object') throw new Error('createSessionController: missing ctx')
  if (!output || typeof output !== 'object') throw new Error('createSessionController: missing output')

  const logger: Partial<Logger> = ctx.logger ?? {}
  const warn = (message: string) => safe(() => logger.warn?.(message), undefined)
  const debug = (message: string) => safe(() => logger.debug?.(message), undefined)

  const prefsDir = dirs.prefsDir ?? join(homedir(), '.dsh-imi')
  const startCwd = dirs.startCwd ?? process.cwd()
  const prefs = new PrefsStore(prefsDir, { logger: logger as Logger | undefined })
  const mru = new MruStore(dirs.mruFile ?? mruPath(prefsDir), { now, logger: logger as Logger | undefined })
  const display = createDisplayPrefs(config)

  const state: {
    cwd: string
    outputIntervalSec: number
    settings: Settings
    active: ActiveSession | null
  } = {
    cwd: '',
    outputIntervalSec: validInterval(config.outputIntervalSec) ? config.outputIntervalSec : 0,
    settings: { model: null, effort: null, permission: null },
    active: null, // { id, handle, agent }
  }
  let windowWrite: Promise<void> = Promise.resolve()

  function dshDefaults(): {
    selection: ModelSelection | undefined
    presetNames: string[] | undefined
    permissionPreset: string | undefined
  } {
    return {
      selection: safe(() => ctx.agentDefaultModel?.currentSelection?.(), undefined),
      presetNames: safe(() => ctx.permissionPresets?.names, undefined),
      permissionPreset: safe(() => ctx.permissionPresets?.defaultPreset, undefined),
    }
  }

  async function reloadSettings(): Promise<Settings> {
    try {
      const raw = await prefs.readAll()
      const defaults = dshDefaults()
      if (raw.permission && Array.isArray(defaults.presetNames)
          && !defaults.presetNames.includes(raw.permission)) {
        warn(`dsh-imi: unknown permission preference "${raw.permission}" ignored`)
      }
      state.settings = resolveSettings(raw, config, defaults)
    } catch (err) {
      // 偏好读取/解析不应阻塞窗口；保留上一次可用的设置。
      warn(`dsh-imi: read preferences failed: ${reasonOf(err)}`)
    }
    return state.settings
  }

  function displayRoute(): ModelRoute | null {
    if (state.active === null) return state.settings.model
    const selection = safe(() => state.active!.agent.model.current(), null)
    const provider = safeString(selection?.provider)
    const model = safeString(selection?.model)
    // 老版 DSH 的 agent 上没有 model：读取抛错，回退到本窗口保存的模型设置。
    // 局限：用户没设过模型、或模型由 preset 决定时，老版上仍显示 `--`（宿主没有别处可读当前模型）。
    return provider && model ? { provider, model } : state.settings.model
  }

  function displayEffort(): string | null {
    if (state.active === null) return state.settings.effort
    const selection = safe(() => state.active!.agent.model.current(), null)
    // 同 displayRoute：老版 DSH 读不到 agent.model 时回退到本窗口保存的 effort。
    return safeString(selection?.reasoningEffort) ?? state.settings.effort
  }

  function displayPermission(): string | null {
    if (state.active === null) return state.settings.permission
    const value = safe(() => ctx.permissionPresets.current(state.active!.agent.session), undefined)
    return safeString(value)
  }

  function displayCwd(): string | null {
    if (state.active === null) return state.cwd
    const session = state.active.agent.session
    return safeString(safe(() => session.header.cwd, null))
      ?? safeString(safe(() => ctx.workingDirectory?.get?.(session), null))
      ?? state.cwd
  }

  function isRunning(): boolean {
    if (state.active === null) return false
    // gate 用：状态读取失败按 running 保守处理。
    return safe(() => state.active!.agent.status === 'running', true)
  }

  /** /pending 门禁（commands-and-config `/pending`）：保守方向与 isRunning 相反——读不到就拒绝；
   * 宿主缺 turnBoundaryOf 时调用抛 TypeError，同样落回 false。 */
  function inTurn(): boolean {
    if (state.active === null) return false
    const agent = state.active.agent
    return safe(() => {
      if (agent.status !== 'running') return false
      const boundary = ctx.agents.turnBoundaryOf(agent.session)
      return boundary !== undefined && boundary.openTurnStartSeq !== null
    }, false)
  }

  /** 探测 /pending 依赖的宿主投影是否存在；只看方法在不在，不读会话状态。 */
  function pendingSupported(): boolean {
    return typeof ctx.agents?.turnBoundaryOf === 'function'
  }

  /** create/resume 的 live fallback：宿主校验不支持/失败时本次省略 effort。 */
  async function effectiveEffort(route: ModelRoute | null, preferred: string | null): Promise<string | undefined> {
    if (!route || !preferred) return undefined
    try {
      await ctx.llm.resolveCallConfig({
        provider: route.provider,
        model: route.model,
        reasoningEffort: preferred,
      })
      return preferred
    } catch (error_) {
      debug(`dsh-imi: effort "${preferred}" unavailable for ${route.provider}/${route.model}: ${reasonOf(error_)}`)
      return undefined
    }
  }

  async function buildAgentOptions(settings: Settings): Promise<Record<string, unknown>> {
    if (!settings.model) return {}
    const effort = await effectiveEffort(settings.model, settings.effort)
    return {
      provider: settings.model.provider,
      model: settings.model.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    }
  }

  /** Apply the persisted window settings; missing/invalid fields keep config defaults. */
  async function reloadWindow(): Promise<void> {
    let raw: WindowRaw
    try {
      raw = await prefs.readWindow()
    } catch (error_) {
      warn(`dsh-imi: read window preferences failed: ${reasonOf(error_)}`)
      return
    }
    display.applyPersisted(raw)
    if (validInterval(raw?.outputIntervalSec)) applyOutputInterval(raw.outputIntervalSec)
  }

  function applyOutputInterval(sec: number): void {
    state.outputIntervalSec = sec
    try {
      output.setOutputInterval?.(sec)
    } catch (error_) {
      warn(`dsh-imi: apply output interval failed: ${reasonOf(error_)}`)
    }
  }

  /** Serialize writes so a later snapshot cannot be overwritten by an earlier in-flight write. */
  function persistWindow(): Promise<void> {
    const value = { outputIntervalSec: state.outputIntervalSec, ...display.persisted() }
    windowWrite = windowWrite
      .then(() => prefs.writeWindow(value))
      .catch((error_: unknown) => {
        warn(`dsh-imi: write window preferences failed: ${reasonOf(error_)}`)
      })
    return windowWrite
  }

  async function init(): Promise<void> {
    state.cwd = startupCwd(startCwd)
    await reloadSettings()
    await reloadWindow()
    await presets?.reload?.()
    state.active = null
  }

  function statusFields(): StatusFields {
    if (state.active === null) {
      return {
        hasSession: false,
        cwd: displayCwd(),
        nextCwd: state.cwd,
        model: state.settings.model,
        effort: state.settings.effort,
        permission: state.settings.permission,
        running: false,
      }
    }
    return {
      hasSession: true,
      sessionId: safe(() => safeString(state.active!.agent.session.id), null),
      cwd: displayCwd(),
      model: displayRoute(),
      effort: displayEffort(),
      permission: displayPermission(),
      running: safe(() => state.active!.agent.status === 'running', null) as boolean,
    }
  }

  async function ensureSession(): Promise<Agent> {
    if (state.active !== null) return state.active.agent
    if (!state.settings.model) {
      warn('dsh-imi: no model route; cannot create session')
      throw new Error(CREATE_FAILED)
    }

    const presetOptions = presets === null || typeof presets.createOptions !== 'function'
      ? {}
      : await presets.createOptions()
    const createOptions = {
      sessionId: randomUUID(),
      meta: {
        cwd: state.cwd,
        ...(presetOptions.agentPreset ? { agentPreset: presetOptions.agentPreset } : {}),
      },
      agentOptions: await buildAgentOptions(state.settings),
      ...(presetOptions.setup ? { setup: presetOptions.setup } : {}),
    }

    let handle: AgentHandle
    try {
      handle = await ctx.agents.create(createOptions)
    } catch (error_) {
      warn(`dsh-imi: create session failed: ${reasonOf(error_)}`)
      state.active = null
      throw new Error(CREATE_FAILED)
    }

    const active: ActiveSession = {
      id: safe(() => safeString(handle.agent.id) ?? safeString(handle.agent.session?.id), null),
      handle,
      agent: handle.agent,
    }
    state.active = active

    if (state.settings.permission) {
      try {
        ctx.permissionPresets.set(active.agent.session, state.settings.permission)
      } catch (error_) {
        warn(`dsh-imi: seed permission failed: ${reasonOf(error_)}`)
      }
    }

    try {
      output.attachMainAgent(active.agent)
    } catch (error_) {
      warn(`dsh-imi: attach main agent failed: ${reasonOf(error_)}`)
      try { await handle.dispose?.() } catch (disposeError) {
        warn(`dsh-imi: dispose failed session failed: ${reasonOf(disposeError)}`)
      }
      state.active = null
      throw new Error(CREATE_FAILED)
    }

    if (active.id) await mru.touch(active.id).catch(() => {})
    return active.agent
  }

  function switchSyncSegment(agent: Agent): void {
    // lead reset-first：reset → 同步 cancel；本函数内不得出现 await。
    // reset 已清空台账并为每条未结算消息发出丢失提示，并解除 main agent；
    // cancel 同步 emit 的 discarded 因 agent 已不匹配而被忽略。
    output.resetOutputState()
    try {
      agent.cancel({ kind: 'user' })
    } catch (error_) {
      warn(`dsh-imi: cancel old session failed: ${reasonOf(error_)}`)
    }
  }

  async function disposeActive(active: ActiveSession): Promise<string | undefined> {
    try {
      await active.handle.dispose()
      return undefined
    } catch (error_) {
      warn(`dsh-imi: dispose old session failed: ${reasonOf(error_)}`)
      return WARN.DISPOSE_FAILED
    }
  }

  async function prepareNew(rawPath: string | undefined): Promise<SessionResult> {
    if (isRunning()) return running()

    const resolved = await resolveNewDirectory(rawPath, state.cwd, { home: dirs.home })
    if (!resolved.ok) return invalidDir(resolved.path)
    if (isRunning()) return running() // stat await 期间可能开始 turn；切换前再复核

    const warnings: string[] = []
    if (state.active !== null) {
      const active = state.active
      switchSyncSegment(active.agent)
      state.active = null
      const warning = await disposeActive(active)
      if (warning !== undefined) warnings.push(warning)
    }

    state.cwd = resolved.cwd
    await reloadSettings()
    await presets?.reload?.()
    return ok({
      cwd: state.cwd,
      ...(warnings.length === 0 ? {} : { warnings }),
    })
  }

  async function resume(rawTarget: string): Promise<SessionResult> {
    const target = typeof rawTarget === 'string' ? rawTarget.trim() : ''
    if (target === '') return usage()

    let id: string
    if (/^\+?\d+$/.test(target)) {
      let full: RecentSession[]
      try {
        full = await sortedSessions()
      } catch (error_) {
        warn(`dsh-imi: list sessions for resume failed: ${reasonOf(error_)}`)
        return precheckFailed(safeString(reasonOf(error_)) ?? '列表读取失败')
      }
      const index = Number(target)
      if (!Number.isSafeInteger(index) || index >= full.length) {
        return notFound(rawTarget)
      }
      id = full[index]!.id
    } else {
      id = target // 完整 id，不支持前缀
    }

    if (state.active !== null && state.active.id === id) return same(id)

    // 宿主元数据必须在 precheck 之前算好：precheck 通过后到同步 switch 段之间不得再 await。
    const agentOptions = await buildAgentOptions(state.settings)
    const presetOptions = presets === null || typeof presets.resumeOptions !== 'function'
      ? {}
      : await presets.resumeOptions(id)

    const probe = await precheckResumable(ctx.sessionPersistence as unknown as PersistenceLike, id, { logger: logger as Logger | undefined })
    if (probe.code === 'not-found') return notFound(rawTarget) // 文案要求原始 <参数>
    if (probe.code !== 'ok') return probe

    // precheck 通过后只做同步读取；第一动作必须是 reset → begin → cancel → end。
    const previousCwd = state.cwd
    const wasRunning = state.active !== null
      ? safe(() => state.active!.agent.status === 'running', false)
      : false
    const warnings: string[] = []

    if (state.active !== null) {
      const active = state.active
      switchSyncSegment(active.agent)
      state.active = null
      const warning = await disposeActive(active)
      if (warning !== undefined) warnings.push(warning)
    }

    let handle: AgentHandle
    try {
      handle = await ctx.agents.resume({
        resumeSessionId: id,
        agentOptions,
        ...(presetOptions.setup ? { setup: presetOptions.setup } : {}),
      })
    } catch (error_) {
      warn(`dsh-imi: resume "${id}" failed: ${reasonOf(error_)}`)
      return loadFailed(id, reasonOf(error_), wasRunning, warnings)
    }

    const targetCwd = safeString(safe(() => handle.agent.session.header.cwd, null))
      ?? safeString(safe(() => ctx.workingDirectory?.get?.(handle.agent.session), null))
      ?? previousCwd
    try {
      output.attachMainAgent(handle.agent)
    } catch (error_) {
      warn(`dsh-imi: attach resumed agent failed: ${reasonOf(error_)}`)
      try { await handle.dispose?.() } catch (disposeError) {
        warn(`dsh-imi: dispose resumed agent failed: ${reasonOf(disposeError)}`)
      }
      state.active = null
      state.cwd = previousCwd
      return loadFailed(id, CREATE_FAILED, wasRunning, warnings)
    }

    state.active = {
      id: safe(() => safeString(handle.agent.id) ?? safeString(handle.agent.session?.id), null),
      handle,
      agent: handle.agent,
    }
    state.cwd = targetCwd
    await mru.touch(id).catch(() => {})
    return ok({
      id,
      ...(warnings.length === 0 ? {} : { warnings }),
    })
  }

  /**
   * 全量排序（无窗口、无名称）：listSessions 与 resume 序号路径共用的全局坐标基座。
   * `list()` 抛错原样上抛由调用方映射；`mru.read()` 永不抛。
   */
  async function sortedSessions(): Promise<RecentSession[]> {
    const snapshots: import('../window/mru.js').MruSnapshot[] = await ctx.sessionPersistence.list()
    const stamps = await mru.read()
    return recentSessions(snapshots, stamps, state.active?.id)
  }

  /** 单行日志事件：current 行 live 快照优先（免持久化 IO），失败/其余行持久化读；
   *  null = 日志不可得（按缺失处理，走回退链）。 */
  async function eventsOfRow(row: RecentSession): Promise<readonly FamilyEvent[] | null> {
    if (row.current === true && state.active !== null) {
      try {
        return (await readLiveSource('sessions name')).events
      } catch (error_) {
        warn(`dsh-imi: live log for "${row.id}" name failed: ${reasonOf(error_)}`)
      }
    }
    try {
      return (await readPersistedSession(row.id)).events
    } catch (error_) {
      warn(`dsh-imi: read session "${row.id}" log for name failed: ${reasonOf(error_)}`)
      return null
    }
  }

  /** 单行名称：eventsOfRow → digestTitle → sessionName（cwd 目录名兜底）。 */
  async function nameOfRow(row: RecentSession): Promise<string> {
    const events = await eventsOfRow(row)
    return sessionName(events === null ? null : digestTitle(events), row.cwd)
  }

  /**
   * /sessions：全量排序 → 窗口裁剪（有交集时两端各自收拢到实际数量，空窗口保持为空，
   * 完全没有交集时回 out-of-range）→ 逐行名称消化。
   * 只对窗口内显示行读日志（默认 10 → 最多 10 次；`-1` 才读全部）；
   * `index` = 全局序号（从 0 起；窗口不改编号）。
   */
  async function listSessions(window: SessionsWindow): Promise<SessionResult> {
    let full: RecentSession[]
    try {
      full = await sortedSessions()
    } catch (error_) {
      warn(`dsh-imi: list sessions failed: ${reasonOf(error_)}`)
      return error(reasonOf(error_))
    }
    const range = clampRange(window.start, window.end, full.length)
    if (range === null) return outOfRange(full.length)
    const rows = full.slice(range.start, range.end + 1)
    const items: Array<{ index: number; id: string; cwd: string | null; name: string; current: boolean }> = []
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!
      items.push({
        index: range.start + i,
        id: row.id,
        cwd: row.cwd,
        name: await nameOfRow(row),
        current: row.current,
      })
    }
    return ok({ items })
  }

  async function presetList(): Promise<Array<{ id: string }>> {
    return presets === null || typeof presets.list !== 'function' ? [] : presets.list()
  }

  function presetCurrent(): string | null | undefined {
    return presets === null || typeof presets.current !== 'function'
      ? null
      : presets.current(state.active?.agent ?? null)
  }

  function presetAvailable(): boolean {
    return presets !== null && typeof presets.available === 'function' && presets.available() === true
  }

  async function setPreset(id: string): Promise<SessionResult> {
    if (presets === null || typeof presets.select !== 'function') return { code: 'unavailable' }
    return presets.select(state.active?.agent ?? null, id)
  }

  async function setModel(provider: string, model: string): Promise<SessionResult> {
    if (isRunning()) return running()
    try {
      await ctx.llm.resolveModelInfo(provider, model)
    } catch (error_) {
      return { code: 'invalid', reason: reasonOf(error_) }
    }
    if (isRunning()) return running()

    if (state.active !== null) {
      const preferred = displayEffort()
      const keep = await effectiveEffort({ provider, model }, preferred)
      if (isRunning()) return running()
      try {
        state.active.agent.model.select({
          provider,
          model,
          ...(keep ? { reasoningEffort: keep } : {}),
        })
      } catch (error_) {
        return { code: 'invalid', reason: reasonOf(error_) }
      }
    }

    state.settings.model = { provider, model }
    try { await prefs.writeModel(state.settings.model) } catch (error_) {
      warn(`dsh-imi: write model pref failed: ${reasonOf(error_)}`)
    }
    return ok({ provider, model })
  }

  async function setReasoning(effort: string): Promise<SessionResult> {
    const selection = state.active === null
      ? state.settings.model
      : safe(() => state.active!.agent.model.current(), null)
    const provider = safeString(selection?.provider)
    const model = safeString(selection?.model)
    if (!provider || !model) return { code: 'invalid', value: effort }

    try {
      await ctx.llm.resolveCallConfig({ provider, model, reasoningEffort: effort })
    } catch {
      return { code: 'invalid', value: effort }
    }

    if (state.active !== null) {
      try {
        state.active.agent.model.select({ provider, model, reasoningEffort: effort })
      } catch {
        return { code: 'invalid', value: effort }
      }
    }

    state.settings.effort = effort
    try { await prefs.writeEffort(effort) } catch (error_) {
      warn(`dsh-imi: write effort pref failed: ${reasonOf(error_)}`)
    }
    return ok({ effort })
  }

  async function setPermission(name: string): Promise<SessionResult> {
    try {
      ctx.permissionPresets.resolve(name)
    } catch {
      return { code: 'invalid', value: name }
    }
    if (state.active !== null) {
      try {
        ctx.permissionPresets.set(state.active.agent.session, name)
      } catch {
        return { code: 'invalid', value: name }
      }
    }
    state.settings.permission = name
    try { await prefs.writePermission(name) } catch (error_) {
      warn(`dsh-imi: write permission pref failed: ${reasonOf(error_)}`)
    }
    return ok({ name })
  }

  // ---------------------------------------------------------------- 会话家族 / rewind / fork / tree

  function currentSessionId(): string | null {
    if (state.active === null) return null
    return state.active.id ?? safeString(safe(() => state.active!.agent.session.id, null))
  }

  /** ctx.get('sessionData')（可选注入，与 /cua 的 configEditor 访问法相同）。 */
  function sessionDataOf(): SessionDataServiceView | undefined {
    const getter = (ctx as unknown as { get?: (name: string) => unknown }).get
    return safe(() => getter?.('sessionData') as SessionDataServiceView | undefined, undefined)
  }

  /**
   * 宿主分叉接口（DSH ≥ 0.2.3-alpha.4）：live readonlyView().fork + agents.createFromData +
   * sessionData.open 三者齐备。缺任一 → /rewind <n>、/tree、/fork 回 upgrade-required；
   * /rewind 列表与 /trees 渲染不做此探测（它们不依赖分叉接口）。
   * 注：sessionData.open 实际仅 /tree 需要——为「一次探测覆盖三条命令」而对 rewind/fork 有意收严；
   * 核心 array data 的 fork 方法存在但调用即抛 SESSION_DATA_SERVICE_UNAVAILABLE，typeof 探测
   * 挡不住它，真实 profile 里靠 sessionData 探测组合挡住（有意设计）。
   */
  function forkHostCapable(): boolean {
    if (state.active === null) return false
    return safe(() => {
      const session = state.active!.agent.session as unknown as { readonlyView?: () => unknown }
      const view = typeof session.readonlyView === 'function'
        ? session.readonlyView() as SessionDataView | undefined
        : undefined
      return typeof view?.fork === 'function'
        && typeof ctx.agents.createFromData === 'function'
        && typeof sessionDataOf()?.open === 'function'
    }, false)
  }

  /** live 源（含继承前缀）：readEvents()（非 deprecated 异步读）→ 缺失时 gated 回退
   *  snapshotEvents()（deprecated 例外：AGENTS.md 原则 4 的「运行时探测 + 老接口替代」，
   *  仅 DSH < 0.2.3-alpha.4 宿主可达；两版目标宿主都走新接口）+ readonlyView() 作 fork
   *  数据源。读取失败抛错由调用方映射。 */
  async function readLiveSource(label: string): Promise<{
    id: string
    events: FamilyEvent[]
    cut: number
    member: FamilyMember
    header: { agentPreset?: unknown } | undefined
    data: SessionDataView | undefined
  }> {
    if (state.active === null) throw new Error(`${label}: no active session`)
    const id = currentSessionId()
    if (id === null) throw new Error(`${label}: no active session`)
    const agent = state.active.agent
    const session = agent.session as unknown as {
      readEvents?: () => Promise<readonly unknown[]>
      snapshotEvents?: () => unknown
      readonlyView?: () => unknown
    }
    // 读取链：readEvents()（新接口）→ snapshotEvents()（deprecated 例外，gated）。
    const raw = typeof session.readEvents === 'function'
      ? await session.readEvents()
      : safe(() => session.snapshotEvents?.(), undefined)
    if (!Array.isArray(raw)) throw new Error(`${label}: live session log unavailable`)
    const events = toFamilyEvents(raw, `${label}: live log`)
    const header = agent.session.header
    const data = typeof session.readonlyView === 'function'
      ? session.readonlyView() as SessionDataView | undefined
      : undefined
    return {
      id,
      events,
      cut: liveCutOf(agent),
      member: {
        id,
        // cwd 沿用 displayCwd() 口径（header → workingDirectory → state.cwd 回退链）。
        cwd: displayCwd() ?? undefined,
        createdAt: header?.createdAt,
        parentSession: safeString(header?.parentSession) ?? undefined,
        origin: safeString(header?.origin) ?? undefined,
        delegationDepth: header?.delegationDepth,
        agentPreset: safeString(header?.agentPreset) ?? undefined,
      },
      header,
      data,
    }
  }

  function toFamilyEvents(events: readonly unknown[], label: string): FamilyEvent[] {
    const result: FamilyEvent[] = []
    for (const [index, event] of events.entries()) {
      const view = event as { type?: unknown; seq?: unknown; time?: unknown } | null | undefined
      if (view === null || view === undefined || typeof view.type !== 'string'
          || typeof view.seq !== 'number' || view.seq !== index
          || typeof view.time !== 'number' || !Number.isSafeInteger(view.time)) {
        throw new Error(`${label} violates the contiguous seq = index contract at ${index}`)
      }
      result.push(event as FamilyEvent)
    }
    return result
  }

  function liveCutOf(agent: Agent): number {
    const value = (agent.session as { inheritedEventCount?: unknown }).inheritedEventCount
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
  }

  /** 读一条持久化会话（open('read') → read → close）；失败抛错由调用方映射文案。
   *  /sessions 名称与旧宿主 /trees 渲染回退共用。 */
  async function readPersistedSession(id: string): Promise<{
    events: FamilyEvent[]
    cut: number
    member: FamilyMember
  }> {
    if (typeof ctx.sessionPersistence.open !== 'function') {
      throw new Error('session persistence has no read API')
    }
    const handle: SessionReadHandle = await ctx.sessionPersistence.open(id, 'read')
    try {
      const read = await handle.read()
      const events = toFamilyEvents(
        Array.isArray(read?.events) ? read.events : [],
        `session "${id}" log`,
      )
      const cut = typeof handle.inheritedEventCount === 'number'
        && Number.isSafeInteger(handle.inheritedEventCount) && handle.inheritedEventCount >= 0
        ? handle.inheritedEventCount
        : 0
      const header = handle.header ?? {}
      return {
        events,
        cut,
        member: {
          id,
          cwd: safeString(header.cwd) ?? undefined,
          createdAt: header.createdAt,
          parentSession: safeString(header.parentSession) ?? undefined,
          origin: safeString(header.origin) ?? undefined,
          delegationDepth: header.delegationDepth,
          agentPreset: safeString(header.agentPreset) ?? undefined,
        },
      }
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /** 家族成员一次打开：sessionData 可用 → open('read')，readEvents 喂 family 渲染、返回的
   *  data 留作 /tree 的 fork 源（渲染与 fork 共用一次打开，避免双读）；sessionData 缺失
   *  （旧宿主）→ readPersistedSession 回退（渲染够用；fork 已被 forkHostCapable 拦截）。
   *  open 的读开数据是 open 时的快照、不持句柄，无需 close。失败抛错由调用方映射。 */
  async function openMemberData(id: string): Promise<{
    events: FamilyEvent[]
    cut: number
    member: FamilyMember
    data: SessionDataView | undefined
  }> {
    const sessionData = sessionDataOf()
    if (sessionData !== undefined && typeof sessionData.open === 'function') {
      const data = await sessionData.open(id, { mode: 'read' }) as SessionDataView
      const raw = typeof data.readEvents === 'function' ? await data.readEvents() : undefined
      if (!Array.isArray(raw)) throw new Error(`session "${id}" log unavailable`)
      const header = data.header
      const cut = typeof data.inheritedEventCount === 'number'
        && Number.isSafeInteger(data.inheritedEventCount) && data.inheritedEventCount >= 0
        ? data.inheritedEventCount : 0
      return {
        events: toFamilyEvents(raw, `session "${id}" log`),
        cut,
        member: {
          id,
          cwd: safeString(header?.cwd) ?? undefined,
          createdAt: header?.createdAt,
          parentSession: safeString(header?.parentSession) ?? undefined,
          origin: safeString(header?.origin) ?? undefined,
          delegationDepth: header?.delegationDepth,
          agentPreset: safeString(header?.agentPreset) ?? undefined,
        },
        data,
      }
    }
    const loaded = await readPersistedSession(id)
    return { events: loaded.events, cut: loaded.cut, member: loaded.member, data: undefined }
  }

  interface FamilyLoad {
    currentId: string
    members: readonly FamilyMember[]
    memberOf: (id: string) => FamilyMember | undefined
    family: ReturnType<typeof computeFamily>
    eventsById: Map<string, FamilyEvent[]>
    cutById: Map<string, number>
    headerOf: (id: string) => { agentPreset?: unknown } | undefined
    /** fork 数据源（live readonlyView / sessionData.open；sessionData 缺失的回退路径无）。 */
    dataById: Map<string, SessionDataView | undefined>
  }

  /** 家族 + 全量日志。list 失败/读取失败抛错；家族超限时不读日志（ids 仍完整，
   *  调用方先查 family.tooLarge）。 */
  async function loadFamilyTree(live: Awaited<ReturnType<typeof readLiveSource>>): Promise<FamilyLoad> {
    const currentId = live.id

    let snapshots: import('../host.js').SessionSnapshot[] = []
    try {
      snapshots = await ctx.sessionPersistence.list()
    } catch (error_) {
      warn(`dsh-imi: list sessions for family failed: ${reasonOf(error_)}`)
      throw error_
    }

    const memberById = new Map<string, FamilyMember>()
    const remember = (member: FamilyMember): void => {
      if (member.id === '' || memberById.has(member.id)) return
      memberById.set(member.id, member)
    }
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const header = snapshot?.header
      const id = safeString(header?.id)
      if (id === null) continue
      remember({
        id,
        cwd: safeString(header?.cwd) ?? undefined,
        createdAt: header?.createdAt,
        parentSession: safeString(header?.parentSession) ?? undefined,
        origin: safeString(header?.origin) ?? undefined,
        delegationDepth: header?.delegationDepth,
        agentPreset: safeString(header?.agentPreset) ?? undefined,
      })
    }
    // 当前会话可能未物化（jsonl 首次 append 才落盘）：overlay live header。
    remember(live.member)

    const family = computeFamily([...memberById.values()], currentId)
    const eventsById = new Map<string, FamilyEvent[]>()
    const cutById = new Map<string, number>()
    const headers = new Map<string, { agentPreset?: unknown } | undefined>()
    const dataById = new Map<string, SessionDataView | undefined>()
    eventsById.set(currentId, live.events)
    cutById.set(currentId, live.cut)
    headers.set(currentId, live.header)
    dataById.set(currentId, live.data)
    if (!family.tooLarge) {
      for (const id of family.ids) {
        if (id === currentId) continue
        const loaded = await openMemberData(id)
        eventsById.set(id, loaded.events)
        cutById.set(id, loaded.cut)
        headers.set(id, loaded.member)
        dataById.set(id, loaded.data)
        remember(loaded.member)
      }
    }
    return {
      currentId,
      members: [...memberById.values()],
      memberOf: id => memberById.get(id),
      family,
      eventsById,
      cutById,
      headerOf: id => headers.get(id),
      dataById,
    }
  }

  /** 当前会话 live 路由（effectiveEffort 校验；取不到回退 settings 由调用方处理）。 */
  async function liveRouteOptions(): Promise<{ provider: string; model: string; reasoningEffort?: string } | null> {
    if (state.active === null) return null
    const selection = safe(() => state.active!.agent.model.current(), null)
    const provider = safeString(selection?.provider)
    const model = safeString(selection?.model)
    if (provider === null || model === null) return null
    const effort = await effectiveEffort({ provider, model }, safeString(selection?.reasoningEffort))
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  }

  /** 来源会话记录的 preset → 新分支的 create options。 */
  async function presetOptionsFor(recorded: string | undefined): Promise<{
    agentPreset?: unknown
    setup?: unknown
  }> {
    if (presets === null || typeof presets.seededCreateOptions !== 'function') return {}
    try {
      return await presets.seededCreateOptions(recorded)
    } catch (error_) {
      warn(`dsh-imi: seeded preset options failed: ${reasonOf(error_)}`)
      return {}
    }
  }

  /**
   * 新分支的宿主两层调用（rewind/tree/fork 共用）：data.fork（resolve 即写存储）→
   * createFromData（mode:'create' 统一两版；0.4 忽略但接受）。失败抛错由调用方映射
   * create-failed——两步失败窗口（孤儿子会话）按需求接受，不做清理。
   */
  async function createChildViaFork(args: {
    source: SessionDataView
    childId: string
    at: number
    meta: { parentSession: string; agentPreset?: string }
    agentOptions: Record<string, unknown>
    setup?: (agentCtx: unknown, agentView: unknown) => Promise<void> | void
  }): Promise<AgentHandle> {
    const child = await args.source.fork!(args.childId, { at: args.at, meta: { ...args.meta } })
    return await ctx.agents.createFromData!(child, {
      mode: 'create',
      agentOptions: args.agentOptions,
      ...(args.setup !== undefined ? { setup: args.setup } : {}),
    })
  }

  /**
   * rewind/tree 的执行序（与 /resume 的差别：create 前置）：路由/preset → 复核 running →
   * 宿主 fork + createFromData（失败保留旧会话，需求红线）→ 同步切换段（reset → cancel →
   * 释放）→ attach 新 → cwd/mru。旧会话 dispose 失败仅 warn：切换已发生，成功回执照发
   * （对 resume 的 warnings→ERROR 约定的有意偏离——报错会与可见状态自相矛盾）。
   */
  async function executeBranchCreate(args: {
    source: { id: string; data: SessionDataView }
    at: number
    sourceCwd: string
    presetId: string | undefined
    receipt: 'message' | 'reply'
    restoreText: string | undefined
  }): Promise<SessionResult> {
    const route = await liveRouteOptions()
    const agentOptions = route !== null ? route : await buildAgentOptions(state.settings)
    if (isRunning()) return running()
    const presetOptions = await presetOptionsFor(args.presetId)
    if (isRunning()) return running()
    const presetSetup = typeof presetOptions.setup === 'function'
      ? presetOptions.setup as (agentCtx: unknown, agent: unknown) => Promise<void> | void
      : undefined

    const childId = randomUUID()
    const setup = async (agentCtx: unknown, agentView: unknown): Promise<void> => {
      const agent = agentView as Agent
      // 1) 钉当前会话的模型路由：继承前缀里的 model 记录可能早于切口。
      if (route !== null) {
        try {
          agent.model.select(route)
        } catch (error_) {
          warn(`dsh-imi: re-pin route on branch failed: ${reasonOf(error_)}`)
        }
      }
      // 2) rewind 语义：清掉继承 inbox fold 恢复的 pending 输入（/fork 不走这里）。
      try {
        ;(agent as { inbox?: { clear?: () => void } }).inbox?.clear?.()
      } catch (error_) {
        warn(`dsh-imi: clear branch inbox failed: ${reasonOf(error_)}`)
      }
      // 3) 挂来源会话的 preset。
      if (presetSetup !== undefined) await presetSetup(agentCtx, agentView)
    }

    let handle: AgentHandle
    try {
      handle = await createChildViaFork({
        source: args.source.data,
        childId,
        at: args.at,
        meta: {
          parentSession: args.source.id,
          ...(presetOptions.agentPreset !== undefined ? { agentPreset: presetOptions.agentPreset as string } : {}),
        },
        agentOptions,
        setup,
      })
    } catch (error_) {
      warn(`dsh-imi: create branch session failed: ${reasonOf(error_)}`)
      return createFailed(reasonOf(error_))
    }

    const active = state.active
    if (active !== null) {
      switchSyncSegment(active.agent)
      state.active = null
      await disposeActive(active)
    }

    try {
      output.attachMainAgent(handle.agent)
    } catch (error_) {
      warn(`dsh-imi: attach branch agent failed: ${reasonOf(error_)}`)
      try {
        await handle.dispose?.()
      } catch (disposeError) {
        warn(`dsh-imi: dispose branch agent failed: ${reasonOf(disposeError)}`)
      }
      state.active = null
      return createFailed(reasonOf(error_))
    }

    // 新分支应用窗口 permissionPreset（同新会话创建；/fork 不设——副本未激活）。
    if (state.settings.permission) {
      try {
        ctx.permissionPresets.set(handle.agent.session, state.settings.permission)
      } catch (error_) {
        warn(`dsh-imi: seed permission failed: ${reasonOf(error_)}`)
      }
    }

    const newId = safe(() => safeString(handle.agent.id) ?? safeString(handle.agent.session?.id), null) ?? childId
    state.active = { id: newId, handle, agent: handle.agent }
    state.cwd = safeString(safe(() => handle.agent.session.header.cwd, null)) ?? args.sourceCwd
    await mru.touch(newId).catch(() => {})
    return ok({
      id: newId,
      receipt: args.receipt,
      ...(args.restoreText !== undefined ? { restoreText: args.restoreText } : {}),
    })
  }

  async function listRewind(): Promise<SessionResult> {
    if (state.active === null) return noSession()
    let live: Awaited<ReturnType<typeof readLiveSource>>
    try {
      live = await readLiveSource('listRewind')
    } catch (error_) {
      warn(`dsh-imi: read live log failed: ${reasonOf(error_)}`)
      return error(reasonOf(error_))
    }
    const { items, more } = rewindCandidates(live.events)
    return ok({ items: items.map(item => item.preview), more })
  }

  async function rewind(index: number): Promise<SessionResult> {
    if (state.active === null) return noSession()
    if (!forkHostCapable()) return upgradeRequired()
    if (!Number.isSafeInteger(index) || index < 0) return notFound(String(index))
    if (isRunning()) return running()
    const sourceId = currentSessionId()
    if (sourceId === null) return createFailed(CREATE_FAILED)
    let live: Awaited<ReturnType<typeof readLiveSource>>
    try {
      live = await readLiveSource('rewind')
    } catch (error_) {
      warn(`dsh-imi: read live log failed: ${reasonOf(error_)}`)
      return createFailed(reasonOf(error_))
    }
    const { items } = rewindCandidates(live.events)
    const candidate = items[index]
    if (candidate === undefined) return notFound(String(index))
    if (live.data === undefined) return createFailed(CREATE_FAILED) // forkHostCapable 后不可达；防御
    const at = userCutAt(live.events, candidate.seq)
    if (at < 0) return firstMessage() // 预过滤后不可达；防御保留
    return executeBranchCreate({
      source: { id: sourceId, data: live.data },
      at,
      sourceCwd: displayCwd() ?? state.cwd,
      presetId: recordedPresetOf(live.header, live.events),
      receipt: 'message',
      restoreText: candidate.fullText !== '' ? candidate.fullText : undefined,
    })
  }

  async function forkSession(): Promise<SessionResult> {
    if (state.active === null) return noSession()
    if (!forkHostCapable()) return upgradeRequired()
    if (isRunning()) return running()
    const sourceId = currentSessionId()
    if (sourceId === null) return createFailed(CREATE_FAILED)
    let live: Awaited<ReturnType<typeof readLiveSource>>
    try {
      live = await readLiveSource('fork')
    } catch (error_) {
      warn(`dsh-imi: read live log failed: ${reasonOf(error_)}`)
      return createFailed(reasonOf(error_))
    }
    const route = await liveRouteOptions()
    const agentOptions = route !== null ? route : await buildAgentOptions(state.settings)
    if (isRunning()) return running()
    const presetOptions = await presetOptionsFor(recordedPresetOf(live.header, live.events))
    if (isRunning()) return running()
    const presetSetup = typeof presetOptions.setup === 'function'
      ? presetOptions.setup as (agentCtx: unknown, agent: unknown) => Promise<void> | void
      : undefined
    // 快照语义：整条日志末事件为 at（空日志 → -1 → 宿主 fork 抛 INVALID_BOUNDARY → 分叉失败）；
    // setup 只挂 preset（不清 inbox——副本保留待领取输入；不重钉路由——整条日志已复制）。
    if (live.data === undefined) return createFailed(CREATE_FAILED) // forkHostCapable 后不可达；防御
    const childId = randomUUID()
    let handle: AgentHandle
    try {
      handle = await createChildViaFork({
        source: live.data,
        childId,
        at: live.events.length - 1,
        meta: {
          parentSession: sourceId,
          ...(presetOptions.agentPreset !== undefined ? { agentPreset: presetOptions.agentPreset as string } : {}),
        },
        agentOptions,
        ...(presetSetup !== undefined ? { setup: presetSetup } : {}),
      })
    } catch (error_) {
      warn(`dsh-imi: fork session failed: ${reasonOf(error_)}`)
      return createFailed(reasonOf(error_))
    }
    // 立即释放句柄，会话留存持久化；不切换前台、不动 cwd、不 touch MRU
    // （副本从未被使用，createdAt 排序已让它出现在 /sessions 顶部附近）。
    try {
      await handle.dispose()
    } catch (error_) {
      warn(`dsh-imi: dispose fork copy failed: ${reasonOf(error_)}`)
    }
    return ok({ id: childId })
  }

  async function treeList(): Promise<SessionResult> {
    if (state.active === null) return noSession()
    let live: Awaited<ReturnType<typeof readLiveSource>>
    try {
      live = await readLiveSource('treeList')
    } catch (error_) {
      warn(`dsh-imi: read live log failed: ${reasonOf(error_)}`)
      return error(reasonOf(error_))
    }
    let load: FamilyLoad
    try {
      load = await loadFamilyTree(live)
    } catch (error_) {
      warn(`dsh-imi: load family tree failed: ${reasonOf(error_)}`)
      return error(reasonOf(error_))
    }
    if (load.family.tooLarge) return familyTooLarge(load.family.count)
    const model = buildTreeOf(load)
    return ok({ tree: model })
  }

  function buildTreeOf(load: FamilyLoad): TreeModel {
    return buildTree({
      family: load.family,
      memberOf: load.memberOf,
      eventsOf: id => load.eventsById.get(id) ?? [],
      cutOf: id => load.cutById.get(id) ?? 0,
      currentId: load.currentId,
    })
  }

  async function treeRewind(lineNo: number): Promise<SessionResult> {
    if (state.active === null) return noSession()
    if (!forkHostCapable()) return upgradeRequired()
    if (!Number.isSafeInteger(lineNo) || lineNo < 0) return notFound(String(lineNo))
    if (isRunning()) return running()
    let live: Awaited<ReturnType<typeof readLiveSource>>
    try {
      live = await readLiveSource('treeRewind')
    } catch (error_) {
      warn(`dsh-imi: read live log failed: ${reasonOf(error_)}`)
      return createFailed(reasonOf(error_))
    }
    let load: FamilyLoad
    try {
      load = await loadFamilyTree(live)
    } catch (error_) {
      warn(`dsh-imi: load family tree failed: ${reasonOf(error_)}`)
      return createFailed(reasonOf(error_))
    }
    // 家族超限：不拦截命令，但行号来源不可用 → 寻址失败。
    if (load.family.tooLarge) return notFound(String(lineNo))
    const model = buildTreeOf(load)
    const row = model.rows[lineNo]
    if (row === undefined || row.line !== lineNo) return notFound(String(lineNo))
    const sourceEvents = load.eventsById.get(row.session)
    const sourceData = load.dataById.get(row.session)
    if (sourceEvents === undefined || sourceData === undefined) return createFailed(CREATE_FAILED)
    const at = row.kind === 'u'
      ? userCutAt(sourceEvents, row.seq)
      : assistantCutAt(sourceEvents, row.seq)
    if (at < 0) return firstMessage()
    const sourceCwd = row.session === load.currentId
      ? displayCwd() ?? state.cwd
      : safeString(load.memberOf(row.session)?.cwd) ?? state.cwd
    return executeBranchCreate({
      source: { id: row.session, data: sourceData },
      at,
      sourceCwd,
      presetId: recordedPresetOf(load.headerOf(row.session), sourceEvents),
      receipt: row.kind === 'u' ? 'message' : 'reply',
      restoreText: row.kind === 'u' && row.fullText !== '' ? row.fullText : undefined,
    })
  }

  async function release(): Promise<void> {
    if (state.active === null) return
    const active = state.active
    state.active = null
    try {
      active.agent.cancel({ kind: 'user' })
    } catch (error_) {
      warn(`dsh-imi: cancel on release failed: ${reasonOf(error_)}`)
    }
    try {
      await active.handle.dispose()
    } catch (error_) {
      warn(`dsh-imi: dispose on release failed: ${reasonOf(error_)}`)
    }
  }

  return {
    init,
    statusFields,
    currentAgent: () => state.active?.agent ?? null,
    isRunning,
    inTurn,
    pendingSupported,
    ensureSession,
    prepareNew,
    resume,
    listSessions,
    presetList,
    presetCurrent,
    presetAvailable,
    setPreset,
    setModel,
    setReasoning,
    setPermission,
    async setOutputInterval(sec: number) {
      applyOutputInterval(sec)
      await persistWindow()
    },
    prefsSnapshot: (): RenderPrefs => display.snapshot(),
    async setShowTools(pattern: RegExp, maxArgLines: number) {
      display.setShowTools(pattern, maxArgLines)
      await persistWindow()
    },
    async setShowToolsResult(pattern: RegExp, maxResultLines: number) {
      display.setShowToolsResult(pattern, maxResultLines)
      await persistWindow()
    },
    async setShowThinking(enabled: boolean, maxLines: number, maxWidth: number) {
      display.setShowThinking(enabled, maxLines, maxWidth)
      await persistWindow()
    },
    async setShowCompactSummary(maxLines: number) {
      display.setShowCompactSummary(maxLines)
      await persistWindow()
    },
    async setShowSubagentResult(on: unknown) {
      display.setShowSubagentResult(on)
      await persistWindow()
    },
    listRewind,
    rewind,
    forkSession,
    treeList,
    treeRewind,
    release,
  }
}
