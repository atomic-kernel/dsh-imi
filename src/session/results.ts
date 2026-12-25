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
  NO_SESSION: 'no-session',
  CREATE_FAILED: 'create-failed',
  FIRST_MESSAGE: 'first-message',
  FAMILY_TOO_LARGE: 'family-too-large',
  OUT_OF_RANGE: 'out-of-range',
  UPGRADE_REQUIRED: 'upgrade-required',
})

export const WARN = Object.freeze({
  DISPOSE_FAILED: 'dispose-failed',
})

/** session → input 的结构化结果（discriminated by code）。 */
export type SessionResult =
  | { code: 'ok'; [key: string]: unknown }
  | { code: 'running' }
  | { code: 'usage' }
  | { code: 'invalid-dir'; path: string }
  | { code: 'not-found'; arg: string }
  | { code: 'occupied'; id: string }
  | { code: 'precheck-failed'; reason: string }
  | { code: 'load-failed'; id: string; error: string; interrupted: boolean; warnings?: string[] }
  | { code: 'same'; id: string }
  | { code: 'error'; reason: string }
  | { code: 'no-session' }
  | { code: 'create-failed'; reason: string }
  | { code: 'first-message' }
  | { code: 'family-too-large'; count: number }
  | { code: 'out-of-range'; count: number }
  | { code: 'upgrade-required' }
  | { code: 'unavailable' }
  | { code: 'invalid'; [key: string]: unknown }

export function ok(extra: Record<string, unknown> = {}): SessionResult {
  return { code: RESULT_CODES.OK, ...extra }
}

export function running(): SessionResult {
  return { code: RESULT_CODES.RUNNING }
}

export function usage(): SessionResult {
  return { code: RESULT_CODES.USAGE }
}

export function invalidDir(path: string): SessionResult {
  return { code: RESULT_CODES.INVALID_DIR, path }
}

export function notFound(arg: string): SessionResult {
  return { code: RESULT_CODES.NOT_FOUND, arg }
}

export function occupied(id: string): SessionResult {
  return { code: RESULT_CODES.OCCUPIED, id }
}

export function precheckFailed(reason: string): SessionResult {
  return { code: RESULT_CODES.PRECHECK_FAILED, reason }
}

export function loadFailed(
  id: string,
  error: string,
  interrupted: boolean,
  warnings: string[] = [],
): SessionResult {
  return {
    code: RESULT_CODES.LOAD_FAILED,
    id,
    error,
    interrupted,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export function same(id: string): SessionResult {
  return { code: RESULT_CODES.SAME, id }
}

export function error(reason: string): SessionResult {
  return { code: RESULT_CODES.ERROR, reason }
}

/** rewind/fork/tree：无会话（input 层另有本地 gate，此为 controller 侧防御）。 */
export function noSession(): SessionResult {
  return { code: RESULT_CODES.NO_SESSION }
}

/** rewind/fork/tree：复制历史创建新分支失败（含读取/构造/attach 失败）。 */
export function createFailed(reason: string): SessionResult {
  return { code: RESULT_CODES.CREATE_FAILED, reason }
}

/** /tree：根会话首条消息所在轮不可回退。 */
export function firstMessage(): SessionResult {
  return { code: RESULT_CODES.FIRST_MESSAGE }
}

/** /trees：家族超过 24 个会话，报错不显示。 */
export function familyTooLarge(count: number): SessionResult {
  return { code: RESULT_CODES.FAMILY_TOO_LARGE, count }
}

/** /sessions：范围与会话编号没有交集（完全越界），报错不显示。 */
export function outOfRange(count: number): SessionResult {
  return { code: RESULT_CODES.OUT_OF_RANGE, count }
}

/** /rewind <n>、/tree、/fork：宿主缺少会话分叉接口（data.fork + createFromData + sessionData，
 *  DSH < 0.2.3-alpha.4），提示升级。列表与 /trees 渲染不受影响。 */
export function upgradeRequired(): SessionResult {
  return { code: RESULT_CODES.UPGRADE_REQUIRED }
}
