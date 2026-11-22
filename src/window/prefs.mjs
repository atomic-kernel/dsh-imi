// 共享偏好：~/.dsh-imi/{model,effort,permission}.json 与 agent-preset.json。
// 用户级共享；读取逐项回退；写入同目录 temp + rename 原子替换；不写 cwd/session id/密码。
// 零 DSH import。

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

export const PREF_FILE = Object.freeze({
  model: 'model.json',
  effort: 'effort.json',
  permission: 'permission.json',
  preset: 'agent-preset.json',
})

const nonEmpty = value => typeof value === 'string' && value !== ''
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function parseModel(raw) {
  if (!isRecord(raw)) return undefined
  return nonEmpty(raw.provider) && nonEmpty(raw.model)
    ? { provider: raw.provider, model: raw.model }
    : undefined
}

export function parseEffort(raw) {
  if (!isRecord(raw)) return undefined
  return nonEmpty(raw.reasoningEffort) ? raw.reasoningEffort : undefined
}

export function parsePermission(raw) {
  if (!isRecord(raw)) return undefined
  return nonEmpty(raw.permissionPreset) ? raw.permissionPreset : undefined
}

export function parsePreset(raw) {
  if (!isRecord(raw)) return undefined
  return nonEmpty(raw.preset) ? raw.preset : undefined
}

/**
 * 逐项解析优先级：共享偏好 > profile 配置 > DSH 默认。
 * model 必须是完整对；permission 必须属于 presetNames；坏值静默回退。
 * @param {{model?:object, effort?:string, permission?:string}} raw - PrefsStore.readAll()
 * @param {{provider?:string, model?:string, reasoningEffort?:string, permissionPreset?:string}} config
 * @param {{selection?:{provider?:string,model?:string,reasoningEffort?:string},
 *          permissionPreset?:string, presetNames?:Iterable<string>}} defaults
 * @returns {{model?:{provider:string,model:string}, effort?:string, permission?:string}}
 */
export function resolveSettings(raw = {}, config = {}, defaults = {}) {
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
  const defaultEffort = nonEmpty(selection?.reasoningEffort) ? selection.reasoningEffort : undefined
  const effort = raw.effort ?? configEffort ?? defaultEffort

  const names = defaults.presetNames === undefined ? undefined : new Set(defaults.presetNames)
  const usablePreset = value => nonEmpty(value) && (names === undefined || names.has(value))
  const permission = [raw.permission, config.permissionPreset, defaults.permissionPreset]
    .find(usablePreset)

  return {
    model: model ?? null,
    effort: effort ?? null,
    permission: permission ?? null,
  }
}

async function readJson(file, logger) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') logger?.warn?.(`dsh-imi: read preference "${file}" failed: ${error?.message ?? error}`)
    return undefined
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    logger?.warn?.(`dsh-imi: parse preference "${file}" failed: ${error?.message ?? error}`)
    return undefined
  }
}

export class PrefsStore {
  /**
   * @param {string} dir - 默认 ~/.dsh-imi；测试传临时目录。
   * @param {{logger?:{warn?:Function}}} [options]
   */
  constructor(dir, { logger } = {}) {
    this.dir = dir
    this.logger = logger
  }

  /** @returns {Promise<{model?:object, effort?:string, permission?:string}>} 永不抛。 */
  async readAll() {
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

  async writeModel(route) {
    await this.#writeAtomic(PREF_FILE.model, { provider: route.provider, model: route.model })
  }

  async writeEffort(effort) {
    await this.#writeAtomic(PREF_FILE.effort, { reasoningEffort: effort })
  }

  async writePermission(permissionPreset) {
    await this.#writeAtomic(PREF_FILE.permission, { permissionPreset })
  }

  /** Persisted `/preset` choice; missing/corrupt reads never throw. */
  async readPreset() {
    return parsePreset(await readJson(join(this.dir, PREF_FILE.preset), this.logger))
  }

  async writePreset(preset) {
    await this.#writeAtomic(PREF_FILE.preset, { preset })
  }

  async #writeAtomic(name, value) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const file = join(this.dir, name)
    const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      await rename(temp, file)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }
}
