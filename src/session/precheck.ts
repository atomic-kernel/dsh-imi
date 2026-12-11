// /resume 预检：直接 open(id,'write') + close。
// 不 stat、不先 agents.get（DECISIONS 2.1）。失败一律保留当前会话，由 input 出文案。
// 零 DSH import；错误按 name 结构识别，避免跨包 instanceof 问题。

import { notFound, occupied, ok, precheckFailed, type SessionResult } from './results.js'

const ALREADY_OWNED = 'SessionAlreadyOwnedError'
const NOT_FOUND = 'SessionPersistenceNotFoundError'

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** sessionPersistence.open 的使用面（precheck 只用 open/close）。 */
export interface PersistenceLike {
  open(id: string, access: 'write'): Promise<{ close(): Promise<void> }>
}

/**
 * @param persistence - ctx.sessionPersistence（open/close 使用面）
 * @param id - 目标完整 session id
 * @param deps - logger 可选
 */
export async function precheckResumable(
  persistence: PersistenceLike,
  id: string,
  { logger }: { logger?: { warn?: (message: string) => void } } = {},
): Promise<SessionResult> {
  let handle: { close(): Promise<void> }
  try {
    handle = await persistence.open(id, 'write')
  } catch (error) {
    const name = (error as { name?: string })?.name
    if (name === ALREADY_OWNED) return occupied(String(id))
    if (name === NOT_FOUND) return notFound(String(id))
    logger?.warn?.(`dsh-imi: resume precheck for "${id}" failed: ${reasonOf(error)}`)
    return precheckFailed(reasonOf(error))
  }
  try {
    await handle.close()
    return ok()
  } catch (error) {
    // open 成功但 close 失败：写锁可能泄漏到进程退出；按预检失败保留当前会话。
    logger?.warn?.(`dsh-imi: resume precheck for "${id}" could not release write handle: ${reasonOf(error)}`)
    return precheckFailed(reasonOf(error))
  }
}
