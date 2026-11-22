// session → input 的结构化结果。命令文案/发送归 input；本文件不产生任何用户可见文本。
// 共享词汇里保留 compaction（input 的 gate 结果），session 自己永不返回它。

export const RESULT_CODES = Object.freeze({
  OK: 'ok',
  RUNNING: 'running',
  COMPACTION: 'compaction',
  INVALID_DIR: 'invalid-dir',
  NOT_FOUND: 'not-found',
  OCCUPIED: 'occupied',
  PRECHECK_FAILED: 'precheck-failed',
  LOAD_FAILED: 'load-failed',
  SAME: 'same',
  ERROR: 'error',
  USAGE: 'usage',
})

export const WARN = Object.freeze({
  DISPOSE_FAILED: 'dispose-failed',
})

export function ok(extra = {}) {
  return { code: RESULT_CODES.OK, ...extra }
}

export function running() {
  return { code: RESULT_CODES.RUNNING }
}

export function usage() {
  return { code: RESULT_CODES.USAGE }
}

export function invalidDir(path) {
  return { code: RESULT_CODES.INVALID_DIR, path }
}

export function notFound(arg) {
  return { code: RESULT_CODES.NOT_FOUND, arg }
}

export function occupied(id) {
  return { code: RESULT_CODES.OCCUPIED, id }
}

export function precheckFailed(reason) {
  return { code: RESULT_CODES.PRECHECK_FAILED, reason }
}

export function loadFailed(id, error, interrupted, warnings = []) {
  return {
    code: RESULT_CODES.LOAD_FAILED,
    id,
    error,
    interrupted,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export function same(id) {
  return { code: RESULT_CODES.SAME, id }
}

export function error(reason) {
  return { code: RESULT_CODES.ERROR, reason }
}
