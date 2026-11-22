// /sessions 的“最近使用”索引：sessionId → epochMs。
// DSH header 只有 createdAt，因此由 dsh-imi 自己在 create/resume 成功时 best-effort 记录。
// 文件读失败/损坏回退 createdAt；写入原子替换；不阻塞会话生命周期。

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

export const MRU_FILE = 'last-used.json'
const MAX_RECENT = 10

export function parseMru(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return new Map()
  const map = new Map()
  for (const [id, value] of Object.entries(raw)) {
    if (typeof id === 'string' && id !== '' && typeof value === 'number'
        && Number.isFinite(value) && value >= 0) {
      map.set(id, value)
    }
  }
  return map
}

export class MruStore {
  /**
   * @param {string} file - last-used.json 绝对路径
   * @param {{now?:()=>number}} [options]
   */
  constructor(file, { now = Date.now, logger } = {}) {
    this.file = file
    this.now = now
    this.logger = logger
  }

  /** @returns {Promise<Map<string, number>>} 永不抛；坏文件按空。 */
  async read() {
    let text
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') this.logger?.warn?.(`dsh-imi: read MRU "${this.file}" failed: ${error?.message ?? error}`)
      return new Map()
    }
    try {
      return parseMru(JSON.parse(text))
    } catch (error) {
      this.logger?.warn?.(`dsh-imi: parse MRU "${this.file}" failed: ${error?.message ?? error}`)
      return new Map()
    }
  }

  /** best-effort：读-改-写；并发进程 last-write-wins，只影响排序。 */
  async touch(sessionId) {
    try {
      const map = await this.read()
      map.set(sessionId, this.now())
      await this.#write(Object.fromEntries(map))
      return true
    } catch (error) {
      this.logger?.warn?.(`dsh-imi: write MRU "${this.file}" failed: ${error?.message ?? error}`)
      return false
    }
  }

  async #write(value) {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    const temp = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' })
      await rename(temp, this.file)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }
}

/**
 * /sessions 与 /resume 序号共用的排序。
 * 过滤子 agent 会话；stamp = mru[id] ?? header.createdAt；stamp desc → createdAt desc → id asc；取 10。
 * @param {Array<{header:{id:string,cwd?:string,createdAt?:number,origin?:string}}>} snapshots
 * @param {Map<string, number>} mru
 * @param {string|null|undefined} currentId
 * @returns {Array<{id:string,cwd:string|null,current:boolean}>}
 */
export function recentSessions(snapshots, mru, currentId) {
  const list = Array.isArray(snapshots) ? snapshots : []
  return list
    .filter(snapshot => snapshot?.header?.origin !== 'subagent')
    .map((snapshot) => {
      const id = String(snapshot.header.id)
      const createdAt = Number.isFinite(snapshot.header.createdAt) ? snapshot.header.createdAt : 0
      return {
        id,
        cwd: typeof snapshot.header.cwd === 'string' && snapshot.header.cwd !== ''
          ? snapshot.header.cwd
          : null,
        createdAt,
        stamp: mru.get(id) ?? createdAt,
        current: id === currentId,
      }
    })
    .sort((a, b) => b.stamp - a.stamp || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .slice(0, MAX_RECENT)
    .map(({ id, cwd, current }) => ({ id, cwd, current }))
}

export { MAX_RECENT }
export function mruPath(prefsDir) {
  return join(prefsDir, MRU_FILE)
}
