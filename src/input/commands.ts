// 26 条核心命令：gate、参数、session 结果码→文案（design §7、§11、§12）。
// 命令不产生 agent user message（唯一例外 /pending [add]：经 deliverQueued 产生排队消息）；
// 回复一律走 reply（sendRealtime，不 await）。
// markdown 段落化白名单含 /rewind 列表（走 reply 默认路径）；/trees 树文本走 fence
// （markdown 下放进 text 代码块），输入框编辑气泡（固定引导行 + 原消息原文）走 raw + lead
// （markdown 下引导行与原文空行分隔，原文不进代码块），都不被段落化改写。

import { BACKEND_COMMANDS, COMMANDS } from './command-catalog.js'
import { runEsc } from './esc.js'
import { isUserInvocable, renderSkills, skillView } from './skills.js'
import {
  parseCuaArgs, parseIndexToken, parseLineLimit, parseOutputInterval, parsePendingArgs, parseSessionsWindow, parseShowRule,
  parseShowThinking, parseTreeWindowSpec,
} from './slash.js'
import * as T from './texts.js'
import { previewOf, renderTreeText, resolveTreeWindow, type TreeLabels, type TreeModel } from '../session/family.js'
import { textBubble, type Bubble, type BubblePart } from '../backends.js'
import { mergeTextParts, textPart } from '../output/format.js'
import type { PendingMark } from '../output/delivery.js'
import type { CuaController } from '../cua.js'

const COMPACTION_GATED = new Set(['new', 'resume', 'goal', 'preset', 'cua', 'rewind', 'fork', 'tree'])
const RUNNING_GATED = new Set(['new', 'model', 'preset', 'cua', 'rewind', 'fork', 'tree'])
const RUNNING_GATE_TEXTS: Record<string, string> = {
  new: T.NEW_RUNNING,
  model: T.MODEL_RUNNING,
  preset: T.PRESET_RUNNING,
  cua: T.CUA_RUNNING,
  rewind: T.REWIND_RUNNING,
  fork: T.FORK_RUNNING,
  tree: T.TREE_RUNNING,
}

/** /trees 渲染标签（固定文案单一来源 texts.ts）。 */
const TREE_LABELS: TreeLabels = {
  header: T.treeHeader,
  noBody: T.TREE_NO_BODY,
  currentMark: T.TREE_CURRENT_MARK,
  cursor: T.TREE_CURSOR,
}

const hasWarnings = (res: unknown): boolean => Array.isArray((res as { warnings?: unknown[] } | null | undefined)?.warnings) && ((res as { warnings: unknown[] }).warnings.length > 0)

/**
 * @param {{ctx:object, session:object, output:object, compact:object,
 *   presentation:{formatCtx:Function}, closeSignal:AbortSignal,
 *   deliverQueued:(bubble:Bubble, text:string)=>Promise<boolean>,
 *   reply:(text:string|Bubble, options?:{raw?:boolean, fence?:boolean})=>void, isClosed:()=>boolean, logger:object}} deps
 */
export interface CommandsDeps {
  ctx: import('../host.js').HostContext
  session: import('../session/controller.js').SessionController
  output: Pick<import('../output/machine.js').Core, 'sendRealtime' | 'currentCtx' | 'pendingList' | 'removePending'>
  compact: { isActive(): boolean; start(): void; cancel(): void }
  presentation: { formatCtx: (used: number | undefined, window: number | undefined) => string }
  closeSignal: AbortSignal
  /** /pending add 的排队投递（index.ts 绑定：先 admitBubble 入库再同步 deliverQueued）；返回同步投递是否成功。 */
  deliverQueued: (bubble: Bubble, text: string) => Promise<boolean>
  /** `/cua` 的状态与开关（index.ts 绑定 cua 控制器）。 */
  cua: Pick<CuaController, 'status' | 'set'>
  reply: (text: string | Bubble, options?: { raw?: boolean; fence?: boolean; lead?: string }) => void
  isClosed: () => boolean
  logger: import('../host.js').Logger
}

export function createCommands({ ctx, session, output, compact, presentation, closeSignal, deliverQueued, cua, reply, isClosed, logger }: CommandsDeps) {
  const { formatCtx } = presentation

  function gate(name: string): boolean {
    if (compact.isActive() && COMPACTION_GATED.has(name)) {
      reply(T.COMPACT_GATE)
      return true
    }
    if (session.isRunning() && RUNNING_GATED.has(name)) {
      reply(RUNNING_GATE_TEXTS[name] ?? T.NEW_RUNNING)
      return true
    }
    return false
  }

  /** rewind/fork/tree/trees 的无会话检查（无会话时不可能 running/压缩中）。 */
  function replyNoSession(): boolean {
    if (session.currentAgent() !== null) return false
    reply(T.NO_SESSION)
    return true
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
    const view = res as { code?: string; count?: number; items?: Array<{ index?: number; id: string; name?: string; cwd?: string | null; current?: boolean }> } | null | undefined
    // 范围与会话编号没有交集（完全越界）：回参数错误并提示有效编号，不显示任何行。
    if (view?.code === 'out-of-range') return T.nothingToDisplay('sessions', view.count ?? 0)
    if (view?.code !== 'ok') {
      logUnexpected('listSessions', res)
      return T.ERROR_COMMAND
    }
    const items = view.items ?? []
    if (items.length === 0) return T.NO_SESSIONS
    return items.map(item => {
      const prefix = item.current === true ? '* ' : '  '
      // index 是全局排序序号（controller 保证），窗口不重排；名称空/缺失渲染 '--'。
      const name = typeof item.name === 'string' && item.name !== '' ? item.name : '--'
      return `${prefix}${item.index}. ${name} · ${item.id} · ${item.cwd ?? '--'}`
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

  /** /rewind 无参列表（markdown 下走 reply 默认段落化——§3 白名单含它）。 */
  function rewindListText(res: unknown): string {
    const view = res as { code?: string; items?: string[]; more?: boolean } | null | undefined
    if (view?.code === 'no-session') return T.NO_SESSION
    if (view?.code !== 'ok') {
      logUnexpected('listRewind', res)
      return T.ERROR_COMMAND
    }
    const items = Array.isArray(view.items) ? view.items : []
    if (items.length === 0) return T.REWIND_EMPTY
    // 纯媒体的用户消息没有文字（media.md §6）：预览回退（无正文），与 assistant 行口径一致。
    const lines = [T.REWIND_HEADER, ...items.map((preview, index) => `${index}. ${preview === '' ? T.TREE_NO_BODY : preview}`)]
    if (view.more === true) lines.push(T.REWIND_MORE)
    return lines.join('\n')
  }

  /** rewind/tree 共用结果映射：回执状态气泡 +（u 行有原文时）紧随的输入框编辑气泡。 */
  function replyBranchResult(
    res: unknown,
    replyOkForReply: (id: string) => string,
    texts: { notFound: (n: string) => string; running: string },
  ): void {
    const view = res as { code?: string; id?: string; arg?: string; reason?: string; receipt?: string; restoreText?: string } | null | undefined
    switch (view?.code) {
      case 'ok': {
        reply(view.receipt === 'reply' ? replyOkForReply(view.id ?? '') : T.rewindOk(view.id ?? ''))
        if (typeof view.restoreText === 'string' && view.restoreText !== '') {
          reply(view.restoreText, { raw: true, lead: T.REWIND_EDIT_LEAD })
        }
        return
      }
      case 'running':
        reply(texts.running)
        return
      case 'no-session':
        reply(T.NO_SESSION)
        return
      case 'not-found':
        reply(texts.notFound(view.arg ?? ''))
        return
      case 'first-message':
        reply(T.FIRST_MESSAGE)
        return
      case 'upgrade-required':
        reply(T.UPGRADE_REQUIRED)
        return
      case 'create-failed':
        reply(T.rewindFailed(view.reason ?? ''))
        return
      default:
        logUnexpected('branch create', res)
        reply(T.ERROR_COMMAND)
    }
  }

  /**
   * /pending 列表（list 与 add 受理回复共用）：每项一个 text 部件 `<编号>. <正文首行预览>`（有文件追加
   * `📎 <name>`），该项有图片时紧跟 image 部件；相邻 text 以换行合并。markdown 段落化由 reply 对各 text 部件做。
   */
  function pendingListBubble(items: ReadonlyArray<PendingMark>): Bubble {
    if (items.length === 0) return textBubble(T.PENDING_EMPTY)
    const parts: BubblePart[] = []
    for (const item of items) {
      const files = item.files.length === 0 ? '' : ` 📎 ${item.files.join(',')}`
      parts.push(textPart(`${item.no}. ${previewOf(item.text) || T.TREE_NO_BODY}${files}`), ...item.images)
    }
    return mergeTextParts(parts, '\n')
  }

  /** 返回 true = 气泡已交接（媒体已入库或已丢弃，调用方不得再 discard）；只有 /pending add 会返回 true。 */
  const handlers: Record<string, (raw: string, bubble: Bubble) => boolean | void | Promise<boolean | void>> = {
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

    async sessions(raw) {
      // 参数语法全部在 input 层收敛：controller 只收 { start, end } 闭区间窗口（语法盲）。
      const window = parseSessionsWindow(raw.trim())
      if (window === null) {
        reply(T.SESSIONS_USAGE)
        return
      }
      let res: unknown
      try {
        res = await session.listSessions(window)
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
      runEsc({ session, compact, logger })
    },

    // 门禁先于解析（与 /rewind、/tree、/model、/preset 一致）；admission 在解析之后（media.md §4.2：
    // 门禁在 admission 前检查，之后不复查），投递段本身同步。
    async pending(raw, bubble) {
      // 宿主缺 /pending 依赖的投影（DSH < 0.2.2-alpha.2）：与分叉命令同款升级提示。
      // 放在 inTurn 之前——那句「当前没有运行中的回合」在这里会误导（任何时刻都不会满足）。
      if (!session.pendingSupported()) {
        reply(T.UPGRADE_REQUIRED)
        return undefined
      }
      if (!session.inTurn()) {
        reply(T.PENDING_NOT_RUNNING)
        return undefined
      }
      const args = parsePendingArgs(raw.trim())
      if (args === null) {
        reply(T.PENDING_USAGE)
        return undefined
      }
      switch (args.kind) {
        case 'list':
          reply(pendingListBubble(output.pendingList()))
          return undefined
        case 'remove':
          // 成功时 [INFO] 由 machine 发出，不另回执；三种失败共用一条文案。
          if (!output.removePending(args.no)) reply(T.pendingNotFound(args.no))
          return undefined
        case 'add': {
          // 投递失败时 machine 已发 [INFO]，不回列表；媒体已随 admitBubble 入库并 unlink。
          if (!await deliverQueued(bubble, args.text)) return false
          reply(pendingListBubble(output.pendingList()))
          return true
        }
      }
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

    // 门禁先于解析（与 /preset 一致）；开关经 cua 控制器落到 ui-cua 行与 cua.json。
    async cua(raw) {
      if (gate('cua')) return
      const args = parseCuaArgs(raw.trim())
      if (args === null) {
        reply(T.CUA_USAGE)
        return
      }
      if (args.kind === 'status') {
        const status = cua.status()
        reply(status.code === 'ok' ? T.cuaStatus(status.prefs) : T.CUA_UNAVAILABLE)
        return
      }
      const res = await cua.set(args.name, args.value).catch((error: unknown) => {
        logger.warn('[dsh-imi:input] cua set failed: %o', error)
        return null
      })
      if (isClosed()) return
      if (res === null) {
        reply(T.ERROR_COMMAND)
        return
      }
      reply(res.code === 'ok' ? T.cuaValue(args.name, res.value, res.saved) : T.CUA_UNAVAILABLE)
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
        await session.setShowThinking(rule.enabled, rule.maxLines, rule.maxWidth)
        reply(T.showThinkingValue(rule.enabled, rule.maxLines, rule.maxWidth))
        return
      }
      const prefs = readPrefs()
      if (prefs === null) return
      const view = prefs as { showThinking: { enabled: boolean; maxLines: number; maxWidth: number } }
      reply(T.showThinkingValue(view.showThinking.enabled, view.showThinking.maxLines, view.showThinking.maxWidth))
    },

    async 'show-compact-summary'(raw) {
      const arg = raw.trim()
      if (arg !== '') {
        const maxLines = parseLineLimit(arg)
        if (maxLines === null) {
          reply(T.SHOW_COMPACT_SUMMARY_USAGE)
          return
        }
        await session.setShowCompactSummary(maxLines)
        reply(T.showCompactSummaryValue(maxLines))
        return
      }
      const prefs = readPrefs()
      if (prefs === null) return
      const view = prefs as { showCompactSummary: { maxLines: number } }
      reply(T.showCompactSummaryValue(view.showCompactSummary.maxLines))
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
      // 宿主 parseCommand 只认 ASCII 空白：紧跟命令名的空白规范化为一个空格。
      const line = raw.trim() === '' ? '/goal' : `/goal ${raw.trim()}`
      let execution: unknown
      try {
        execution = await ctx.commands.execute(agent, line, [], closeSignal)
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

    async rewind(raw) {
      if (replyNoSession()) return
      if (gate('rewind')) return
      const arg = raw.trim()
      if (arg === '') {
        let res: unknown
        try {
          res = await session.listRewind()
        } catch (error) {
          logger.warn('[dsh-imi:input] listRewind failed: %o', error)
          res = { code: 'error' }
        }
        if (isClosed()) return
        reply(rewindListText(res))
        return
      }
      const index = parseIndexToken(arg)
      if (index === null) {
        reply(T.REWIND_USAGE)
        return
      }
      let res: unknown
      try {
        res = await session.rewind(index)
      } catch (error) {
        logger.warn('[dsh-imi:input] rewind failed: %o', error)
        res = { code: 'create-failed', reason: '未知错误' }
      }
      if (isClosed()) return
      replyBranchResult(res, T.rewindOk, { notFound: T.rewindNotFound, running: T.REWIND_RUNNING })
    },

    async fork() {
      if (replyNoSession()) return
      if (gate('fork')) return
      let res: unknown
      try {
        res = await session.forkSession()
      } catch (error) {
        logger.warn('[dsh-imi:input] forkSession failed: %o', error)
        res = { code: 'create-failed', reason: '未知错误' }
      }
      if (isClosed()) return
      const view = res as { code?: string; id?: string; reason?: string }
      switch (view?.code) {
        case 'ok':
          reply(T.forkOk(view.id ?? ''))
          return
        case 'running':
          reply(T.FORK_RUNNING)
          return
        case 'no-session':
          reply(T.NO_SESSION)
          return
        case 'upgrade-required':
          reply(T.UPGRADE_REQUIRED)
          return
        case 'create-failed':
          reply(T.forkFailed(view.reason ?? ''))
          return
        default:
          logUnexpected('forkSession', res)
          reply(T.ERROR_COMMAND)
      }
    },

    async trees(raw) {
      if (replyNoSession()) return
      const spec = parseTreeWindowSpec(raw)
      if (spec === null) {
        reply(T.TREES_USAGE)
        return
      }
      let res: unknown
      try {
        res = await session.treeList()
      } catch (error) {
        logger.warn('[dsh-imi:input] treeList failed: %o', error)
        res = { code: 'error' }
      }
      if (isClosed()) return
      const view = res as { code?: string; count?: number; tree?: TreeModel }
      if (view?.code !== 'ok' || view.tree === undefined) {
        if (view?.code === 'family-too-large') {
          reply(T.familyTooLarge(view.count ?? 0))
          return
        }
        if (view?.code === 'no-session') {
          reply(T.NO_SESSION)
          return
        }
        logUnexpected('treeList', res)
        reply(T.ERROR_COMMAND)
        return
      }
      const window = resolveTreeWindow(spec, view.tree.currentLine, view.tree.totalRows)
      if (window === null) {
        reply(T.nothingToDisplay('树行', view.tree.totalRows))
        return
      }
      reply(renderTreeText(view.tree, window, TREE_LABELS), { fence: true })
    },

    async tree(raw) {
      if (replyNoSession()) return
      if (gate('tree')) return
      const lineNo = parseIndexToken(raw.trim())
      if (lineNo === null) {
        reply(T.TREE_USAGE)
        return
      }
      let res: unknown
      try {
        res = await session.treeRewind(lineNo)
      } catch (error) {
        logger.warn('[dsh-imi:input] treeRewind failed: %o', error)
        res = { code: 'create-failed', reason: '未知错误' }
      }
      if (isClosed()) return
      replyBranchResult(res, T.rewindReplyOk, { notFound: T.treeNotFound, running: T.TREE_RUNNING })
    },
  }

  // COMMANDS 是 backend 可见的稳定命令目录；核心命令与 handlers 不一致时
  // 插件加载失败，避免联想出无法执行的命令或漏列。BACKEND_COMMANDS 由 backend
  // 处理，核心只列出、不设 handler。
  const declaredNames = COMMANDS.map(command => command.name)
  const declared = new Set(declaredNames)
  const backendOwned = new Set(BACKEND_COMMANDS.map(command => command.name))
  const missing = declaredNames.filter(name => !Object.hasOwn(handlers, name) && !backendOwned.has(name))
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

  /** 透传 handler 的交接信号（见 handlers 的注释）。 */
  function run(parsed: { name: string; rawInput: string }, bubble: Bubble): Promise<boolean | void> | boolean | void {
    return handlers[parsed.name](parsed.rawInput, bubble)
  }

  return { has, run }
}
