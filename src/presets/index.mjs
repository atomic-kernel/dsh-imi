// Agent presets: official roster registration, preset-patch rows and the
// `/preset` choice. Zero DSH imports: the registry/loader/persistence services
// arrive through ctx, and the official declarations are static data generated
// by scripts/sync-presets.mjs.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { DEFINITIONS } from './definitions.mjs'
import { PRESET_PATCH_MODULE } from './meta.mjs'
import { PrefsStore } from '../window/prefs.mjs'

export { PRESET_PATCH_MODULE }

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safe(read, fallback) {
  try {
    return read()
  } catch {
    return fallback
  }
}

function clone(value) {
  return structuredClone(value)
}

function warnWith(logger) {
  return (message) => {
    try {
      logger?.warn?.(message)
    } catch {
      // Logging must not break preset setup.
    }
  }
}

/**
 * Collect `{ preset: { rowId: replacementConfig } }` from active loader rows.
 * Invalid rows are ignored with a warning, matching dsh-tui.
 */
export function readPresetPatches(loader, warn = () => {}) {
  const patches = new Map()
  let entries
  try {
    entries = [...(loader?.entries?.() ?? [])]
  } catch (error) {
    warn(`dsh-imi: read preset-patch rows failed: ${reasonOf(error)}`)
    return patches
  }
  for (const entry of entries) {
    if (safe(() => entry?.disabled === true, true)) continue
    if (entry?.options?.name !== PRESET_PATCH_MODULE) continue
    const config = entry.options.config
    if (!isRecord(config) || typeof config.preset !== 'string' || config.preset === ''
      || !isRecord(config.config)) {
      warn('dsh-imi: ignoring a preset-patch row without `preset` and a `config` map')
      continue
    }
    const target = patches.get(config.preset) ?? new Map()
    for (const [id, value] of Object.entries(config.config)) target.set(id, value)
    patches.set(config.preset, target)
  }
  return patches
}

/** Copy an entry list, replacing the named rows' `config` wholesale; nested groups included. */
function withRowConfigs(rows, configs, matched) {
  return rows.map((row) => {
    if (typeof row?.id === 'string' && configs.has(row.id)) {
      matched.add(row.id)
      return { ...row, config: configs.get(row.id) }
    }
    if (row?.group === true && Array.isArray(row.config)) {
      return { ...row, config: withRowConfigs(row.config, configs, matched) }
    }
    return row
  })
}

/** Apply one preset's `{ rowId: config }` map. Unknown row ids warn, like dsh-tui. */
export function applyRowPatches(definition, configs, warn = () => {}) {
  if (configs === undefined || configs.size === 0) return definition
  const matched = new Set()
  const plugins = withRowConfigs(definition.plugins, configs, matched)
  for (const id of configs.keys()) {
    if (!matched.has(id)) warn(`dsh-imi: preset-patch row "${id}" not found in preset "${definition.id}"`)
  }
  return { ...definition, plugins }
}

function resolveBaseUrl(ctx, override) {
  if (typeof override === 'string' && override !== '') return override
  const install = process.env.DSH_INSTALL_DIR
  if (typeof install === 'string' && install !== '') {
    return pathToFileURL(join(install, 'node_modules', '@deepseek-ai', 'dsh-base', '')).href
  }
  // Any dsh-base row's patch directory is a DSH-install-relative anchor, so
  // `createRequire(baseUrl)` can still resolve the preset's own packages.
  for (const entry of safe(() => [...ctx.loader.entries()], [])) {
    const base = entry?.parent?.tree?.ctx?.baseUrl
    if (typeof base === 'string' && base.includes('/node_modules/')) return base
  }
  return ctx.baseUrl
}

function resolveSkillsDir(override) {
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
function pinSkillsDir(definition, skillsDir) {
  if (skillsDir === undefined) return definition
  const walk = (rows) => rows.map((row) => {
    if (row?.id === 'skill-filesystem' && isRecord(row.config)
      && Array.isArray(row.config.customSkillDirs)) {
      return { ...row, config: { ...row.config, customSkillDirs: [skillsDir] } }
    }
    if (row?.group === true && Array.isArray(row.config)) {
      return { ...row, config: walk(row.config) }
    }
    return row
  })
  return { ...definition, plugins: walk(definition.plugins) }
}

/** Read the last recorded selection, falling back to the session header. */
export async function readRecordedPreset(ctx, sessionId) {
  const persistence = ctx?.sessionPersistence
  if (persistence === undefined || typeof persistence.open !== 'function') return undefined
  let handle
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

function sessionStarted(ctx, agent) {
  const boundary = safe(() => ctx.agents.turnBoundaryOf(agent.session), undefined)
  if (boundary !== undefined) return boundary.openTurnStartSeq !== null || boundary.lastTurn > 0
  return safe(() => agent.session.events.some(event => event?.type === 'turn/start'), false)
}

/**
 * Preset registration + `/preset` state. All methods are no-ops when the host
 * has no agent-preset registry (unit fakes and rosterless compositions).
 *
 * @param {{ctx:object, logger:object, config?:object, definitions?:object[], prefsDir?:string,
 *   baseUrl?:string, skillsDir?:string}} deps
 */
export function createPresetController({
  ctx, logger, config = {}, definitions = DEFINITIONS, prefsDir, baseUrl, skillsDir,
} = {}) {
  if (ctx === null || typeof ctx !== 'object') throw new Error('createPresetController: missing ctx')
  const warn = warnWith(logger)
  const store = new PrefsStore(prefsDir ?? join(homedir(), '.dsh-imi'), { logger })
  let preferred = null

  const registry = () => ctx.agentPresets
  const available = () => registry() !== undefined
    && typeof registry().register === 'function'
    && typeof registry().mount === 'function'

  async function reload() {
    try {
      preferred = await store.readPreset() ?? null
    } catch (error) {
      warn(`dsh-imi: read preset preference failed: ${reasonOf(error)}`)
      preferred = null
    }
    return preferred
  }

  function defaultId() {
    return preferred
      ?? (typeof config.preset === 'string' && config.preset !== '' ? config.preset : undefined)
      ?? safe(() => registry()?.defaultId, undefined)
      ?? null
  }

  function current(agent) {
    if (agent !== null && agent !== undefined) {
      const recorded = safe(() => registry()?.presetForSession(agent.session), undefined)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    }
    return defaultId()
  }

  async function list() {
    if (!available()) return []
    try {
      return await registry().list()
    } catch (error) {
      warn(`dsh-imi: list presets failed: ${reasonOf(error)}`)
      return []
    }
  }

  async function usableId(id) {
    const candidates = []
    const remember = (value) => {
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
    return candidates[0]
  }

  async function persist(id) {
    try {
      await store.writePreset(id)
      preferred = id
      return true
    } catch (error) {
      warn(`dsh-imi: write preset preference failed: ${reasonOf(error)}`)
      return false
    }
  }

  async function init() {
    await reload()
    if (!available()) {
      warn('dsh-imi: agentPresets unavailable; preset registration skipped')
      return
    }

    let declared = new Set()
    try {
      declared = new Set((await registry().list()).map(preset => preset.id))
    } catch (error) {
      warn(`dsh-imi: read preset roster failed: ${reasonOf(error)}`)
    }

    const patches = readPresetPatches(ctx.loader, warn)
    const base = resolveBaseUrl(ctx, baseUrl)
    const skills = resolveSkillsDir(skillsDir)
    for (const definition of definitions) {
      if (declared.has(definition.id)) continue
      const patched = applyRowPatches(clone(definition), patches.get(definition.id), warn)
      const next = pinSkillsDir(patched, skills)
      try {
        const owner = typeof ctx.extend === 'function' ? ctx.extend({ baseUrl: base }) : ctx
        const service = typeof owner.get === 'function'
          ? owner.get('agentPresets') ?? registry()
          : registry()
        const dispose = await service.register(next)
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

  async function createOptions() {
    if (!available()) return {}
    const id = await usableId(defaultId())
    return {
      agentPreset: id,
      setup: async (agentCtx) => {
        await registry().mount(agentCtx, id)
      },
    }
  }

  async function resumeOptions(sessionId) {
    if (!available()) return {}
    let id = await readRecordedPreset(ctx, sessionId)
    if (typeof id !== 'string' || id === '') id = await usableId(defaultId())
    return {
      setup: async (agentCtx) => {
        await registry().mount(agentCtx, id)
      },
    }
  }

  async function select(agent, id) {
    if (!available()) return { code: 'unavailable' }
    let preset
    try {
      preset = await registry().resolve(id)
    } catch {
      return { code: 'not-found', id }
    }
    if (preset?.broken !== undefined) return { code: 'broken', id: preset?.id ?? id, reason: preset.broken }

    const target = preset?.id ?? id
    const recorded = agent === null || agent === undefined
      ? null
      : safe(() => registry().presetForSession(agent.session), null)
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
        if (error?.code === 'agent-preset/locked' || /already started/iu.test(reasonOf(error))) {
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
