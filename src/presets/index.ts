// Agent presets: official roster registration, preset-patch rows and the
// `/preset` choice. Zero DSH imports: the registry/loader/persistence services
// arrive through ctx, and the official declarations are static data generated
// by scripts/sync-presets.mjs.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { DEFINITIONS } from './definitions.js'
import { PRESET_PATCH_MODULE } from './meta.js'
import { PrefsStore } from '../window/prefs.js'
import type { Logger, HostContext, Agent, LoaderEntry } from '../host.js'

export { PRESET_PATCH_MODULE }

/** preset 定义（官方 roster 静态数据；形状取自 definitions 的元素类型）。 */
/** preset 定义（官方 roster 静态数据；行树处理走宽化 PresetRow 视图）。 */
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

function clone<T>(value: T): T {
  return structuredClone(value)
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

function resolveBaseUrl(ctx: HostContext, override: string | undefined): string {
  if (typeof override === 'string' && override !== '') return override
  const install = process.env.DSH_INSTALL_DIR
  if (typeof install === 'string' && install !== '') {
    return pathToFileURL(join(install, 'node_modules', '@deepseek-ai', 'dsh-base', '')).href
  }
  // Any dsh-base row's patch directory is a DSH-install-relative anchor, so
  // `createRequire(baseUrl)` can still resolve the preset's own packages.
  for (const entry of safe<LoaderEntry[]>(() => [...ctx.loader.entries()], [])) {
    const base = entry?.parent?.tree?.ctx?.baseUrl
    if (typeof base === 'string' && base.includes('/node_modules/')) return base
  }
  return ctx.baseUrl
}

function resolveSkillsDir(override: string | undefined): string | undefined {
  if (typeof override === 'string' && override !== '') return override
  const install = process.env.DSH_INSTALL_DIR
  if (typeof install === 'string' && install !== '') {
    const candidate = join(install, 'node_modules', '@deepseek-ai', 'dsh-agent-preset', 'skills')
    if (existsSync(candidate)) return candidate
  }
  try {
    const require = createRequire(process.argv[1] ?? import.meta.url)
    return join(dirname(require.resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')
  } catch {
    return undefined
  }
}

/**
 * The official standard/cordis presets derive the bundled dsh-doc skill
 * directory from the loader's `baseUrl`. dsh-imi registers the declaration
 * from its own module, so pin the same directory as a literal when it can be
 * resolved; otherwise leave the loader expression untouched.
 */
function pinSkillsDir(definition: PresetDefinition, skillsDir: string | undefined): PresetDefinition {
  if (skillsDir === undefined) return definition
  const walk = (rows: PresetRow[]): PresetRow[] => rows.map((row) => {
    if (row?.id === 'skill-filesystem' && isRecord(row.config)
      && Array.isArray((row.config as { customSkillDirs?: unknown }).customSkillDirs)) {
      return { ...row, config: { ...row.config, customSkillDirs: [skillsDir] } }
    }
    if (row?.group === true && Array.isArray(row.config)) {
      return { ...row, config: walk(row.config as PresetRow[]) }
    }
    return row
  })
  return { ...definition, plugins: walk(asRows(definition.plugins)) }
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
  return safe(() => agent.session.events.some(event => event?.type === 'turn/start'), false)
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
  select(agent: Agent | null, id: string): Promise<PresetSelectResult>
  available(): boolean
}

/**
 * Preset registration + `/preset` state. All methods are no-ops when the host
 * has no agent-preset registry (unit fakes and rosterless compositions).
 *
 * @param deps.ctx 宿主 ctx（agentPresets/loader/extend/effect）
 * @param [deps.config] 核心配置（默认 preset 名）
 * @param [deps.definitions] 官方 roster（默认 DEFINITIONS）
 * @param [deps.prefsDir] 偏好目录（测试注入）
 * @param [deps.baseUrl] loader baseUrl 覆盖（测试注入）
 * @param [deps.skillsDir] skills 目录覆盖（测试注入）
 */
export function createPresetController(
  {
    ctx, logger, config = {}, definitions = DEFINITIONS, prefsDir, baseUrl, skillsDir,
  }: {
    ctx: HostContext
    logger: Logger
    config?: { preset?: string }
    definitions?: readonly PresetDefinition[]
    prefsDir?: string
    baseUrl?: string
    skillsDir?: string
  } = {} as never,
): PresetController {
  if (ctx === null || typeof ctx !== 'object') throw new Error('createPresetController: missing ctx')
  const warn = warnWith(logger)
  const store = new PrefsStore(prefsDir ?? join(homedir(), '.dsh-imi'), { logger })
  let preferred: string | null = null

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
    const base = resolveBaseUrl(ctx, baseUrl)
    const skills = resolveSkillsDir(skillsDir)
    for (const definition of definitions) {
      if (declared.has(definition.id)) continue
      const patched = applyRowPatches(clone(definition), patches.get(definition.id), warn)
      const next = pinSkillsDir(patched, skills)
      try {
        const owner = typeof ctx.extend === 'function' ? ctx.extend({ baseUrl: base }) : ctx
        const service = typeof (owner as { get?: unknown }).get === 'function'
          ? ((owner as unknown as { get(name: string): unknown }).get('agentPresets') ?? registry())
          : registry()
        const dispose = await (service as RegistryView).register(next)
        if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
        declared.add(definition.id)
      } catch (error) {
        warn(`dsh-imi: register preset "${definition.id}" failed: ${reasonOf(error)}`)
      }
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
    select,
    available,
  }
}
