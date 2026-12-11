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
  running, same, usage, WARN,
  type SessionResult,
} from './results.js'
import { precheckResumable, type PersistenceLike } from './precheck.js'
import type { CoreEvent } from '../events/queue.js'
import type { Agent, AgentHandle, HostContext, Logger, ModelSelection } from '../host.js'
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

export interface SessionController {
  init(): Promise<void>
  statusFields(): StatusFields
  currentAgent(): Agent | null
  isRunning(): boolean
  ensureSession(): Promise<Agent>
  prepareNew(rawPath: string | undefined): Promise<SessionResult>
  resume(rawTarget: string): Promise<SessionResult>
  listSessions(): Promise<SessionResult>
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
  setShowThinking(enabled: boolean, maxLines: number): Promise<void>
  setShowCompact(on: unknown): Promise<void>
  setShowSubagentResult(on: unknown): Promise<void>
  release(): Promise<void>
}

/**
 * @param deps.ctx - 注入 agents/sessionPersistence/permissionPresets/llm/
 *   agentDefaultModel/workingDirectory/logger 的宿主 ctx。
 * @param [deps.config] - 核心配置（provider/model/... 展示与默认路由）
 * @param deps.output - 冻结 output machine 接口 {resetOutputState,attachMainAgent}
 *   （丢弃括号走 pushEvent marker，M4）
 * @param deps.pushEvent - 事件队列入队（marker 生产者，M4）
 * @param [deps.presets] - preset controller（optional；无名册时省略）
 * @param [deps.dirs] - 测试注入（prefsDir/mruFile/startCwd/home）
 * @param [deps.now] - MRU 时间注入（测试）
 */
export function createSessionController(
  {
    ctx,
    config = {},
    output,
    pushEvent,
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
    pushEvent: (event: CoreEvent) => void
    presets?: PresetControllerLike | null
    dirs?: SessionControllerDirs
    now?: () => number
  } = {} as never,
): SessionController {
  if (!ctx || typeof ctx !== 'object') throw new Error('createSessionController: missing ctx')
  if (!output || typeof output !== 'object') throw new Error('createSessionController: missing output')
  if (typeof pushEvent !== 'function') throw new Error('createSessionController: missing pushEvent')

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
    return provider && model ? { provider, model } : null
  }

  function displayEffort(): string | null {
    if (state.active === null) return state.settings.effort
    const selection = safe(() => state.active!.agent.model.current(), null)
    return safeString(selection?.reasoningEffort)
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
    // lead reset-first：reset → Begin marker → 同步 cancel → End marker；本函数内不得出现 await。
    // 丢弃括号走 marker 事件（flow §7）：宿主同步 emit 的 discarded 按入队序
    // 落在括号内，消费端合并为一条 DISCARD_TEXT。
    output.resetOutputState()
    pushEvent({ type: 'marker', marker: 'BeginLoss' })
    try {
      agent.cancel({ kind: 'user' })
    } catch (error_) {
      warn(`dsh-imi: cancel old session failed: ${reasonOf(error_)}`)
    } finally {
      pushEvent({ type: 'marker', marker: 'EndLoss' })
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
    if (/^\d+$/.test(target)) {
      const listed = await listSessions()
      if (listed.code !== 'ok') {
        return precheckFailed(safeString((listed as { reason?: unknown }).reason) ?? '列表读取失败')
      }
      const index = Number(target)
      const items = (listed as { items?: RecentSession[] }).items ?? []
      if (!Number.isSafeInteger(index) || index < 1 || index > items.length) {
        return notFound(rawTarget)
      }
      id = items[index - 1]!.id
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

  async function listSessions(): Promise<SessionResult> {
    let snapshots: import('../window/mru.js').MruSnapshot[]
    try {
      snapshots = await ctx.sessionPersistence.list()
    } catch (error_) {
      warn(`dsh-imi: list sessions failed: ${reasonOf(error_)}`)
      return error(reasonOf(error_))
    }
    try {
      const stamps = await mru.read()
      return ok({ items: recentSessions(snapshots, stamps, state.active?.id) })
    } catch (error_) {
      warn(`dsh-imi: format sessions failed: ${reasonOf(error_)}`)
      return error(reasonOf(error_))
    }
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

  async function release(): Promise<void> {
    if (state.active === null) return
    const active = state.active
    state.active = null
    // 丢弃括号走 marker 事件；queue 已 close 时 marker 为 no-op（与旧「output
    // 可能已 close」的容错语义等价）。
    pushEvent({ type: 'marker', marker: 'BeginLoss' })
    try {
      active.agent.cancel({ kind: 'user' })
    } catch (error_) {
      warn(`dsh-imi: cancel on release failed: ${reasonOf(error_)}`)
    } finally {
      pushEvent({ type: 'marker', marker: 'EndLoss' })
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
    async setShowThinking(enabled: boolean, maxLines: number) {
      display.setShowThinking(enabled, maxLines)
      await persistWindow()
    },
    async setShowCompact(on: unknown) {
      display.setShowCompact(on)
      await persistWindow()
    },
    async setShowSubagentResult(on: unknown) {
      display.setShowSubagentResult(on)
      await persistWindow()
    },
    release,
  }
}
