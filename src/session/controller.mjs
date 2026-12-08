// 窗口/会话 controller：settings 与 active 会话事实分离，管理 create/new/resume/list/
// status/settings/release。零 DSH import；DSH 能力全部经 ctx 注入。

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { startupCwd, resolveNewDirectory } from '../window/cwd.mjs'
import { PrefsStore, resolveSettings } from '../window/prefs.mjs'
import { MruStore, recentSessions, mruPath } from '../window/mru.mjs'
import { createDisplayPrefs } from '../window/display-prefs.mjs'
import {
  error, invalidDir, loadFailed, notFound, ok, precheckFailed,
  running, same, usage, WARN,
} from './results.mjs'
import { precheckResumable } from './precheck.mjs'

const CREATE_FAILED = '会话不可用'

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function safe(read, fallback) {
  try {
    return read()
  } catch {
    return fallback
  }
}

function safeString(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * @param {object} deps
 * @param {object} deps.ctx - 注入 agents/sessionPersistence/permissionPresets/llm/
 *   agentDefaultModel/workingDirectory/logger 的宿主 ctx。
 * @param {object} [deps.config] - {provider?,model?,reasoningEffort?,permissionPreset?,argsLineWidth?,toolResultsLineWidth?,textResultsLineWidth?,separator?,markdown?}
 * @param {object} deps.output - 冻结 output machine 接口
 *   {resetOutputState,beginInputLossBatch,endInputLossBatch,attachMainAgent}
 * @param {object|null} [deps.presets] - preset controller（optional；无名册时省略）
 * @param {{prefsDir?:string,mruFile?:string,startCwd?:string,home?:string}} [deps.dirs]
 * @param {() => number} [deps.now] - MRU 时间注入（测试）
 * @returns {object} controller（design §3）
 */
export function createSessionController({ ctx, config = {}, output, presets = null, dirs = {}, now } = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('createSessionController: missing ctx')
  if (!output || typeof output !== 'object') throw new Error('createSessionController: missing output')

  const logger = ctx.logger ?? {}
  const warn = message => safe(() => logger.warn?.(message), undefined)
  const debug = message => safe(() => logger.debug?.(message), undefined)

  const prefsDir = dirs.prefsDir ?? join(homedir(), '.dsh-imi')
  const startCwd = dirs.startCwd ?? process.cwd()
  const prefs = new PrefsStore(prefsDir, { logger })
  const mru = new MruStore(dirs.mruFile ?? mruPath(prefsDir), { now, logger })
  const display = createDisplayPrefs(config)

  const state = {
    cwd: '',
    settings: { model: null, effort: null, permission: null },
    active: null, // { id, handle, agent }
  }

  function dshDefaults() {
    return {
      selection: safe(() => ctx.agentDefaultModel?.currentSelection?.(), undefined),
      presetNames: safe(() => ctx.permissionPresets?.names, undefined),
      permissionPreset: safe(() => ctx.permissionPresets?.defaultPreset, undefined),
    }
  }

  async function reloadSettings() {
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

  function displayRoute() {
    if (state.active === null) return state.settings.model
    const selection = safe(() => state.active.agent.model.current(), null)
    const provider = safeString(selection?.provider)
    const model = safeString(selection?.model)
    return provider && model ? { provider, model } : null
  }

  function displayEffort() {
    if (state.active === null) return state.settings.effort
    const selection = safe(() => state.active.agent.model.current(), null)
    return safeString(selection?.reasoningEffort)
  }

  function displayPermission() {
    if (state.active === null) return state.settings.permission
    const value = safe(() => ctx.permissionPresets.current(state.active.agent.session), undefined)
    return safeString(value)
  }

  function displayCwd() {
    if (state.active === null) return state.cwd
    const session = state.active.agent.session
    return safeString(safe(() => session.header.cwd, null))
      ?? safeString(safe(() => ctx.workingDirectory?.get?.(session), null))
      ?? state.cwd
  }

  function isRunning() {
    if (state.active === null) return false
    // gate 用：状态读取失败按 running 保守处理。
    return safe(() => state.active.agent.status === 'running', true)
  }

  /** create/resume 的 live fallback：宿主校验不支持/失败时本次省略 effort。 */
  async function effectiveEffort(route, preferred) {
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

  async function buildAgentOptions(settings) {
    if (!settings.model) return {}
    const effort = await effectiveEffort(settings.model, settings.effort)
    return {
      provider: settings.model.provider,
      model: settings.model.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    }
  }

  async function init() {
    state.cwd = startupCwd(startCwd)
    await reloadSettings()
    await presets?.reload?.()
    state.active = null
  }

  function statusFields() {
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
      sessionId: safe(() => safeString(state.active.agent.session.id), null),
      cwd: displayCwd(),
      model: displayRoute(),
      effort: displayEffort(),
      permission: displayPermission(),
      running: safe(() => state.active.agent.status === 'running', null),
    }
  }

  async function ensureSession() {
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

    let handle
    try {
      handle = await ctx.agents.create(createOptions)
    } catch (error_) {
      warn(`dsh-imi: create session failed: ${reasonOf(error_)}`)
      state.active = null
      throw new Error(CREATE_FAILED)
    }

    const active = {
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

  function switchSyncSegment(agent) {
    // lead reset-first：reset → begin → 同步 cancel → end；本函数内不得出现 await。
    output.resetOutputState()
    output.beginInputLossBatch()
    try {
      agent.cancel({ kind: 'user' })
    } catch (error_) {
      warn(`dsh-imi: cancel old session failed: ${reasonOf(error_)}`)
    } finally {
      try { output.endInputLossBatch() } catch (error_) {
        warn(`dsh-imi: end input loss batch failed: ${reasonOf(error_)}`)
      }
    }
  }

  async function disposeActive(active) {
    try {
      await active.handle.dispose()
      return undefined
    } catch (error_) {
      warn(`dsh-imi: dispose old session failed: ${reasonOf(error_)}`)
      return WARN.DISPOSE_FAILED
    }
  }

  async function prepareNew(rawPath) {
    if (isRunning()) return running()

    const resolved = await resolveNewDirectory(rawPath, state.cwd, { home: dirs.home })
    if (!resolved.ok) return invalidDir(resolved.path)
    if (isRunning()) return running() // stat await 期间可能开始 turn；切换前再复核

    const warnings = []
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

  async function resume(rawTarget) {
    const target = typeof rawTarget === 'string' ? rawTarget.trim() : ''
    if (target === '') return usage()

    let id
    if (/^\d+$/.test(target)) {
      const listed = await listSessions()
      if (listed.code !== 'ok') {
        return precheckFailed(safeString(listed.reason) ?? '列表读取失败')
      }
      const index = Number(target)
      if (!Number.isSafeInteger(index) || index < 1 || index > listed.items.length) {
        return notFound(rawTarget)
      }
      id = listed.items[index - 1].id
    } else {
      id = target // 完整 id，不支持前缀
    }

    if (state.active !== null && state.active.id === id) return same(id)

    // 宿主元数据必须在 precheck 之前算好：precheck 通过后到同步 switch 段之间不得再 await。
    const agentOptions = await buildAgentOptions(state.settings)
    const presetOptions = presets === null || typeof presets.resumeOptions !== 'function'
      ? {}
      : await presets.resumeOptions(id)

    const probe = await precheckResumable(ctx.sessionPersistence, id, { logger })
    if (probe.code === 'not-found') return notFound(rawTarget) // 文案要求原始 <参数>
    if (probe.code !== 'ok') return probe

    // precheck 通过后只做同步读取；第一动作必须是 reset → begin → cancel → end。
    const previousCwd = state.cwd
    const wasRunning = state.active !== null
      ? safe(() => state.active.agent.status === 'running', false)
      : false
    const warnings = []

    if (state.active !== null) {
      const active = state.active
      switchSyncSegment(active.agent)
      state.active = null
      const warning = await disposeActive(active)
      if (warning !== undefined) warnings.push(warning)
    }

    let handle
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

  async function listSessions() {
    let snapshots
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

  async function presetList() {
    return presets === null || typeof presets.list !== 'function' ? [] : presets.list()
  }

  function presetCurrent() {
    return presets === null || typeof presets.current !== 'function'
      ? null
      : presets.current(state.active?.agent ?? null)
  }

  function presetAvailable() {
    return presets !== null && typeof presets.available === 'function' && presets.available() === true
  }

  async function setPreset(id) {
    if (presets === null || typeof presets.select !== 'function') return { code: 'unavailable' }
    return presets.select(state.active?.agent ?? null, id)
  }

  async function setModel(provider, model) {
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

  async function setReasoning(effort) {
    const selection = state.active === null
      ? state.settings.model
      : safe(() => state.active.agent.model.current(), null)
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

  async function setPermission(name) {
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

  async function release() {
    if (state.active === null) return
    const active = state.active
    state.active = null
    try { output.beginInputLossBatch() } catch { /* output 可能已 close */ }
    try {
      active.agent.cancel({ kind: 'user' })
    } catch (error_) {
      warn(`dsh-imi: cancel on release failed: ${reasonOf(error_)}`)
    } finally {
      try { output.endInputLossBatch() } catch { /* ignored */ }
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
    prefsSnapshot: display.snapshot,
    setShowTools: display.setShowTools,
    setShowToolsResult: display.setShowToolsResult,
    setShowThinking: display.setShowThinking,
    setShowCompact: display.setShowCompact,
    setShowSubagentResult: display.setShowSubagentResult,
    release,
  }
}

