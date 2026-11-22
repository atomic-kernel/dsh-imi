// /resume 预检：直接 open(id,'write') + close。
// 不 stat、不先 agents.get（DECISIONS 2.1）。失败一律保留当前会话，由 input 出文案。
// 零 DSH import；错误按 name 结构识别，避免跨包 instanceof 问题。

import { notFound, occupied, ok, precheckFailed } from './results.mjs'

const ALREADY_OWNED = 'SessionAlreadyOwnedError'
const NOT_FOUND = 'SessionPersistenceNotFoundError'

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * @param {{open:(id:string, access:'write')=>Promise<{close:()=>Promise<void>}>}} persistence
 * @param {string} id - 目标完整 session id
 * @param {{logger?:{warn?:(message:string)=>void}}} [deps]
 * @returns {Promise<{code:'ok'}|{code:'occupied',id:string}|{code:'not-found',arg:string}
 *   |{code:'precheck-failed',reason:string}>}
 */
export async function precheckResumable(persistence, id, { logger } = {}) {
  let handle
  try {
    handle = await persistence.open(id, 'write')
  } catch (error) {
    if (error?.name === ALREADY_OWNED) return occupied(String(id))
    if (error?.name === NOT_FOUND) return notFound(String(id))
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
