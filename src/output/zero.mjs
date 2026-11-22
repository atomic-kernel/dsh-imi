// 四类临时零间隔原因 + 目标 A。纯函数：不 emit、不 pump、不读 machine。
//
// zero = {
//   user?:        { targetAId: number|null, hasVisible: boolean },
//   turn?:        { targetAId: number|null, open: boolean },
//   interaction?: object,
//   compaction:   boolean,
// }

export function create() {
  return { compaction: false }
}

/** 清全部原因与指针；idle/reset 使用，旧 interaction token 一起失效。 */
export function clearAll() {
  return { compaction: false }
}

export function anyReason(zero) {
  return zero.user !== undefined
    || zero.turn !== undefined
    || zero.interaction !== undefined
    || zero.compaction === true
}

export function effectiveSec(zero, configuredSec) {
  return anyReason(zero) ? 0 : configuredSec
}

/** inputBegin：新建/保留 user 原因，旧目标指针失效；同类重复不新增计数。 */
export function noteUser(zero) {
  if (zero.user === undefined) zero.user = { targetAId: null, hasVisible: false }
  else zero.user.targetAId = null
}

/** turn/start：替换整个 turn 原因。 */
export function noteTurn(zero) {
  zero.turn = { targetAId: null, open: true }
}

export function startInteraction(zero, token) {
  zero.interaction = token
}

export function endInteraction(zero, token) {
  if (zero.interaction !== token) return false
  zero.interaction = undefined
  return true
}

export function setCompaction(zero, value) {
  zero.compaction = value
}

/** A 创建时选目标：用户目标要求所有输入 settle 且至少一条可见；turn 目标取本 turn 首个 A。 */
export function adoptTargets(zero, assistantId, deliveryEmpty) {
  if (zero.user !== undefined && zero.user.targetAId === null
      && deliveryEmpty && zero.user.hasVisible) {
    zero.user.targetAId = assistantId
  }
  if (zero.turn !== undefined && zero.turn.targetAId === null) {
    zero.turn.targetAId = assistantId
  }
}

/** 空 A 关闭：只清匹配指针；turn/end 后（open=false）turn 原因直接结束。 */
export function clearEmptyTarget(zero, assistantId) {
  let userCleared = false
  let turnCleared = false
  if (zero.user !== undefined && zero.user.targetAId === assistantId) {
    zero.user.targetAId = null
    userCleared = true
  }
  if (zero.turn !== undefined && zero.turn.targetAId === assistantId) {
    zero.turn.targetAId = null
    turnCleared = true
    if (!zero.turn.open) zero.turn = undefined
  }
  return { userCleared, turnCleared }
}

/** flush 命中目标：按 batch 块 id 清整类原因（在 enqueue 之后调用）。 */
export function clearSentTargets(zero, ids) {
  if (zero.user !== undefined && zero.user.targetAId !== null && ids.has(zero.user.targetAId)) {
    zero.user = undefined
  }
  if (zero.turn !== undefined && zero.turn.targetAId !== null && ids.has(zero.turn.targetAId)) {
    zero.turn = undefined
  }
}

/** 用户原因 settle：无等待输入、无可见锚点、无待发目标时结束。 */
export function settleUser(zero, deliveryEmpty) {
  if (zero.user !== undefined && deliveryEmpty && !zero.user.hasVisible
      && zero.user.targetAId === null) {
    zero.user = undefined
  }
}
