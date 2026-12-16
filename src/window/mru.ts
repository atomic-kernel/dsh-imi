// /sessions 的“最近使用”索引：sessionId → epochMs。
// DSH header 只有 createdAt，因此由 dsh-imi 自己在 create/resume 成功时 best-effort 记录。
// 文件读失败/损坏回退 createdAt；写入原子替换；不阻塞会话生命周期。

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { Logger } from '../host.js'

export const MRU_FILE = 'last-used.json'

export function parseMru(raw: unknown): Map<string, number> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return new Map()
  const map = new Map<string, number>()
  for (const [id, value] of Object.entries(raw)) {
    if (typeof id === 'string' && id !== '' && typeof value === 'number'
        && Number.isFinite(value) && value >= 0) {
      map.set(id, value)
    }
  }
  return map
}

/** MRU 持久化句柄（logger.warn 可选：测试注入 fake logger）。 */
export interface MruOptions {
  now?: () => number
  logger?: Logger
}

export class MruStore {
  // declare：类型声明零 emit（erasable 纪律）；运行时赋值仅在构造器（与 .mjs 版一致）。
  declare readonly file: string
  declare readonly now: () => number
  declare readonly logger: Logger | undefined

  /** @param file - last-used.json 绝对路径 */
  constructor(file: string, { now = Date.now, logger }: MruOptions = {}) {
    this.file = file
    this.now = now
    this.logger = logger
  }

  /** 永不抛；坏文件按空。 */
  async read(): Promise<Map<string, number>> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      const reason = (error as { code?: string; message?: string })
      if (reason?.code !== 'ENOENT') {
        this.logger?.warn?.(`dsh-imi: read MRU "${this.file}" failed: ${reason?.message ?? error}`)
      }
      return new Map()
    }
    try {
      return parseMru(JSON.parse(text))
    } catch (error) {
      this.logger?.warn?.(`dsh-imi: parse MRU "${this.file}" failed: ${(error as Error)?.message ?? error}`)
      return new Map()
    }
  }

  /** best-effort：读-改-写；并发进程 last-write-wins，只影响排序。 */
  async touch(sessionId: string): Promise<boolean> {
    try {
      const map = await this.read()
      map.set(sessionId, this.now())
      await this.#write(Object.fromEntries(map))
      return true
    } catch (error) {
      this.logger?.warn?.(`dsh-imi: write MRU "${this.file}" failed: ${(error as Error)?.message ?? error}`)
      return false
    }
  }

  async #write(value: Record<string, number>): Promise<void> {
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

/** sessionPersistence.list() 快照视图（mru 消费面）。 */
export interface MruSnapshotHeader {
  id: string
  cwd?: string
  createdAt?: number
  origin?: string
}

export interface MruSnapshot {
  header: MruSnapshotHeader
}

export interface RecentSession {
  id: string
  cwd: string | null
  current: boolean
}

/**
 * /sessions 窗口与 /resume 序号共用的**全量**排序（全局坐标基座，不截断）。
 * 过滤子 agent 会话；stamp = mru[id] ?? header.createdAt；stamp desc → createdAt desc → id asc。
 * 窗口裁剪（/sessions 的数量/区间参数）由 controller 在排序后应用。
 */
export function recentSessions(
  snapshots: readonly MruSnapshot[] | unknown,
  mru: Map<string, number>,
  currentId: string | null | undefined,
): RecentSession[] {
  const list = Array.isArray(snapshots) ? snapshots as MruSnapshot[] : []
  return list
    .filter(snapshot => snapshot?.header?.origin !== 'subagent')
    .map((snapshot) => {
      const id = String(snapshot.header.id)
      const createdRaw = snapshot.header.createdAt
      const createdAt = createdRaw !== undefined && Number.isFinite(createdRaw) ? createdRaw : 0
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
    .map(({ id, cwd, current }) => ({ id, cwd, current }))
}

export function mruPath(prefsDir: string): string {
  return join(prefsDir, MRU_FILE)
}
