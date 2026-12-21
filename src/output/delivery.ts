// 投递台账：pending/claimed/visible/removed 的纯状态转移。
// 不 emit、不读 machine；返回布尔/记录，由 machine 按规则发文案。

/** 排队消息的摘要（input 层 admission 后给出；media.md §4.5）：正文 + 图片宿主路径 + 文件名。 */
export interface QueuedMeta {
  readonly text: string
  /** 入库图片的宿主路径（imageHostPath 解析出的 { type:'image', path }，列表气泡直接出图）。 */
  readonly images: ReadonlyArray<{ type: 'image'; path: string }>
  /** 只列文件名（不上传）。 */
  readonly files: readonly string[]
}

/** /pending 排队标记（不可变）：稳定编号（machine 分配）+ 消息摘要。 */
export interface PendingMark extends QueuedMeta {
  readonly no: number
}

export interface LedgerEntry {
  claimed: boolean
  /** 登记时按 steer + running 置位，claim 时清零；inputDeliveryFailed 据此选失败文案。 */
  steer: boolean
  /** 仅 /pending 排队消息有；onClaimed 据此选成功文案（input-turn-control §3.3）。 */
  pending?: PendingMark
}

export interface Ledger {
  entries: Map<string, LedgerEntry>
}

export function createLedger(): Ledger {
  return { entries: new Map() }
}

/** 登记；已存在返回 false（machine warn 并保持旧条目）。 */
export function register(ledger: Ledger, id: string, entry: LedgerEntry): boolean {
  if (ledger.entries.has(id)) return false
  ledger.entries.set(id, entry)
  return true
}

/** claim 只认已登记 id；machine 负责置 claimed/清 steer。 */
export function claim(ledger: Ledger, id: string): { found: boolean; entry?: LedgerEntry } {
  const entry = ledger.entries.get(id)
  return { found: entry !== undefined, entry }
}

/** 只认已登记 id；返回是否命中（machine 据此置 hasVisible）。 */
export function markVisible(ledger: Ledger, id: string): boolean {
  return ledger.entries.delete(id)
}

/** 只认已登记 id；返回是否命中。 */
export function discard(ledger: Ledger, id: string): boolean {
  return ledger.entries.delete(id)
}

/** 删除全部 claimed 未可见；返回是否有删除（machine 发至多一条 WARN_TEXT）。 */
export function failClaimed(ledger: Ledger): boolean {
  let dropped = false
  for (const [id, entry] of ledger.entries) {
    if (entry.claimed) {
      ledger.entries.delete(id)
      dropped = true
    }
  }
  return dropped
}

/** 删除全部条目；返回删除条数（machine 每条发一条 DISCARD_TEXT）。 */
export function failAll(ledger: Ledger): number {
  const dropped = ledger.entries.size
  ledger.entries.clear()
  return dropped
}

/** 是否存在未 claimed 的条目（inspect 用）。 */
export function hasPending(ledger: Ledger): boolean {
  for (const entry of ledger.entries.values()) if (!entry.claimed) return true
  return false
}

export function size(ledger: Ledger): number {
  return ledger.entries.size
}

/** 首个未 claimed 的 core 普通消息 id（latched/abort re-kick 的唤醒锚点）。 */
export function firstPendingId(ledger: Ledger): string | null {
  for (const [id, entry] of ledger.entries) if (!entry.claimed) return id
  return null
}

/** 尚未 claim 的 /pending 排队消息，编号升序（Map 迭代序 = 登记序 = 编号序，条目只删不重插）。 */
export function pendingList(ledger: Ledger): PendingMark[] {
  const items: PendingMark[] = []
  for (const entry of ledger.entries.values()) {
    if (entry.pending !== undefined && !entry.claimed) items.push({ ...entry.pending })
  }
  return items
}

export function clearSteer(ledger: Ledger): void {
  for (const entry of ledger.entries.values()) entry.steer = false
}
