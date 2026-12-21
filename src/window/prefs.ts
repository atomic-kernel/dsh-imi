// 共享偏好：~/.dsh-imi/{model,effort,permission}.json 与 agent-preset.json。
// 窗口属性：~/.dsh-imi/window.json（/output-interval 与 /show-*）。
// cua 的 danger-full-access 开关：~/.dsh-imi/cua.json（/cua on|off 与 system-input 不在这里，
// 它们是 profile 里 ui-cua 行的配置，见 src/cua.ts）。
// 用户级共享；读取逐项回退；写入原地覆盖（best-effort，坏文件按缺失回退）；不写 cwd/session id/密码。
// 零 DSH import。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from '../host.js'

export const PREF_FILE = Object.freeze({
  model: 'model.json',
  effort: 'effort.json',
  permission: 'permission.json',
  preset: 'agent-preset.json',
  cua: 'cua.json',
})

export const WINDOW_FILE = 'window.json'

const DEFAULT_EFFORT = 'max'

/** 完整模型路由（provider+model 成对）。 */
export interface ModelRoute {
  provider: string
  model: string
}

/** readAll 产物（逐项回退后的偏好值）。 */
export interface Settings {
  model: ModelRoute | null
  effort: string | null
  permission: string | null
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== ''
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function parseModel(raw: unknown): ModelRoute | undefined {
  if (!isRecord(raw)) return undefined
  return nonEmpty(raw.provider) && nonEmpty(raw.model)
    ? { provider: raw.provider, model: raw.model }
    : undefined
}

export function parseEffort(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined
  return nonEmpty(raw.reasoningEffort) ? raw.reasoningEffort : undefined
}

export function parsePermission(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined
  return nonEmpty(raw.permissionPreset) ? raw.permissionPreset : undefined
}

export function parsePreset(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined
  return nonEmpty(raw.preset) ? raw.preset : undefined
}

/** `/cua danger-full-access` 开关；默认仍询问（与 DSH Web 一致）。 */
export interface CuaPrefs {
  /** 对 cua 不再询问（问卷应答者代答）。 */
  dangerFullAccess: boolean
}

export const CUA_DEFAULTS: Readonly<CuaPrefs> = Object.freeze({ dangerFullAccess: false })

/** 逐字段读取布尔值；缺失、损坏或非布尔的字段回默认值。 */
export function parseCua(raw: unknown): CuaPrefs {
  const record = isRecord(raw) ? raw : {}
  const flag = (key: keyof CuaPrefs): boolean => (typeof record[key] === 'boolean' ? record[key] : CUA_DEFAULTS[key]) as boolean
  return { dangerFullAccess: flag('dangerFullAccess') }
}

/** resolveSettings 的输入形状。 */
export interface ResolveSettingsRaw {
  model?: ModelRoute
  effort?: string
  permission?: string
}

export interface ResolveSettingsConfig {
  provider?: string
  model?: string
  reasoningEffort?: string
  permissionPreset?: string
}

export interface ResolveSettingsDefaults {
  selection?: { provider?: string; model?: string; reasoningEffort?: string }
  permissionPreset?: string
  presetNames?: Iterable<string>
}

/**
 * 逐项解析优先级：共享偏好 > profile 配置 > 默认 effort=max（model 仍退 DSH 默认）。
 * model 必须是完整对；permission 必须属于 presetNames；坏值静默回退。
 */
export function resolveSettings(
  raw: ResolveSettingsRaw = {},
  config: ResolveSettingsConfig = {},
  defaults: ResolveSettingsDefaults = {},
): Settings {
  const configRoute = nonEmpty(config.provider) && nonEmpty(config.model)
    ? { provider: config.provider, model: config.model }
    : undefined
  const selection = defaults.selection
  const defaultRoute = selection && nonEmpty(selection.provider) && nonEmpty(selection.model)
    ? { provider: selection.provider, model: selection.model }
    : undefined
  const rawRoute = raw.model && nonEmpty(raw.model.provider) && nonEmpty(raw.model.model)
    ? { provider: raw.model.provider, model: raw.model.model }
    : undefined
  const model = rawRoute ?? configRoute ?? defaultRoute

  const configEffort = nonEmpty(config.reasoningEffort) ? config.reasoningEffort : undefined
  const effort = raw.effort ?? configEffort ?? DEFAULT_EFFORT

  const names = defaults.presetNames === undefined ? undefined : new Set(defaults.presetNames)
  const usablePreset = (value: unknown): value is string =>
    nonEmpty(value) && (names === undefined || names.has(value))
  const permission = [raw.permission, config.permissionPreset, defaults.permissionPreset]
    .find(usablePreset)

  return {
    model: model ?? null,
    effort: effort ?? null,
    permission: permission ?? null,
  }
}

async function readJson(file: string, logger: Logger | undefined): Promise<unknown> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    const reason = error as { code?: string; message?: string }
    if (reason?.code !== 'ENOENT') {
      logger?.warn?.(`dsh-imi: read preference "${file}" failed: ${reason?.message ?? error}`)
    }
    return undefined
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    logger?.warn?.(`dsh-imi: parse preference "${file}" failed: ${(error as Error)?.message ?? error}`)
    return undefined
  }
}

/** 持久化的 window.json 原始对象（applyPersisted 逐字段校验）。 */
export type WindowRaw = Record<string, unknown> | undefined

export class PrefsStore {
  // declare：类型声明零 emit（erasable 纪律）；运行时赋值仅在构造器（与 .mjs 版一致）。
  declare readonly dir: string
  declare readonly logger: Logger | undefined

  /**
   * @param dir - 默认 ~/.dsh-imi；测试传临时目录。
   */
  constructor(dir: string, { logger }: { logger?: Logger } = {}) {
    this.dir = dir
    this.logger = logger
  }

  /** 永不抛。 */
  async readAll(): Promise<ResolveSettingsRaw> {
    const [model, effort, permission] = await Promise.all([
      readJson(join(this.dir, PREF_FILE.model), this.logger),
      readJson(join(this.dir, PREF_FILE.effort), this.logger),
      readJson(join(this.dir, PREF_FILE.permission), this.logger),
    ])
    const parsedModel = parseModel(model)
    return {
      model: parsedModel,
      effort: parseEffort(effort),
      permission: parsePermission(permission),
    }
  }

  async writeModel(route: ModelRoute): Promise<void> {
    await this.#write(PREF_FILE.model, { provider: route.provider, model: route.model })
  }

  async writeEffort(effort: string): Promise<void> {
    await this.#write(PREF_FILE.effort, { reasoningEffort: effort })
  }

  async writePermission(permissionPreset: string): Promise<void> {
    await this.#write(PREF_FILE.permission, { permissionPreset })
  }

  /** Persisted `/preset` choice; missing/corrupt reads never throw. */
  async readPreset(): Promise<string | undefined> {
    return parsePreset(await readJson(join(this.dir, PREF_FILE.preset), this.logger))
  }

  async writePreset(preset: string): Promise<void> {
    await this.#write(PREF_FILE.preset, { preset })
  }

  /** `/cua danger-full-access` 开关；缺失/损坏的文件按默认值，永不抛。 */
  async readCua(): Promise<CuaPrefs> {
    return parseCua(await readJson(join(this.dir, PREF_FILE.cua), this.logger))
  }

  async writeCua(prefs: CuaPrefs): Promise<void> {
    await this.#write(PREF_FILE.cua, { ...prefs })
  }

  /** Raw persisted window object; missing/corrupt reads resolve undefined. */
  async readWindow(): Promise<WindowRaw> {
    return readJson(join(this.dir, WINDOW_FILE), this.logger) as Promise<WindowRaw>
  }

  async writeWindow(value: unknown): Promise<void> {
    await this.#write(WINDOW_FILE, value)
  }

  // 原地覆盖，与 dsh-tui 的 model.json / effort.json 同法；不做 temp + rename。
  // Windows 下 rename 覆盖一个正被读取的目标会 EPERM（MoveFileEx REPLACE_EXISTING 语义；
  // libuv 打开句柄一律带 FILE_SHARE_DELETE，只有 rename 受影响），原地写没有这个问题。
  // 代价：进程在截断后、写完前被杀，或多进程并发原地写长度不同而交错，都会留下坏文件——
  // 读方按缺失回退默认值，下一次成功写即恢复。mode 只对新建文件生效。
  // 调用方均已 best-effort 捕获，真实错误（磁盘满、权限）照旧抛出由调用方 warn。
  async #write(name: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await writeFile(join(this.dir, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
}
