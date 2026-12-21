// Agent presets: official roster registration, preset-patch rows and the
// `/preset` choice. Zero DSH imports: the registry/loader/persistence services
// arrive through ctx. Official declarations are read at runtime from the
// installed DSH (`@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`, the
// dsh-tui approach): `!!js` scalars stay unevaluated, and the registering ctx
// is extended with the yml path as baseUrl so loader expressions and row
// package resolution anchor to the host install. No generated data to keep
// in sync across DSH upgrades.

import { createRequire } from 'node:module'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { parse } from 'yaml'

import { PRESET_IDS, PRESET_PATCH_MODULE } from './meta.js'
import { PrefsStore } from '../window/prefs.js'
import type { Logger, HostContext, Agent, LoaderEntry } from '../host.js'

export { PRESET_IDS, PRESET_PATCH_MODULE }

/** preset 定义（上游 yml 的 config 形状；行树处理走宽化 PresetRow 视图）。 */
export interface PresetDefinition {
  id: string
  plugins: readonly unknown[]
  [key: string]: unknown
}

/** 声明里的插件行（rowId → config 替换；行树是宿主声明形状的宽化视图）。 */
export interface PresetRow {
  id?: string
  name?: string
  disabled?: unknown
  group?: boolean
  isolate?: boolean
  config?: unknown
  [key: string]: unknown
}

/** 宽化的行树（替换/穿透产物；register 接受原始形状，这里只做视图收窄）。 */
function asRows(plugins: readonly unknown[]): PresetRow[] {
  return plugins as PresetRow[]
}

/** registry.list/resolve 的返回视图。 */
interface PresetInfo {
  id?: string
  broken?: string
  [key: string]: unknown
}

/** loader 行视图（preset-patch 行读取面）。 */
interface LoaderRow {
  disabled?: boolean
  options?: { name?: string; config?: unknown }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safe<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

function warnWith(logger: Logger | undefined): (message: string) => void {
  return (message: string) => {
    try {
      logger?.warn?.(message)
    } catch {
      // Logging must not break preset setup.
    }
  }
}

/** loader 使用面（readPresetPatches 只读 entries）。 */
export interface PatchLoader {
  entries?(): Iterable<LoaderRow>
}

/**
 * Collect `{ preset: { rowId: replacementConfig } }` from active loader rows.
 * Invalid rows are ignored with a warning, matching dsh-tui.
 */
export function readPresetPatches(
  loader: PatchLoader | undefined,
  warn: (message: string) => void = () => {},
): Map<string, Map<string, unknown>> {
  const patches = new Map<string, Map<string, unknown>>()
  let entries: LoaderRow[]
  try {
    entries = [...(loader?.entries?.() ?? [])]
  } catch (error) {
    warn(`dsh-imi: read preset-patch rows failed: ${reasonOf(error)}`)
    return patches
  }
  for (const entry of entries) {
    if (safe(() => entry?.disabled === true, true)) continue
    if (entry?.options?.name !== PRESET_PATCH_MODULE) continue
    const config = entry.options?.config
    if (!isRecord(config) || typeof config.preset !== 'string' || config.preset === ''
      || !isRecord(config.config)) {
      warn('dsh-imi: ignoring a preset-patch row without `preset` and a `config` map')
      continue
    }
    const target = patches.get(config.preset) ?? new Map<string, unknown>()
    for (const [id, value] of Object.entries(config.config)) target.set(id, value)
    patches.set(config.preset, target)
  }
  return patches
}

/** Copy an entry list, replacing the named rows' `config` wholesale; nested groups included. */
function withRowConfigs(
  rows: PresetRow[],
  configs: Map<string, unknown>,
  matched: Set<string>,
): PresetRow[] {
  return rows.map((row) => {
    if (typeof row?.id === 'string' && configs.has(row.id)) {
      matched.add(row.id)
      return { ...row, config: configs.get(row.id) }
    }
    if (row?.group === true && Array.isArray(row.config)) {
      return { ...row, config: withRowConfigs(row.config as PresetRow[], configs, matched) }
    }
    return row
  })
}

/** Apply one preset's `{ rowId: config }` map. Unknown row ids warn, like dsh-tui. */
export function applyRowPatches(
  definition: PresetDefinition,
  configs: Map<string, unknown> | undefined,
  warn: (message: string) => void = () => {},
): PresetDefinition {
  if (configs === undefined || configs.size === 0) return definition
  const matched = new Set<string>()
  const plugins = withRowConfigs(asRows(definition.plugins), configs, matched)
  for (const id of configs.keys()) {
    if (!matched.has(id)) warn(`dsh-imi: preset-patch row "${id}" not found in preset "${definition.id}"`)
  }
  return { ...definition, plugins }
}

// ---------------------------------------------------------------- upstream declarations

/**
 * Read one upstream preset declaration（dsh-tui `readPresetPatch` 的移植）：
 * parse the yml with the `!!js` custom tag preserved as `{ __jsExpr }` —
 * unevaluated, only the owning plugin loader may evaluate it — then shape
 * check. Throws on an invalid declaration.
 */
export function readPresetPatch(path: string): PresetDefinition {
  const patches: unknown = parse(readFileSync(path, 'utf8'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => ({ __jsExpr: value }) }],
  })
  if (Array.isArray(patches) && patches.length === 1) {
    const row = (patches[0] as { insert?: Array<{ name?: unknown; config?: unknown }> | undefined })?.insert?.[0]
    const config = row?.config as { id?: unknown; plugins?: unknown } | undefined
    if (row?.name === '@deepseek-ai/dsh-agent-preset'
      && typeof config?.id === 'string' && Array.isArray(config?.plugins)) {
      return config as PresetDefinition
    }
  }
  throw new Error(`dsh-imi: invalid upstream preset declaration: ${path}`)
}

/**
 * 宿主安装锚点（定位装在哪的 DSH），按命中概率排序：
 * profileContext.installAnchor → DSH_INSTALL_DIR → 插件 baseUrl → loader 行。
 * 插件经 `dsh plugin add` 装进 profile 树，profile pnpm 里没有 dsh-web-app；dsh 进程内
 * 宿主有解析拦截可补上（research/dsh-profile-resolution.md），但裸 node 的测试链没有——
 * 所以第一锚点取宿主自己提供的 `profileContext`（profile boot 在 hostCtx 上 provide；
 * `installAnchor` = `<安装>/package.json`，dsh-shell-env 派生 DSH_INSTALL_DIR 用同一事实源），
 * 任何安装形态、进程内外都指向宿主自己的 yml。
 */
function installAnchors(ctx: HostContext): string[] {
  const anchors: string[] = []
  const profileContext = safe(
    () => (ctx as { get?: (name: string) => unknown }).get?.('profileContext'),
    undefined,
  ) as { installAnchor?: unknown } | undefined
  if (typeof profileContext?.installAnchor === 'string' && profileContext.installAnchor !== '') {
    anchors.push(profileContext.installAnchor)
  }
  const install = process.env.DSH_INSTALL_DIR
  if (typeof install === 'string' && install.trim() !== '') {
    anchors.push(join(install.trim(), 'package.json'))
  }
  if (typeof ctx.baseUrl === 'string' && ctx.baseUrl !== '') anchors.push(ctx.baseUrl)
  // 任意 dsh-base 行的安装相对锚（含 /node_modules/ 的 baseUrl）。
  for (const entry of safe<LoaderEntry[]>(() => [...ctx.loader.entries()], [])) {
    const base = entry?.parent?.tree?.ctx?.baseUrl
    if (typeof base === 'string' && base.includes('/node_modules/') && !anchors.includes(base)) anchors.push(base)
  }
  return anchors
}

/**
 * Resolve one upstream preset yml from the installed DSH: try every install
 * anchor in order. Returns undefined when none resolves the spec (a host
 * without `@deepseek-ai/dsh-web-app`, or an unexpected install layout).
 */
export function resolvePresetYml(ctx: HostContext, id: string): string | undefined {
  const spec = `@deepseek-ai/dsh-web-app/presets/${id}.patch.yml`
  for (const anchor of installAnchors(ctx)) {
    try {
      return createRequire(anchor).resolve(spec)
    } catch {
      // next anchor
    }
  }
  return undefined
}

/** 持久化 handle 视图（readRecordedPreset 消费面）。 */
interface PersistenceHandle {
  header?: { agentPreset?: unknown }
  read(): Promise<{ events?: Array<{ type?: string; data?: { agentPreset?: unknown } }> }>
  close(): Promise<void>
}

/** 读取面扩展的 persistence（host.ts 的 SessionPersistenceService + open）。 */
interface PersistenceWithOpen {
  list(): Promise<unknown[]>
  open(sessionId: string, access: 'read'): Promise<PersistenceHandle>
}

/** Read the last recorded selection, falling back to the session header. */
export async function readRecordedPreset(ctx: HostContext, sessionId: string): Promise<string | undefined> {
  const persistence = ctx?.sessionPersistence as PersistenceWithOpen | undefined
  if (persistence === undefined || typeof persistence.open !== 'function') return undefined
  let handle: PersistenceHandle | undefined
  try {
    handle = await persistence.open(sessionId, 'read')
    let selected = typeof handle?.header?.agentPreset === 'string' ? handle.header.agentPreset : undefined
    const read = await handle.read()
    for (const event of Array.isArray(read?.events) ? read.events : []) {
      const value = event?.type === 'agent-preset/selected' ? event.data?.agentPreset : undefined
      if (typeof value === 'string' && value !== '') selected = value
    }
    return selected
  } catch {
    return undefined
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

function sessionStarted(ctx: HostContext, agent: Agent): boolean {
  const boundary = safe(() => ctx.agents.turnBoundaryOf(agent.session), undefined)
  if (boundary !== undefined) return boundary.openTurnStartSeq !== null || boundary.lastTurn > 0
  return safe(() => (Array.isArray(agent.session.events)
    ? agent.session.events.some(event => event?.type === 'turn/start')
    : false), false)
}

/** /preset 结构化结果（discriminated by code；input 消费）。 */
export type PresetSelectResult =
  | { code: 'unavailable' }
  | { code: 'not-found'; id: string }
  | { code: 'broken'; id: string; reason: string }
  | { code: 'same'; id: string; saved: boolean }
  | { code: 'saved'; id: string; saved: boolean }
  | { code: 'switched'; id: string; saved: boolean }
  | { code: 'locked'; id: string; current: string | null; saved: boolean }
  | { code: 'failed'; id: string; reason: string }

/** registry 使用面（ctx.agentPresets 的完整调用集）。 */
interface RegistryView {
  register(definition: PresetDefinition): Promise<() => void>
  mount?(agentCtx: unknown, preset: string): Promise<void>
  list(): Promise<PresetInfo[]>
  resolve(id: string): Promise<PresetInfo>
  select(agent: Agent, id: string): Promise<string>
  presetForSession?(session: Agent['session']): string
  defaultId?: string
}

/** createOptions/resumeOptions 产物（session controller 消费面）。 */
export interface PresetCreateOptions {
  agentPreset?: string
  setup?: (agentCtx: unknown) => Promise<void>
}

export interface PresetController {
  init(): Promise<void>
  reload(): Promise<string | null>
  list(): Promise<PresetInfo[]>
  current(agent: Agent | null): string | null
  defaultId(): string | null
  createOptions(): Promise<PresetCreateOptions>
  resumeOptions(sessionId: string): Promise<{ setup?: (agentCtx: unknown) => Promise<void> }>
  /** rewind/fork/tree 的新分支：挂来源会话记录的 preset（recorded 为空回退默认）。 */
  seededCreateOptions(recorded: string | undefined): Promise<PresetCreateOptions>
  select(agent: Agent | null, id: string): Promise<PresetSelectResult>
  available(): boolean
}

/** 上游声明读取结果：definition + 注册锚（yml 路径；测试注入可省略 path）。 */
export interface UpstreamDeclaration {
  path?: string
  definition: PresetDefinition
}

/**
 * Preset registration + `/preset` state. All methods are no-ops when the host
 * has no agent-preset registry (unit fakes and rosterless compositions).
 * Upstream declarations are read from the installed DSH at init time.
 *
 * @param deps.ctx 宿主 ctx（agentPresets/loader/extend/effect）
 * @param [deps.config] 核心配置（默认 preset 名）
 * @param [deps.readDeclaration] 声明读取接缝（默认从宿主安装 yml 解析；测试注入）
 * @param [deps.prefsDir] 偏好目录（测试注入）
 */
export function createPresetController(
  {
    ctx, logger, config = {}, readDeclaration, prefsDir,
  }: {
    ctx: HostContext
    logger: Logger
    config?: { preset?: string }
    readDeclaration?: (id: string) => UpstreamDeclaration | undefined
    prefsDir?: string
  } = {} as never,
): PresetController {
  if (ctx === null || typeof ctx !== 'object') throw new Error('createPresetController: missing ctx')
  const warn = warnWith(logger)
  const store = new PrefsStore(prefsDir ?? join(homedir(), '.dsh-imi'), { logger })
  let preferred: string | null = null

  const readUpstream = (id: string): UpstreamDeclaration | undefined => {
    const path = resolvePresetYml(ctx, id)
    if (path === undefined) {
      warn(`dsh-imi: cannot locate preset declaration "${id}.patch.yml" in the DSH install`)
      return undefined
    }
    return { path, definition: readPresetPatch(path) }
  }
  const readOne = readDeclaration ?? readUpstream

  const registry = (): RegistryView => ctx.agentPresets as unknown as RegistryView
  const available = (): boolean => registry() !== undefined
    && typeof registry().register === 'function'
    && typeof registry().mount === 'function'

  async function reload(): Promise<string | null> {
    try {
      preferred = await store.readPreset() ?? null
    } catch (error) {
      warn(`dsh-imi: read preset preference failed: ${reasonOf(error)}`)
      preferred = null
    }
    return preferred
  }

  function defaultId(): string | null {
    return preferred
      ?? (typeof config.preset === 'string' && config.preset !== '' ? config.preset : undefined)
      ?? safe(() => registry()?.defaultId, undefined)
      ?? null
  }

  function current(agent: Agent | null): string | null {
    if (agent !== null && agent !== undefined) {
      const recorded = safe(() => registry()?.presetForSession?.(agent.session), undefined)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    }
    return defaultId()
  }

  async function list(): Promise<PresetInfo[]> {
    if (!available()) return []
    try {
      return await registry().list()
    } catch (error) {
      warn(`dsh-imi: list presets failed: ${reasonOf(error)}`)
      return []
    }
  }

  async function usableId(id: string | undefined): Promise<string> {
    const candidates: string[] = []
    const remember = (value: unknown) => {
      if (typeof value === 'string' && value !== '' && !candidates.includes(value)) candidates.push(value)
    }
    remember(typeof id === 'string' && id !== '' ? id : defaultId())
    remember(config.preset)
    remember(safe(() => registry().defaultId, undefined))
    if (candidates.length === 0) throw new Error('no agent preset is configured')

    for (const wanted of candidates) {
      try {
        const preset = await registry().resolve(wanted)
        if (preset?.broken === undefined) return preset?.id ?? wanted
        warn(`dsh-imi: preset "${wanted}" is unavailable: ${preset.broken}`)
      } catch (error) {
        warn(`dsh-imi: resolve preset "${wanted}" failed: ${reasonOf(error)}`)
      }
    }
    return candidates[0] as string
  }

  async function persist(id: string): Promise<boolean> {
    try {
      await store.writePreset(id)
      preferred = id
      return true
    } catch (error) {
      warn(`dsh-imi: write preset preference failed: ${reasonOf(error)}`)
      return false
    }
  }

  async function init(): Promise<void> {
    await reload()
    if (!available()) {
      warn('dsh-imi: agentPresets unavailable; preset registration skipped')
      return
    }

    let declared = new Set<string>()
    try {
      declared = new Set((await registry().list()).map(preset => preset.id).filter((id): id is string => typeof id === "string"))
    } catch (error) {
      warn(`dsh-imi: read preset roster failed: ${reasonOf(error)}`)
    }

    const patches = readPresetPatches(ctx.loader as unknown as PatchLoader, warn)
    let resolved = 0
    for (const id of PRESET_IDS) {
      if (declared.has(id)) continue
      try {
        const upstream = readOne(id)
        if (upstream === undefined || upstream === null) continue // 读取方已 warn
        resolved += 1
        const next = applyRowPatches(upstream.definition, patches.get(id), warn)
        // 注册锚 = yml 自身路径（dsh-tui 同款）：行内 __jsExpr 与行插件名解析
        // 都落在宿主安装树内。无 path（测试注入）时不 extend，直接用 ctx。
        const owner = typeof upstream.path === 'string' && typeof ctx.extend === 'function'
          ? ctx.extend({ baseUrl: pathToFileURL(upstream.path).href })
          : ctx
        const service = typeof (owner as { get?: unknown }).get === 'function'
          ? ((owner as unknown as { get(name: string): unknown }).get('agentPresets') ?? registry())
          : registry()
        const dispose = await (service as RegistryView).register(next)
        if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
        declared.add(id)
      } catch (error) {
        warn(`dsh-imi: register preset "${id}" failed: ${reasonOf(error)}`)
      }
    }
    if (resolved === 0 && declared.size === 0) {
      warn('dsh-imi: no preset declarations available; preset roster is empty')
    }
    for (const preset of patches.keys()) {
      if (!declared.has(preset)) warn(`dsh-imi: preset-patch names an unknown preset "${preset}"`)
    }
  }

  async function createOptions(): Promise<PresetCreateOptions> {
    if (!available()) return {}
    const id = await usableId(defaultId() ?? undefined)
    return {
      agentPreset: id,
      setup: async (agentCtx: unknown) => {
        await registry().mount!(agentCtx, id)
      },
    }
  }

  async function resumeOptions(sessionId: string): Promise<{ setup?: (agentCtx: unknown) => Promise<void> }> {
    if (!available()) return {}
    let id = await readRecordedPreset(ctx, sessionId)
    if (typeof id !== 'string' || id === '') id = await usableId(defaultId() ?? undefined)
    return {
      setup: async (agentCtx: unknown) => {
        await registry().mount!(agentCtx, id)
      },
    }
  }

  /** 挂来源会话记录的 preset；recorded 缺失/为空时与 createOptions 同路（默认）。 */
  async function seededCreateOptions(recorded: string | undefined): Promise<PresetCreateOptions> {
    if (!available()) return {}
    const id = typeof recorded === 'string' && recorded !== ''
      ? recorded
      : await usableId(defaultId() ?? undefined)
    return {
      agentPreset: id,
      setup: async (agentCtx: unknown) => {
        await registry().mount!(agentCtx, id)
      },
    }
  }

  async function select(agent: Agent | null, id: string): Promise<PresetSelectResult> {
    if (!available()) return { code: 'unavailable' }
    let preset: PresetInfo | undefined
    try {
      preset = await registry().resolve(id)
    } catch {
      return { code: 'not-found', id }
    }
    if (preset?.broken !== undefined) return { code: 'broken', id: preset?.id ?? id, reason: preset.broken }

    const target = preset?.id ?? id
    const recorded = agent === null || agent === undefined
      ? null
      : safe(() => registry().presetForSession?.(agent.session) ?? null, null)
    if (recorded === target) {
      const saved = await persist(target)
      return { code: 'same', id: target, saved }
    }
    if (agent === null || agent === undefined) {
      const saved = await persist(target)
      return { code: 'saved', id: target, saved }
    }
    if (!sessionStarted(ctx, agent)) {
      try {
        const mounted = await registry().select(agent, target)
        const saved = await persist(mounted)
        return { code: 'switched', id: mounted, saved }
      } catch (error) {
        // A turn can start between the local check and registry.select().
        // The registry's locked answer still means: save as next default.
        const code = (error as { code?: string })?.code
        if (code === 'agent-preset/locked' || /already started/iu.test(reasonOf(error))) {
          const saved = await persist(target)
          return { code: 'locked', id: target, current: recorded, saved }
        }
        return { code: 'failed', id: target, reason: reasonOf(error) }
      }
    }
    const saved = await persist(target)
    return { code: 'locked', id: target, current: recorded, saved }
  }

  return {
    init,
    reload,
    list,
    current,
    defaultId,
    createOptions,
    resumeOptions,
    seededCreateOptions,
    select,
    available,
  }
}
