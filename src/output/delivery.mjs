// 投递台账：pending/claimed/visible/removed 的纯状态转移。
// 不 emit、不读 machine；返回布尔/记录，由 machine 按规则发文案。
//
// ledger = {
//   entries: Map<hostMessageId, { claimed: boolean, steer: boolean }>,
//   lossBatch: { lost: boolean } | null,
// }

export function createLedger() {
  return { entries: new Map(), lossBatch: null }
}

/** 登记；已存在返回 false（machine warn 并保持旧条目）。 */
export function register(ledger, id, entry) {
  if (ledger.entries.has(id)) return false
  ledger.entries.set(id, entry)
  return true
}

/** claim 只认已登记 id；machine 负责置 claimed/清 steer。 */
export function claim(ledger, id) {
  const entry = ledger.entries.get(id)
  return { found: entry !== undefined, entry }
}

/** 只认已登记 id；返回是否命中（machine 据此置 hasVisible）。 */
export function markVisible(ledger, id) {
  return ledger.entries.delete(id)
}

/** 只认已登记 id；返回是否命中。 */
export function discard(ledger, id) {
  return ledger.entries.delete(id)
}

/** 删除全部 claimed 未可见；返回是否有删除（machine 发至多一条 LOST_TEXT）。 */
export function failClaimed(ledger) {
  let dropped = false
  for (const [id, entry] of ledger.entries) {
    if (entry.claimed) {
      ledger.entries.delete(id)
      dropped = true
    }
  }
  return dropped
}

/** 删除 pending+claimed；返回是否有删除（machine 发至多一条 DISCARD_TEXT）。 */
export function failAll(ledger) {
  const dropped = ledger.entries.size > 0
  ledger.entries.clear()
  return dropped
}

/** 是否存在未 claimed 的条目（blocked 提示只认这个）。 */
export function hasPending(ledger) {
  for (const entry of ledger.entries.values()) if (!entry.claimed) return true
  return false
}

export function size(ledger) {
  return ledger.entries.size
}

/** 首个未 claimed 的 core 普通消息 id（latched/abort re-kick 的唤醒锚点）。 */
export function firstPendingId(ledger) {
  for (const [id, entry] of ledger.entries) if (!entry.claimed) return id
  return null
}

export function beginBatch(ledger) {
  ledger.lossBatch = { lost: false }
}

/** @returns {boolean|undefined} 本批是否丢失；无 batch 返回 undefined（no-op）。 */
export function endBatch(ledger) {
  if (ledger.lossBatch === null) return undefined
  const lost = ledger.lossBatch.lost
  ledger.lossBatch = null
  return lost
}

/** 批量内一条丢弃：只置 lost，不单独发提示。 */
export function noteBatchLoss(ledger) {
  if (ledger.lossBatch !== null) ledger.lossBatch.lost = true
}

export function clearSteer(ledger) {
  for (const entry of ledger.entries.values()) entry.steer = false
}
