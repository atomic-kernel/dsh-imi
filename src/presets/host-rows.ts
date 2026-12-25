// 官方 preset 声明要求的宿主行（目前只有一条）。老版 DSH（≤ 0.2.1 线）的 standard/ptc/cordis 声明里，
// tool-subagent 行配了 `modelSelectionSettings: true`，它的 apply 要求 Host scope 有 subagentModelSelection
// 服务，否则 registry 审计判 preset 挂载失败，每个会话都建不起来（每条消息回「消息已丢弃」）。
// 该服务由 web-app bundle 的一行提供，dsh-base 不挂；dsh-imi 的 profile 只有 dsh-base。所以在这里按需补挂：
// dsh-imi 即将注册的声明确实需要、且宿主里没有官方行时，才在 loader 根树（内存树：不落盘、不写 profile）上建一行，
// 行与 dsh-imi 插件同寿。新版声明没有这个配置键，走不到补挂，不留任何痕迹。
// 不判断 DSH 版本号：只看要注册的声明和 loader 里现有的行。
// 零 DSH import：loader/effect/get 经 ctx 注入；单测传 fake。

import type { HostContext, LoaderEntry, LoaderRowOptions, Logger } from '../host.js'

/** 只读的 loader 面（fakes 可能只有 entries，甚至没有）。 */
type LoaderReader = { entries?(): Iterable<LoaderEntry> } | undefined

/** 提供服务的模块（行选项的 name）；官方行与 dsh-imi 补挂的行是同一个模块。 */
export const SUBAGENT_MODEL_SELECTION_MODULE = '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
/** 官方行的 id（web-app bundle 的 cordis.patch.yml 声明；profile 也可以自己声明它）。 */
export const SUBAGENT_MODEL_SELECTION_ROW_ID = 'subagent-model-selection-settings'
/** dsh-imi 补挂的行的 id：带 dsh-imi 作用域前缀，不与官方 id 重叠（loader 的短 id 解析与宿主 config editor 都按 id 认行）。 */
export const DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID = 'dsh-imi-subagent-model-selection-settings'

/** 老版声明里要求该服务的行：tool-subagent 行的 `config.modelSelectionSettings === true`（严格相等）。 */
const TOOL_SUBAGENT_MODULE = '@deepseek-ai/dsh-tool-subagent'
const SERVICE = 'subagentModelSelection'
/** 没补上时的提示：老版 DSH 上这会让会话建不起来，用户要能把「消息已丢弃」和原因对上；原因写在括号里。 */
const NEED_WARN = 'dsh-imi: preset 声明需要 subagentModelSelection 服务但宿主未提供，会话可能无法创建'

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function safe<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** loader.entries() 的快照（fakes 可能没有 entries）；读取抛错原样上抛，由调用方决定怎么处理。 */
function loaderEntries(loader: LoaderReader): LoaderEntry[] {
  const read = loader?.entries
  return [...(typeof read === 'function' ? read.call(loader) : [])]
}

/**
 * 声明的行树（`config.plugins`）里是否有要求 subagentModelSelection 服务的 tool-subagent 行。
 * 分组行（`group: true`，config 是子行数组）递归看，与 applyRowPatches 同法。
 * 读不出或形状不符一律算不需要；对任意输入都不抛错。
 */
export function needsSubagentModelSelection(plugins: unknown): boolean {
  if (!Array.isArray(plugins)) return false
  for (const row of plugins as unknown[]) {
    if (!isRecord(row)) continue
    if (row.name === TOOL_SUBAGENT_MODULE && isRecord(row.config) && row.config.modelSelectionSettings === true) return true
    if (row.group === true && needsSubagentModelSelection(row.config)) return true
  }
  return false
}

/** 官方行：按树内 id 与模块名认（dsh-tui 的 isOfficial 同款），不看它在哪棵树——完整 id 的前缀取决于所在的树。 */
function isOfficial(entry: LoaderEntry | undefined): boolean {
  return entry?.options?.id === SUBAGENT_MODEL_SELECTION_ROW_ID && entry.options.name === SUBAGENT_MODEL_SELECTION_MODULE
}

/**
 * preset 声明需要 subagentModelSelection 时确保 Host scope 有它：宿主里没有官方行，就在 loader 根树补挂一行。
 *
 * 官方行在（被禁用的也算在）时什么都不做：行声明不声明、开不开是 profile 的决定，dsh-imi 只在它完全缺席时补位。
 * 任何一步没补上都只 warn，不抛出，不影响 dsh-imi 启动。
 *
 * @param deps.ctx 宿主 ctx（loader/effect/get）
 * @param deps.logger warn / info
 */
export async function mountSubagentModelSelectionRow(
  { ctx, logger }: { ctx: HostContext; logger: Logger },
): Promise<void> {
  const log = (level: 'warn' | 'info', message: string) => {
    try {
      logger[level](message)
    } catch {
      // Logging must not break preset setup.
    }
  }
  const loader = ctx.loader
  let entries: LoaderEntry[]
  try {
    entries = loaderEntries(loader)
  } catch (error) {
    log('warn', `${NEED_WARN}（读取宿主的行失败：${reasonOf(error)}）`)
    return
  }
  const official = entries.find(isOfficial)
  if (official !== undefined) {
    // disabled 的行不启动 fiber、不提供服务，老版 DSH 上会话照样建不起来；不替用户把禁用的行挂回来，只提示。
    if (safe(() => official.disabled === true, false)) log('warn', `${NEED_WARN}（官方行已禁用）`)
    return
  }
  if (typeof loader?.create !== 'function' || typeof loader.remove !== 'function' || typeof ctx.effect !== 'function') {
    log('warn', `${NEED_WARN}（宿主不能在运行时挂载该行）`)
    return
  }

  /** dsh-imi 挂的行 id；null = 现在没有挂着。 */
  let rowId: string | null = null
  /** 卸载 dsh-imi 挂的行；幂等。 */
  const unmount = (): void => {
    if (rowId === null) return
    const id = rowId
    rowId = null
    try {
      loader.remove(id)
    } catch (error) {
      log('warn', `dsh-imi: remove row "${id}" failed: ${reasonOf(error)}`)
    }
  }
  try {
    rowId = await loader.create({
      id: DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID,
      name: SUBAGENT_MODEL_SELECTION_MODULE,
    } as LoaderRowOptions)
    // 行与 dsh-imi 插件同寿；登记失败（如 fiber 已在挂载途中被卸载）时把挂上的行收回。
    ctx.effect(() => unmount)
  } catch (error) {
    log('warn', `${NEED_WARN}（挂载失败：${reasonOf(error)}）`)
    unmount()
    return
  }
  // loader.create 对「模块导入失败 / 插件 apply 失败」不抛错（宿主自己记 error，行停在未启动或 FAILED），
  // 所以要看服务是否真的有了；没有就收回，不留一行死的。
  const service = safe(() => (ctx as { get?: (name: string) => unknown }).get?.(SERVICE), undefined)
  if (service === undefined) {
    log('warn', `${NEED_WARN}（挂上的行未生效）`)
    unmount()
    return
  }
  log('info', `dsh-imi: preset 声明需要 ${SERVICE}，已补挂行 "${DSH_IMI_SUBAGENT_MODEL_SELECTION_ROW_ID}"`)
}
