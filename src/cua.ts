// Computer Use（cua）。开关载体行 ui-cua 由本 bundle 声明（与 dsh-web-app 的 cua.patch.yml 是同一行）：
// `/cua on|off`、`/cua system-input on|off` 经宿主 config editor 改它的 volatile 配置（enabled /
// blockSystemInput），覆盖项写进 profile 自己的 cordis.patch.yml——与 dsh web 同一条通路。
// 其余 cua 行（cua-runtime 分组）在启动时引用宿主安装里的 cua.patch.yml，挂到 loader 根树
// （内存树：不落盘、不写 profile，随 dsh-imi 插件卸载）。`/cua danger-full-access` 存
// ~/.dsh-imi/cua.json，由问卷应答者代答实现。cua 的工具、应用授权与确认由 DSH 提供。
// 零 DSH import：loader/configEditor/effect 经 ctx 注入；单测传 fake。

import { homedir } from 'node:os'
import { join } from 'node:path'

import { CUA_DEFAULTS, PrefsStore, type CuaPrefs } from './window/prefs.js'
import { readInsertRows, resolveDshFile } from './upstream.js'
import type { ConfigEditorService, HostContext, LoaderEntry, LoaderRowOptions, Logger } from './host.js'

/** 宿主 bundle 层的 cua 声明（一个 insert：ui-cua 行 + cua-runtime 分组行）。 */
export const CUA_PATCH_SPEC = '@deepseek-ai/dsh-web-app/cua.patch.yml'
/** 开关载体行（本 bundle 声明）：`enabled` / `blockSystemInput` 都是它的 volatile 配置。 */
export const CUA_SWITCH_ROW = 'ui-cua'
/** 承载 provider 行的分组行（dsh-imi 运行时挂载）。 */
const CUA_GROUP_ROW = 'cua-runtime'
/** 原生 provider 行：审批超时改在这里（IM 没有倒计时卡片）。 */
const PROVIDER_ROWS: ReadonlySet<string> = new Set(['cua-windows', 'cua-macos'])

/** 声明里的行（宽化视图；`!!js` 仍是 `{ __jsExpr }`，由宿主 loader 求值）。 */
export interface CuaRow {
  id?: string
  name?: string
  disabled?: unknown
  group?: boolean
  inject?: string[]
  config?: unknown
  [key: string]: unknown
}

/** `/cua` 可切换的三个开关。 */
export type CuaSwitch = 'enabled' | 'systemInput' | 'dangerFullAccess'

/** 三个开关的当前值：前两个读自 ui-cua 行的配置，第三个读自 cua.json。 */
export type CuaSwitches = Record<CuaSwitch, boolean>

export type CuaStatus = { code: 'unavailable' } | { code: 'ok'; prefs: CuaSwitches }

/** `/cua` 设置结果（discriminated by code；input 消费）。 */
export type CuaSetResult = { code: 'unavailable' } | { code: 'ok'; value: boolean; saved: boolean }

export interface CuaController {
  /** 读偏好、引用上游声明并挂载分组行；任何一步不成即不可用（warn 一次），不影响 dsh-imi 启动。 */
  init(): Promise<void>
  status(): CuaStatus
  set(name: CuaSwitch, value: boolean): Promise<CuaSetResult>
  /** 问卷应答者的“不再询问”开关。 */
  dangerFullAccess(): boolean
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read the upstream cua declaration: parse the yml with `!!js` preserved
 * (unevaluated, the host loader evaluates `disabled`) and shape-check it.
 * Returns the inserted rows. Throws on an invalid declaration.
 */
export function readCuaPatch(path: string): CuaRow[] {
  const rows = readInsertRows(path) as CuaRow[] | undefined
  if (rows?.some(row => row?.id === CUA_SWITCH_ROW) && rows.some(row => row?.id === CUA_GROUP_ROW)) return rows
  throw new Error(`dsh-imi: invalid upstream cua declaration: ${path}`)
}

/**
 * 上游声明里 dsh-imi 挂载的那一行：cua-runtime 分组，叠加 dsh-imi 的增量——原生 provider
 * 行的确认不超时（`approvalTimeoutMs: false`；`agentPreset` 等其余配置照上游）。
 */
export function cuaGroupRow(rows: CuaRow[]): CuaRow {
  const group = rows.find(row => row.id === CUA_GROUP_ROW)!
  return {
    ...group,
    config: (group.config as CuaRow[]).map(child => PROVIDER_ROWS.has(child.id ?? '')
      ? { ...child, config: { ...(isRecord(child.config) ? child.config : {}), approvalTimeoutMs: false } }
      : child),
  }
}

/** Every row id of the given rows, nested group rows included. */
function rowIds(rows: CuaRow[]): Set<string> {
  const ids = new Set<string>()
  for (const row of rows) {
    if (typeof row.id === 'string') ids.add(row.id)
    if (Array.isArray(row.config)) for (const id of rowIds(row.config as CuaRow[])) ids.add(id)
  }
  return ids
}

/**
 * Computer Use mounting + `/cua` state. No-ops (status `unavailable`) when the host
 * cannot mount rows or edit the `ui-cua` row, the upstream declaration is missing,
 * the platform is unsupported, or the profile declares the `cua-runtime` group itself.
 *
 * @param deps.ctx 宿主 ctx（loader/configEditor/effect/get）
 * @param [deps.prefsDir] 偏好目录（测试注入）
 * @param [deps.readPatch] 上游声明读取接缝（默认从宿主安装解析；测试注入）
 */
export function createCuaController(
  {
    ctx, logger, prefsDir, readPatch,
  }: {
    ctx: HostContext
    logger: Logger
    prefsDir?: string
    readPatch?: () => CuaRow[] | undefined
  } = {} as never,
): CuaController {
  if (ctx === null || typeof ctx !== 'object') throw new Error('createCuaController: missing ctx')
  const store = new PrefsStore(prefsDir ?? join(homedir(), '.dsh-imi'), { logger })
  const warn = (message: string) => {
    try {
      logger.warn(message)
    } catch {
      // Logging must not break cua setup.
    }
  }
  const readUpstream = (): CuaRow[] | undefined => {
    const path = resolveDshFile(ctx, CUA_PATCH_SPEC)
    if (path === undefined) {
      warn(`dsh-imi: cannot locate "${CUA_PATCH_SPEC}" in the DSH install; cua is unavailable`)
      return undefined
    }
    return readCuaPatch(path)
  }

  let prefs: CuaPrefs = { ...CUA_DEFAULTS }
  let editor: ConfigEditorService | undefined
  /** 开关载体行与 provider 分组都已就位（分组由 dsh-imi 挂载，或 profile 自己声明）。 */
  let ready = false
  /** dsh-imi 挂载的分组行 id；null = 没挂（profile 自己声明了分组）。 */
  let groupId: string | null = null

  /** 开关载体行（本 bundle 声明；profile 的 cordis.patch.yml 可带它的配置覆盖项）。 */
  function switchEntry(): LoaderEntry | undefined {
    return [...ctx.loader.entries()].find(entry => entry.options?.id === CUA_SWITCH_ROW)
  }

  /** ui-cua 行原始配置里的布尔字段；缺失或不是布尔（如 `!!js` 节点）时取 DSH 的默认值 true。 */
  function switchFlag(key: 'enabled' | 'blockSystemInput'): boolean {
    const config = switchEntry()?.options?.config
    const value = isRecord(config) ? config[key] : undefined
    return typeof value === 'boolean' ? value : true
  }

  /** 卸载 dsh-imi 挂的分组行；此后开关无从作用，cua 不可用。 */
  function unmount(): void {
    if (groupId === null) return
    const id = groupId
    groupId = null
    ready = false
    try {
      ctx.loader.remove(id)
    } catch (error) {
      warn(`dsh-imi: unmount cua row "${id}" failed: ${reasonOf(error)}`)
    }
  }

  async function init(): Promise<void> {
    prefs = await store.readCua()
    const loader = ctx.loader
    editor = (ctx as { get?: (name: string) => unknown }).get?.('configEditor') as ConfigEditorService | undefined
    if (typeof loader?.entries !== 'function' || typeof loader.create !== 'function' || typeof loader.remove !== 'function'
      || typeof ctx.effect !== 'function') {
      warn('dsh-imi: loader cannot mount rows at runtime; cua is unavailable')
      return
    }
    if (typeof editor?.edit !== 'function' || typeof editor.entries !== 'function') {
      warn('dsh-imi: configEditor is unavailable; /cua cannot save the switches')
      return
    }
    // 开关载体行来自本 bundle（与 dsh-web-app 同一行）；没有它就无从切换。
    if (switchEntry() === undefined) {
      warn('dsh-imi: the ui-cua row is not declared; cua is unavailable')
      return
    }
    let rows: CuaRow[] | undefined
    try {
      rows = (readPatch ?? readUpstream)()
    } catch (error) {
      warn(`dsh-imi: read cua declaration failed: ${reasonOf(error)}`)
      return
    }
    if (rows === undefined) return // 读取方已 warn
    // profile 自己声明了 cua-runtime（手工 workaround）：不再挂第二份（computerUse 是独占槽位）。
    const groupIds = rowIds([rows.find(row => row.id === CUA_GROUP_ROW)!])
    if ([...loader.entries()].some(entry => groupIds.has(entry.options?.id ?? ''))) {
      ready = true
      warn('dsh-imi: cua-runtime is declared by the profile; dsh-imi mounts no provider group')
      return
    }
    try {
      groupId = await loader.create(cuaGroupRow(rows) as LoaderRowOptions)
      // 行与 dsh-imi 插件同寿；登记失败（如 fiber 已在挂载途中被卸载）时把挂上的行收回。
      ctx.effect(() => unmount)
      ready = true
    } catch (error) {
      warn(`dsh-imi: mount cua rows failed: ${reasonOf(error)}`)
      unmount()
    }
  }

  /** 已就位且 ui-cua 行在本平台可用（bundle 行的 `!!js` disabled 已由 loader 求值）。 */
  function available(): boolean {
    if (!ready) return false
    const entry = switchEntry()
    return entry !== undefined && entry.disabled !== true
  }

  function status(): CuaStatus {
    if (!available()) return { code: 'unavailable' }
    return {
      code: 'ok',
      prefs: {
        enabled: switchFlag('enabled'),
        systemInput: !switchFlag('blockSystemInput'),
        dangerFullAccess: prefs.dangerFullAccess,
      },
    }
  }

  /** 运行中的值即为新值；写盘失败只反映在 saved。 */
  async function persist(next: CuaPrefs): Promise<boolean> {
    prefs = next
    try {
      await store.writeCua(next)
      return true
    } catch (error) {
      warn(`dsh-imi: write cua preference failed: ${reasonOf(error)}`)
      return false
    }
  }

  async function set(name: CuaSwitch, value: boolean): Promise<CuaSetResult> {
    if (!available()) return { code: 'unavailable' }
    if (name === 'dangerFullAccess') return { code: 'ok', value, saved: await persist({ dangerFullAccess: value }) }
    // 与 dsh web 同一条通路：改 ui-cua 行的 volatile 配置（原地生效），覆盖项由宿主写进 profile
    // 的 cordis.patch.yml；宿主拒绝（被更高层覆盖、插件拒绝配置）时抛错，文件不变。
    const entry = [...editor!.entries()].find(entry => entry.options?.id === CUA_SWITCH_ROW)
    if (entry === undefined) throw new Error('the ui-cua row is not editable in this profile')
    const field = name === 'enabled' ? 'enabled' : 'blockSystemInput'
    await editor!.edit(entry, current => ({ ...current, [field]: name === 'enabled' ? value : !value }))
    return { code: 'ok', value, saved: true }
  }

  return { init, status, set, dangerFullAccess: () => available() && prefs.dangerFullAccess }
}
