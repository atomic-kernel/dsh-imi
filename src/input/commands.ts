// 20 条核心命令：gate、参数、session 结果码→文案（design §7、§11、§12）。
// 命令不产生 agent user message；回复一律走 reply（sendRealtime，不 await）。

import { COMMANDS } from './command-catalog.js'
import { runEsc } from './esc.js'
import { isUserInvocable, renderSkills, skillView } from './skills.js'
import { parseOutputInterval, parseShowRule, parseShowThinking } from './slash.js'
import * as T from './texts.js'

const COMPACTION_GATED = new Set(['new', 'resume', 'goal', 'preset'])
const RUNNING_GATED = new Set(['new', 'model', 'preset'])

const hasWarnings = (res: unknown): boolean => Array.isArray((res as { warnings?: unknown[] } | null | undefined)?.warnings) && ((res as { warnings: unknown[] }).warnings.length > 0)

/**
 * @param {{ctx:object, session:object, output:object, compact:object,
 *   presentation:{formatCtx:Function}, closeSignal:AbortSignal,
 *   pushEvent:(event:object)=>void,
 *   reply:(text:string, options?:{raw?:boolean})=>void, isClosed:()=>boolean, logger:object}} deps
 */
export interface CommandsDeps {
  ctx: import('../host.js').HostContext
  session: import('../session/controller.js').SessionController
  output: Pick<import('../output/machine.js').Core, 'sendRealtime' | 'currentCtx'>
  compact: { isActive(): boolean; start(): void; cancel(): void }
  presentation: { formatCtx: (used: number | undefined, window: number | undefined) => string }
  closeSignal: AbortSignal
  pushEvent: (event: import('../events/queue.js').CoreEvent) => void
  reply: (text: string, options?: { raw?: boolean }) => void
  isClosed: () => boolean
  logger: import('../host.js').Logger
}

export function createCommands({ ctx, session, output, compact, presentation, closeSignal, pushEvent, reply, isClosed, logger }: CommandsDeps) {
  const { formatCtx } = presentation

  function gate(name: string): boolean {
    if (compact.isActive() && COMPACTION_GATED.has(name)) {
      reply(T.COMPACT_GATE)
      return true
    }
    if (session.isRunning() && RUNNING_GATED.has(name)) {
      reply(name === 'model' ? T.MODEL_RUNNING : name === 'preset' ? T.PRESET_RUNNING : T.NEW_RUNNING)
      return true
    }
    return false
  }

  function logUnexpected(label: string, res: unknown) {
    const view = res as { code?: string } | null | undefined
    if (view?.code === 'ok') return
    logger.warn(`[dsh-imi:input] unexpected ${label} result: %s`, String(view?.code))
  }

  function mapPrepareNew(res: unknown): string {
    const view = res as { code?: string; cwd?: string; path?: string } | null | undefined
    switch (view?.code) {
      case 'ok':
        return hasWarnings(view) ? T.ERROR_COMMAND : T.newOk(view.cwd ?? '')
      case 'running':
        return T.NEW_RUNNING
      case 'invalid-dir':
        return T.dirMissing(view.path ?? '')
      default:
        logUnexpected('prepareNew', res)
        return T.ERROR_COMMAND
    }
  }

  function mapResume(res: unknown): string {
    const view = res as { code?: string; id?: string; arg?: string; reason?: string; error?: string; interrupted?: boolean } | null | undefined
    switch (view?.code) {
      case 'ok':
      case 'same':
        return hasWarnings(view) ? T.ERROR_COMMAND : T.resumeOk(view.id ?? '')
      case 'usage':
        return T.RESUME_USAGE
      case 'not-found':
        return T.resumeNotFound(view.arg ?? '')
      case 'occupied':
        return T.resumeOccupied(view.id ?? '')
      case 'precheck-failed':
        return T.resumeFailed(view.reason ?? '')
      case 'load-failed': {
        const text = T.resumeFailed(view.error ?? '')
        return view.interrupted === true ? `${text}\n${T.RESUME_INTERRUPTED_LINE}` : text
      }
      default:
        logUnexpected('resume', res)
        return T.ERROR_COMMAND
    }
  }

  function sessionsText(res: unknown): string {
    const view = res as { code?: string; items?: Array<{ id: string; cwd?: string | null; current?: boolean }> } | null | undefined
    if (view?.code !== 'ok') {
      logUnexpected('listSessions', res)
      return T.ERROR_COMMAND
    }
    const items = view.items ?? []
    if (items.length === 0) return T.NO_SESSIONS
    return items.map((item, index) => {
      const prefix = item.current === true ? '* ' : '  '
      return `${prefix}${index + 1}. ${item.id} · ${item.cwd ?? '--'}`
    }).join('\n')
  }

  function statusText(fields: import('../session/controller.js').StatusFields, context: { used?: number; window?: number } | undefined): string {
    if (fields.hasSession !== true) {
      return T.statusNoSession(fields.nextCwd ?? fields.cwd ?? '--')
    }
    let ctxText
    try {
      ctxText = formatCtx(context?.used, context?.window)
    } catch {
      ctxText = '--/-- (--%)'
    }
    const model = fields.model === null || fields.model === undefined
      ? '--'
      : `${fields.model.provider}/${fields.model.model}`
    const status = fields.running === true ? 'running' : fields.running === false ? 'idle' : '--'
    return [
      `session: ${fields.sessionId ?? '--'}`,
      `cwd: ${fields.cwd ?? '--'}`,
      `model: ${model}`,
      `effort: ${fields.effort ?? '--'}`,
      `permission: ${fields.permission ?? '--'}`,
      `status: ${status}`,
      T.statusCtx(ctxText),
    ].join('\n')
  }

  function presetStatusText(list: Array<{ id?: string; broken?: string }>, current: string | null | undefined): string {
    if (!Array.isArray(list) || list.length === 0) {
      return `${T.presetCurrent(current)}\n${T.PRESET_NONE}`
    }
    return [
      T.presetCurrent(current),
      T.PRESET_HEADER,
      ...list.map(preset => T.presetLine(preset.id ?? '', current, preset.broken !== undefined)),
    ].join('\n')
  }

  function readFields(): import('../session/controller.js').StatusFields | null {
    try {
      return session.statusFields()
    } catch (error) {
      logger.warn('[dsh-imi:input] statusFields failed: %o', error)
      return null
    }
  }

  function readPrefs(): import('../output/render.js').RenderPrefs | null {
    try {
      return session.prefsSnapshot()
    } catch (error) {
      logger.warn('[dsh-imi:input] prefsSnapshot failed: %o', error)
      reply(T.ERROR_COMMAND)
      return null
    }
  }

  const handlers: Record<string, (raw: string) => void | Promise<void>> = {
    help() {
      reply(T.HELP)
    },

    async skills() {
      let list: Array<import('../host.js').SkillEntry> | undefined
      try {
        list = await ctx.skills.list(skillView(session) as import('../host.js').SkillView)
      } catch (error) {
        logger.warn('[dsh-imi:input] skills.list failed: %o', error)
        if (!isClosed()) reply(T.ERROR_COMMAND)
        return
      }
      if (isClosed()) return
      const items = Array.isArray(list) ? list.filter(isUserInvocable) : []
      reply(renderSkills(items))
    },

    async sessions() {
      let res: unknown
      try {
        res = await session.listSessions()
      } catch (error) {
        logger.warn('[dsh-imi:input] listSessions failed: %o', error)
        res = { code: 'error' }
      }
      if (isClosed()) return
      reply(sessionsText(res))
    },

    status() {
      const fields = readFields()
      if (fields === null) {
        reply(T.ERROR_COMMAND)
        return
      }
      let context = {}
      try {
        context = output.currentCtx() ?? {}
      } catch (error) {
        logger.warn('[dsh-imi:input] currentCtx failed: %o', error)
      }
      reply(statusText(fields, context))
    },

    esc() {
      runEsc({ session, compact, logger, pushEvent, reply })
    },

    async new(raw) {
      if (gate('new')) return
      const arg = raw.trim()
      let res: unknown
      try {
        res = await session.prepareNew(arg === '' ? undefined : arg)
      } catch (error) {
        logger.warn('[dsh-imi:input] prepareNew failed: %o', error)
        if (!isClosed()) reply(T.ERROR_COMMAND)
        return
      }
      if (isClosed()) return
      reply(mapPrepareNew(res))
    },

    async resume(raw) {
      if (gate('resume')) return
      const arg = raw.trim()
      if (arg === '') {
        reply(T.RESUME_USAGE)
        return
      }
      let res: unknown
      try {
        res = await session.resume(arg)
      } catch (error) {
        logger.warn('[dsh-imi:input] resume failed: %o', error)
        if (!isClosed()) reply(T.ERROR_COMMAND)
        return
      }
      if (isClosed()) return
      reply(mapResume(res))
    },

    async models(raw) {
      const arg = raw.trim()
      if (arg !== '') {
        reply(T.MODELS_USAGE)
        return
      }

      let providers: Array<{ id?: string; name?: string }>
      try {
        providers = (ctx.llm?.listProviders?.() ?? []) as Array<{ id?: string; name?: string }>
      } catch (error) {
        logger.warn('[dsh-imi:input] llm.listProviders failed: %o', error)
        if (!isClosed()) reply(T.ERROR_COMMAND)
        return
      }
      if (!Array.isArray(providers)) providers = []

      const fields = readFields()
      const current = fields?.model ?? null
      const lines = []
      const seen = new Set()
      for (const provider of providers) {
        const providerId = typeof provider?.id === 'string' ? provider.id : ''
        if (!providerId) continue
        let models
        try {
          models = await ctx.llm.listModels(providerId)
        } catch (error) {
          logger.warn('[dsh-imi:input] llm.listModels failed for %s: %o', providerId, error)
          continue
        }
        for (const model of Array.isArray(models) ? models : []) {
          const modelId = typeof model?.id === 'string' ? model.id : ''
          if (!modelId) continue
          const key = `${providerId}/${modelId}`
          if (seen.has(key)) continue
          seen.add(key)
          const isCurrent = current?.provider === providerId && current?.model === modelId
          lines.push(T.modelLine(providerId, modelId, (model as { name?: string }).name, isCurrent))
        }
      }
      if (isClosed()) return
      if (lines.length === 0) {
        reply(T.MODELS_EMPTY)
        return
      }
      reply(`${T.MODELS_HEADER}\n${lines.join('\n')}`)
    },

    async model(raw) {
      if (gate('model')) return
      const arg = raw.trim()
      if (arg === '') {
        const fields = readFields()
        if (fields === null) {
          reply(T.ERROR_COMMAND)
          return
        }
        reply(fields.model === null || fields.model === undefined
          ? T.MODEL_EMPTY
          : T.modelValue(fields.model.provider, fields.model.model))
        return
      }
      const slash = arg.indexOf('/')
      if (slash <= 0 || slash === arg.length - 1) {
        reply(T.MODEL_USAGE)
        return
      }
      let res: unknown
      try {
        res = await session.setModel(arg.slice(0, slash), arg.slice(slash + 1))
      } catch (error) {
        logger.warn('[dsh-imi:input] setModel failed: %o', error)
        res = { code: 'error' }
      }
      if (isClosed()) return
      const modelRes = res as { code?: string; provider?: string; model?: string; reason?: string }
      switch (modelRes?.code) {
        case 'ok':
          reply(T.modelValue(modelRes.provider ?? '', modelRes.model ?? ''))
          return
        case 'running':
          reply(T.MODEL_RUNNING)
          return
        case 'invalid':
          reply(T.modelFailed(modelRes.reason ?? ''))
          return
        default:
          logUnexpected('setModel', res)
          reply(T.ERROR_COMMAND)
      }
    },

    async effort(raw) {
      const arg = raw.trim()
      if (arg === '') {
        const fields = readFields()
        if (fields === null) {
          reply(T.ERROR_COMMAND)
          return
        }
        reply(T.effortValue(fields.effort ?? '--'))
        return
      }
      let res: unknown
      try {
        res = await session.setReasoning(arg)
      } catch (error) {
        logger.warn('[dsh-imi:input] setReasoning failed: %o', error)
        res = { code: 'error' }
      }
      if (isClosed()) return
      const effortRes = res as { code?: string; effort?: string; value?: string }
      if (effortRes?.code === 'ok') reply(T.effortValue(effortRes.effort ?? '--'))
      else if (effortRes?.code === 'invalid') reply(T.effortInvalid(effortRes.value ?? arg))
      else {
        logUnexpected('setReasoning', res)
        reply(T.ERROR_COMMAND)
      }
    },

    async permission(raw) {
      const arg = raw.trim()
      if (arg === '') {
        const fields = readFields()
        if (fields === null) {
          reply(T.ERROR_COMMAND)
          return
        }
        reply(T.permissionValue(fields.permission ?? '--'))
        return
      }
      let res: unknown
      try {
        res = await session.setPermission(arg)
      } catch (error) {
        logger.warn('[dsh-imi:input] setPermission failed: %o', error)
        res = { code: 'error' }
      }
      if (isClosed()) return
      const permRes = res as { code?: string; name?: string; value?: string }
      if (permRes?.code === 'ok') reply(T.permissionValue(permRes.name ?? '--'))
      else if (permRes?.code === 'invalid') reply(T.permissionInvalid(permRes.value ?? arg))
      else {
        logUnexpected('setPermission', res)
        reply(T.ERROR_COMMAND)
      }
    },

    async preset(raw) {
      if (gate('preset')) return
      if (typeof session.presetAvailable !== 'function' || session.presetAvailable() !== true) {
        reply(T.PRESET_UNAVAILABLE)
        return
      }
      const arg = raw.trim()
      if (arg === '' || arg.split(/\s+/)[0] === 'status') {
        let list: Array<{ id?: string; broken?: string }> = []
        try {
          list = await session.presetList()
        } catch (error) {
          logger.warn('[dsh-imi:input] presetList failed: %o', error)
        }
        if (isClosed()) return
        let current = null
        try {
          current = session.presetCurrent()
        } catch (error) {
          logger.warn('[dsh-imi:input] presetCurrent failed: %o', error)
        }
        reply(presetStatusText(list, current))
        return
      }

      const id = arg.split(/\s+/)[0]
      let res: unknown
      try {
        res = await session.setPreset(id)
      } catch (error) {
        logger.warn('[dsh-imi:input] setPreset failed: %o', error)
        res = { code: 'failed', reason: '未知错误' }
      }
      if (isClosed()) return
      const presetRes = res as { code?: string; id?: string; saved?: boolean; current?: string | null; reason?: string }
      const resolved = typeof presetRes?.id === 'string' && presetRes.id !== '' ? presetRes.id : id
      switch (presetRes?.code) {
        case 'same':
          reply(presetRes.saved === false ? T.presetSameSaveFailed(resolved) : T.presetSame(resolved))
          return
        case 'switched':
          reply(presetRes.saved === false ? T.presetSwitchedSaveFailed(resolved) : T.presetSwitched(resolved))
          return
        case 'saved':
          reply(presetRes.saved === false ? T.presetSaveFailed(resolved) : T.presetSaved(resolved))
          return
        case 'locked':
          reply(presetRes.saved === false
            ? T.presetLockedSaveFailed(presetRes.current ?? null)
            : T.presetLocked(presetRes.current ?? null, resolved))
          return
        case 'not-found':
          reply(T.presetNotFound(id))
          return
        case 'broken':
          reply(T.presetBroken(resolved, presetRes.reason ?? ''))
          return
        case 'failed':
          reply(T.presetFailed(presetRes.reason ?? '未知错误'))
          return
        case 'unavailable':
          reply(T.PRESET_UNAVAILABLE)
          return
        default:
          logUnexpected('setPreset', res)
          reply(T.ERROR_COMMAND)
      }
    },

    async 'output-interval'(raw) {
      const sec = parseOutputInterval(raw.trim())
      if (sec === null) {
        reply(T.INTERVAL_USAGE)
        return
      }
      await session.setOutputInterval(sec)
      reply(T.intervalValue(sec))
    },

    async 'show-tools'(raw) {
      const arg = raw.trim()
      if (arg !== '') {
        const rule = parseShowRule(arg)
        if (rule === null) {
          reply(T.SHOW_TOOLS_USAGE)
          return
        }
        await session.setShowTools(rule.pattern, rule.maxLines)
        reply(T.showToolsValue(rule.pattern.source, rule.maxLines))
        return
      }
      const prefs = readPrefs()
      if (prefs === null) return
      const view = prefs as { showTools: { pattern: RegExp; maxArgLines: number } }
      reply(T.showToolsValue(view.showTools.pattern.source, view.showTools.maxArgLines))
    },

    async 'show-tools-result'(raw) {
      const arg = raw.trim()
      if (arg !== '') {
        const rule = parseShowRule(arg)
        if (rule === null) {
          reply(T.SHOW_TOOLS_RESULT_USAGE)
          return
        }
        await session.setShowToolsResult(rule.pattern, rule.maxLines)
        reply(T.showToolsResultValue(rule.pattern.source, rule.maxLines))
        return
      }
      const prefs = readPrefs()
      if (prefs === null) return
      const view = prefs as { showToolsResult: { pattern: RegExp; maxResultLines: number } }
      reply(T.showToolsResultValue(view.showToolsResult.pattern.source, view.showToolsResult.maxResultLines))
    },

    async 'show-thinking'(raw) {
      const arg = raw.trim()
      if (arg !== '') {
        const rule = parseShowThinking(arg)
        if (rule === null) {
          reply(T.SHOW_THINKING_USAGE)
          return
        }
        await session.setShowThinking(rule.enabled, rule.maxLines)
        reply(T.showThinkingValue(rule.enabled, rule.maxLines))
        return
      }
      const prefs = readPrefs()
      if (prefs === null) return
      const view = prefs as { showThinking: { enabled: boolean; maxLines: number } }
      reply(T.showThinkingValue(view.showThinking.enabled, view.showThinking.maxLines))
    },

    async 'show-compact'(raw) {
      const arg = raw.trim()
      if (arg !== '') {
        if (arg !== 'on' && arg !== 'off') {
          reply(T.SHOW_COMPACT_USAGE)
          return
        }
        await session.setShowCompact(arg === 'on')
        reply(T.showCompactValue(arg === 'on'))
        return
      }
      const prefs = readPrefs()
      if (prefs === null) return
      const view = prefs as { showCompact: boolean }
      reply(T.showCompactValue(view.showCompact))
    },

    async 'show-subagent-result'(raw) {
      const arg = raw.trim()
      if (arg !== '') {
        if (arg !== 'on' && arg !== 'off') {
          reply(T.SHOW_SUBAGENT_USAGE)
          return
        }
        await session.setShowSubagentResult(arg === 'on')
        reply(T.showSubagentValue(arg === 'on'))
        return
      }
      const prefs = readPrefs()
      if (prefs === null) return
      const view = prefs as { showSubagentResult: boolean }
      reply(T.showSubagentValue(view.showSubagentResult))
    },

    async goal(raw) {
      if (gate('goal')) return
      let agent = session.currentAgent()
      if (agent === null) {
        try {
          agent = await session.ensureSession()
        } catch (error) {
          logger.warn('[dsh-imi:input] goal ensureSession failed: %o', error)
          if (!isClosed()) reply(T.ERROR_COMMAND)
          return
        }
      }
      if (isClosed()) return
      let execution: unknown
      try {
        execution = await ctx.commands.execute(agent, `/goal${raw}`, [], closeSignal)
      } catch (error) {
        logger.warn('[dsh-imi:input] goal execute failed: %o', error)
        if (!isClosed()) reply(T.ERROR_COMMAND)
        return
      }
      if (isClosed()) return
      if (execution === undefined) {
        reply(T.ERROR_COMMAND)
        return
      }
      const result = (execution as { result?: { kind?: string; text?: unknown } }).result
      if (result?.kind === 'success') {
        if (typeof result.text === 'string' && result.text.trim() !== '') {
          reply(result.text, { raw: true })
        }
        return
      }
      reply(
        typeof result?.text === 'string' && result.text.trim() !== '' ? result.text : T.ERROR_COMMAND,
        { raw: true },
      )
    },

    compact() {
      compact.start()
    },
  }

  // COMMANDS 是 backend 可见的稳定命令目录；与 handlers 不一致时
  // 插件加载失败，避免联想出无法执行的命令或漏列。
  const declaredNames = COMMANDS.map(command => command.name)
  const declared = new Set(declaredNames)
  const missing = declaredNames.filter(name => !Object.hasOwn(handlers, name))
  const extra = Object.keys(handlers).filter(name => !declared.has(name))
  if (declared.size !== declaredNames.length || missing.length > 0 || extra.length > 0) {
    throw new Error(
      `dsh-imi: COMMANDS out of sync with command handlers `
      + `(missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'})`,
    )
  }

  function has(name: string): boolean {
    return Object.hasOwn(handlers, name)
  }

  function run(parsed: { name: string; rawInput: string }): Promise<void> | void {
    return (handlers[parsed.name] as (raw: string) => Promise<void> | void)(parsed.rawInput)
  }

  return { has, run }
}
