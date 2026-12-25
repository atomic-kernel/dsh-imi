// 会话家族与分支的纯逻辑（/rewind、/fork、/trees、/tree）：
// 切口锚定（research dsh-fork-api-and-inbox-claims §5 的领取锚定规则）、
// 家族计算、树行索引/窗口解析/文本渲染（u/a 行 + 压缩行）、/rewind 候选枚举。
// 本模块不碰 ctx、不做 IO、不持有状态；宿主事件以宽化只读视图消费，
// controller 负责快照/持久化读取并把结果喂进来。
// 零 DSH import。

/** 宿主 SessionEvent 的宽化只读视图（seq 连续从 0；data 按用途局部收窄）。 */
export interface FamilyEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data?: unknown
}

/** user/message 的 data 视图。 */
interface UserMessageData {
  source?: { kind?: string }
  content?: unknown
}

/** agent-preset/selected 的 data 视图。 */
interface PresetSelectedData {
  agentPreset?: string
}

/** agent/inbox/spliced 的 data 视图。 */
interface InboxSpliceData {
  removedCount?: unknown
  inserted?: unknown
  outcome?: unknown
}

/** compaction/summary 的 data 视图（summary: ContentBlock[]）。 */
interface CompactionSummaryData {
  summary?: unknown
}

function dataOf(event: FamilyEvent): Record<string, unknown> {
  const data = event.data
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? data as Record<string, unknown>
    : {}
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function userSourceKind(event: FamilyEvent): string | undefined {
  const source = (dataOf(event) as unknown as UserMessageData).source
  const kind = source !== null && typeof source === 'object' && !Array.isArray(source)
    ? (source as { kind?: unknown }).kind
    : undefined
  return typeof kind === 'string' ? kind : undefined
}

/** 消息所有 text part 按 \n 连接的全文（u 行与 a 行同口径）。 */
export function textOfMessage(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: string }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}

/** 全文的首个非空行（trim），超长截断。 */
export const PREVIEW_LIMIT = 120

export function previewOf(fullText: string, limit = PREVIEW_LIMIT): string {
  const flat = fullText.replace(/\r\n?/gu, '\n')
  let firstLine = ''
  for (const line of flat.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') {
      firstLine = trimmed
      break
    }
  }
  return firstLine.length <= limit ? firstLine : `${firstLine.slice(0, limit)}…`
}

/** u 行 = 真实用户输入（source.kind === 'user'；排除异步/审批/压缩 checkpoint）。 */
function isUserRow(event: FamilyEvent): boolean {
  return event.type === 'user/message' && userSourceKind(event) === 'user'
}

function isAssistantRow(event: FamilyEvent): boolean {
  return event.type === 'assistant/message'
}

/**
 * 领取型 splice（research §3）：inserted 为空数组、removedCount 为正数、无 outcome。
 * 入队（inserted 非空）与取消丢弃（outcome: 'canceled'）都不算。
 */
function isClaimEvent(event: FamilyEvent): boolean {
  if (event.type !== 'agent/inbox/spliced') return false
  const data = dataOf(event) as unknown as InboxSpliceData
  return Array.isArray(data.inserted) && data.inserted.length === 0
    && typeof data.removedCount === 'number' && data.removedCount > 0
    && data.outcome === undefined
}

// ---------------------------------------------------------------- 切口算法

/**
 * u 行切口（research §5 两段式领取锚定扫描）：返回 fork 的 at（含边界），-1 = 切口为负（不可回退）。
 * 1) 从该消息事件向上找第一个领取型 agent/inbox/spliced——途中会跨过 step/start、
 *    pre-step 自动压缩（start/summary/checkpoint/end）、压缩 checkpoint user/message、
 *    step 执行期间新到的入队 splice、system/message 等非领取事件；
 * 2) 从该领取事件继续向上跳过整段相邻领取事件，停在第一个非领取事件上
 *    （正常是 turn/start 或 step/end；turn-stopping 窗口混入事件时是混入事件）；
 * 3) 停在 turn/start → at = seq - 1（丢整轮）；否则 at = seq（插话保留其前已完成的步骤）。
 * 扫到日志顶部没有非领取事件、或找不到领取事件 → -1。
 * 从消息自身起扫与研究文档「从 step/start 起」等价：领取只发生在 preStep（先于 step/start），
 * step/start 与 user/message 之间不会出现领取型事件。
 */
export function userCutAt(events: readonly FamilyEvent[], seq: number): number {
  let claim = -1
  for (let i = seq; i >= 0; i--) {
    if (isClaimEvent(events[i]!)) { claim = i; break }
  }
  if (claim < 0) return -1
  for (let i = claim - 1; i >= 0; i--) {
    const event = events[i]!
    if (isClaimEvent(event)) continue
    return event.type === 'turn/start' ? event.seq - 1 : event.seq
  }
  return -1
}

/**
 * a 行切口：该回复所在 step 的 step/end（含；同一步的工具调用与结果都保留）。
 * 从消息向前（seq 增大）找第一个 step/end——合法日志里它就是本步的结束；
 * 找不到（异常尾：开着的 step）回退日志末 seq，交由宿主 fork 校验/补闭合。
 */
export function assistantCutAt(events: readonly FamilyEvent[], seq: number): number {
  for (let i = seq + 1; i < events.length; i++) {
    if (events[i]!.type === 'step/end') return events[i]!.seq
  }
  return events.length - 1
}

/** assistant 消息 content 的 tool-call 块工具名（按调用顺序，重复保留）。 */
function toolNamesOf(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const names: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: string }).type === 'tool-call') {
      const name = (block as { name?: unknown }).name
      if (typeof name === 'string' && name !== '') names.push(name)
    }
  }
  return names
}

// ---------------------------------------------------------------- /rewind 候选

/** /rewind 列表与寻址共用的候选（序号即列表序，0 起）。 */
export interface RewindCandidate {
  readonly seq: number
  readonly preview: string
  readonly fullText: string
}

export const REWIND_LIST_LIMIT = 10

/**
 * 当前会话可回退的用户消息，最新在前。
 * 切口为负（userCutAt < 0：本轮第一条消息且其 turn/start 之前没有任何事件）预过滤不列出；
 * 列表与 /rewind <n> 寻址共用同一份截断枚举（显示与寻址一致）。
 */
export function rewindCandidates(
  events: readonly FamilyEvent[],
  limit = REWIND_LIST_LIMIT,
): { items: RewindCandidate[]; more: boolean } {
  const candidates: RewindCandidate[] = []
  for (const event of events) {
    if (!isUserRow(event)) continue
    if (userCutAt(events, event.seq) < 0) continue
    const fullText = textOfMessage((dataOf(event) as unknown as UserMessageData).content)
    candidates.push({ seq: event.seq, preview: previewOf(fullText), fullText })
  }
  candidates.reverse()
  return { items: candidates.slice(0, limit), more: candidates.length > limit }
}

// ---------------------------------------------------------------- 家族

/** list()/live header 的家族元数据视图。 */
export interface FamilyMember {
  readonly id: string
  readonly cwd?: string
  readonly createdAt?: number
  readonly parentSession?: string
  readonly origin?: string
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

export const FAMILY_LIMIT = 24

export interface FamilyResult {
  readonly ids: readonly string[]
  readonly root: string
  readonly count: number
  readonly tooLarge: boolean
}

/**
 * 家族 = 当前会话的祖先链 + 顶祖先的全部后代（不含子 agent 会话：
 * origin === 'subagent' 或 delegationDepth > 0）。成员间靠 parentSession 关联，
 * 不做 cwd 过滤（需求 §5.5 字面；/sessions 同口径跨 cwd）。
 * 上限 24 个会话，超出 tooLarge（ids 仍返回，count 供报错文案）。
 */
export function computeFamily(members: readonly FamilyMember[], currentId: string): FamilyResult {
  const byId = new Map<string, FamilyMember>()
  for (const member of members) {
    if (typeof member?.id === 'string' && member.id !== '' && !byId.has(member.id)) byId.set(member.id, member)
  }
  const eligible = [...byId.values()].filter(member =>
    member.origin !== 'subagent' && (member.delegationDepth ?? 0) === 0)
  const eligibleById = new Map(eligible.map(member => [member.id, member]))

  const ancestorIds: string[] = []
  const visited = new Set<string>([currentId])
  let cursor = eligibleById.get(currentId)
  while (cursor?.parentSession !== undefined) {
    const parentId = cursor.parentSession
    if (visited.has(parentId)) break
    visited.add(parentId)
    if (!eligibleById.has(parentId)) break
    ancestorIds.push(parentId)
    cursor = eligibleById.get(parentId)
  }

  const childrenByParent = new Map<string, string[]>()
  for (const member of eligible) {
    if (member.parentSession === undefined) continue
    const list = childrenByParent.get(member.parentSession)
    if (list === undefined) childrenByParent.set(member.parentSession, [member.id])
    else list.push(member.id)
  }

  const root = ancestorIds.at(-1) ?? currentId
  const family = new Set<string>([currentId, ...ancestorIds])
  const scanned = new Set<string>()
  const queue: string[] = [root]
  while (queue.length > 0) {
    const id = queue.shift()
    if (id === undefined || scanned.has(id)) continue
    scanned.add(id)
    family.add(id)
    for (const child of childrenByParent.get(id) ?? []) queue.push(child)
  }

  const ids = [...family]
  return { ids, root, count: family.size, tooLarge: family.size > FAMILY_LIMIT }
}

// ---------------------------------------------------------------- 树行索引

/** 树行（u/a 消息行；全局行号 = 渲染顺序 0 起，/tree 的寻址坐标）。 */
export interface TreeRowView {
  readonly line: number
  readonly depth: number
  readonly session: string
  readonly seq: number
  readonly kind: 'u' | 'a'
  readonly preview: string
  readonly fullText: string
}

/** 压缩行（/trees 专用）：不占行号、不可寻址、不可回退；followLine = 跟随的自有行行号。 */
export interface TreeCompactionView {
  readonly kind: 'c'
  readonly depth: number
  readonly session: string
  readonly seq: number
  readonly preview: string
  readonly followLine: number
}

/** 渲染序显示项（u/a/c）；c 不占行号。 */
export type TreeDisplayEntry = TreeRowView | TreeCompactionView

/** 分支头渲染所需：锚行号（null = 无可引用行）、深度、是否该锚点最后一个分支。 */
export interface TreeBranchView {
  readonly depth: number
  readonly anchorLine: number | null
  readonly last: boolean
}

export interface TreeModel {
  readonly currentId: string
  readonly count: number
  readonly rootId: string
  readonly rootCwd: string | null
  readonly totalRows: number
  readonly currentLine: number | null
  /** 可寻址行（u/a）：rows[i].line === i。 */
  readonly rows: readonly TreeRowView[]
  /** 渲染序显示项（u/a/c）；c 不占行号。 */
  readonly display: readonly TreeDisplayEntry[]
  /** 非根链的分支视图（sessionId → view）。 */
  readonly branches: ReadonlyMap<string, TreeBranchView>
}

/** 每会话的自有条目：u/a 消息行（可寻址）与压缩行（不占行号）。 */
type OwnEntry =
  | { kind: 'u' | 'a'; seq: number; preview: string; fullText: string }
  | { kind: 'c'; seq: number; preview: string }

export interface FamilyTreeInput {
  readonly family: FamilyResult
  readonly memberOf: (id: string) => FamilyMember | undefined
  readonly eventsOf: (id: string) => readonly FamilyEvent[]
  readonly cutOf: (id: string) => number
  readonly currentId: string
}

interface TreeNode {
  /** null = head 占位（结构节点，不渲染）。 */
  entry: OwnEntry | null
  session: string
  children: TreeNode[]
  line: number | null
}

/**
 * 把家族缝成树并赋全局行号。每会话只显示自有行（分叉前历史显示在祖先链上；
 * 父日志缺失的 orphan 显示全量日志）；分支锚 = 从父链向上找最后一条
 * seq ≤ cut−1 的已显示行（dsh-tui buildSessionTree 的简化移植：无事件预算、
 * 无截断）；DFS 主干在前、同锚分支按 createdAt；当前行 = 当前会话日志最后一条
 * u/a 行（可能落在祖先链显示的行上）。
 */
export function buildTree(input: FamilyTreeInput): TreeModel {
  const { family, memberOf, eventsOf, cutOf, currentId } = input
  const byId = new Map<string, FamilyMember>()
  for (const id of family.ids) {
    const member = memberOf(id)
    if (member !== undefined) byId.set(id, member)
  }

  // cutEdges：环切断（腐坏 parent 头）；parent 边要求 cut > 0（无前缀的历史
  // 普通 fork 记录了 parentSession 但无确切切口，按 detached 根处理，显示全量）。
  const cutEdges = new Set<string>()
  const parentOf = (id: string): string | undefined => {
    if (cutEdges.has(id)) return undefined
    const parentId = byId.get(id)?.parentSession
    if (parentId === undefined || parentId === id) return undefined
    if (!byId.has(parentId)) return undefined
    if (cutOf(id) <= 0) return undefined
    return parentId
  }
  for (const id of family.ids) {
    const seen = new Set<string>([id])
    let cursorId = id
    for (;;) {
      const parentId = parentOf(cursorId)
      if (parentId === undefined) break
      if (seen.has(parentId)) {
        cutEdges.add(cursorId)
        break
      }
      seen.add(parentId)
      cursorId = parentId
    }
  }

  const displayCut = (id: string): number => (parentOf(id) !== undefined ? cutOf(id) : 0)

  // 每会话的自有条目（u/a 消息行 + c 压缩行，按事件顺序）
  const ownEntries = new Map<string, OwnEntry[]>()
  for (const id of family.ids) {
    const cut = displayCut(id)
    const entries: OwnEntry[] = []
    for (const event of eventsOf(id)) {
      if (event.seq <= cut) continue
      if (isUserRow(event)) {
        const fullText = textOfMessage((dataOf(event) as unknown as UserMessageData).content)
        entries.push({ kind: 'u', seq: event.seq, preview: previewOf(fullText), fullText })
      } else if (isAssistantRow(event)) {
        const data = dataOf(event) as { message?: { content?: unknown } }
        const fullText = textOfMessage(data.message?.content)
        // a 行无正文 → 工具摘要（tool-call 块工具名按调用顺序「、」连接）；两者皆空渲染层回退（无正文）。
        const summary = toolNamesOf(data.message?.content).join('、')
        entries.push({ kind: 'a', seq: event.seq, preview: previewOf(fullText) || previewOf(summary), fullText })
      } else if (event.type === 'compaction/summary') {
        // 压缩行：每个成功压缩一条（失败/prune 无 summary 事件）；预览取摘要首个非空行。
        entries.push({
          kind: 'c',
          seq: event.seq,
          preview: previewOf(textOfMessage((dataOf(event) as unknown as CompactionSummaryData).summary)),
        })
      }
    }
    ownEntries.set(id, entries)
  }

  // 链（自有条目线性链；无条目会话给一个 head 占位，保证分叉结构可见）
  const chains = new Map<string, TreeNode[]>()
  for (const id of family.ids) {
    const entries = ownEntries.get(id) ?? []
    if (entries.length === 0) {
      chains.set(id, [{ entry: null, session: id, children: [], line: null }])
    } else {
      chains.set(id, entries.map(entry => ({ entry, session: id, children: [], line: null })))
    }
  }
  // 线性链：node[i].children[0] = node[i+1]（主干永远在分支前）
  for (const chain of chains.values()) {
    for (let i = 0; i + 1 < chain.length; i++) chain[i]!.children.push(chain[i + 1]!)
  }

  // fork 挂载：同锚分支按 createdAt 升序
  const forksOf = new Map<string, string[]>()
  const rootChains: string[] = []
  for (const id of family.ids) {
    const parentId = parentOf(id)
    if (parentId === undefined) {
      rootChains.push(id)
      continue
    }
    const list = forksOf.get(parentId) ?? []
    list.push(id)
    forksOf.set(parentId, list)
  }
  const createdAtOf = (id: string): number => asNumber(byId.get(id)?.createdAt) ?? 0
  for (const list of forksOf.values()) list.sort((a, b) => createdAtOf(a) - createdAtOf(b))

  // 锚：从父链向上找最后一条 seq ≤ cut−1 的已显示行（fork 点可能显示在祖先分支上）
  const anchorOf = new Map<string, TreeNode | undefined>()
  const findAnchor = (forkId: string): TreeNode | undefined => {
    const boundary = cutOf(forkId) - 1
    if (boundary < 0) return undefined
    const visited = new Set<string>()
    let cursorId: string | undefined = parentOf(forkId)
    while (cursorId !== undefined && !visited.has(cursorId)) {
      visited.add(cursorId)
      const chain = chains.get(cursorId)
      if (chain !== undefined) {
        for (let i = chain.length - 1; i >= 0; i--) {
          const node = chain[i]!
          // 锚只匹配 u/a 行：c 条目不是「已显示行」，命中时继续向前找最后一个 u/a 行。
          if (node.entry !== null && node.entry.kind !== 'c' && node.entry.seq <= boundary) return node
        }
      }
      cursorId = parentOf(cursorId)
    }
    return undefined
  }

  const resolvedForks: Array<{ parentId: string; forkId: string; anchor: TreeNode | undefined }> = []
  for (const [parentId, forks] of forksOf) {
    for (const forkId of forks) resolvedForks.push({ parentId, forkId, anchor: findAnchor(forkId) })
  }

  // 无锚分支挂到父链 head；父链以 u/a 行开头时先合成 head（分支结构保持可见）。
  // 链首是 c 条目时不合成（无锚分支挂到该 c 节点，挂载位置与 head 等价）。
  for (const { parentId, anchor } of resolvedForks) {
    if (anchor !== undefined) continue
    const chain = chains.get(parentId)
    if (chain === undefined || chain.length === 0) continue
    const first = chain[0]!
    if (first.entry !== null && first.entry.kind !== 'c') {
      const head: TreeNode = { entry: null, session: parentId, children: [], line: null }
      head.children.push(first)
      chain.unshift(head)
    }
  }

  // 挂载（主干之后按 createdAt）；记录每锚的分支序，末分支标 last
  const forksAtNode = new Map<TreeNode, string[]>()
  for (const { parentId, forkId, anchor } of resolvedForks) {
    const forkChain = chains.get(forkId)
    if (forkChain === undefined || forkChain.length === 0) continue
    const target = anchor ?? chains.get(parentId)?.[0]
    if (target === undefined) continue
    target.children.push(forkChain[0]!)
    const group = forksAtNode.get(target)
    if (group === undefined) forksAtNode.set(target, [forkId])
    else group.push(forkId)
  }

  // 链深度：分支链 = 锚所在链（无锚 = 父链）+ 1（锚可能在祖先链上，深度随挂载点）
  const chainDepth = new Map<string, number>()
  const depthOf = (id: string): number => {
    const known = chainDepth.get(id)
    if (known !== undefined) return known
    chainDepth.set(id, 0)
    let depth = 0
    const parentId = parentOf(id)
    if (parentId !== undefined) {
      const anchorSession = anchorOf.get(id)?.session ?? parentId
      depth = depthOf(anchorSession) + 1
    }
    chainDepth.set(id, depth)
    return depth
  }
  for (const id of family.ids) depthOf(id)

  // DFS：根优先（链成员先、createdAt 降序），全局行号 0 起
  const ancestorSet = new Set<string>()
  {
    let cursorId: string | undefined = currentId
    const visited = new Set<string>()
    while (cursorId !== undefined && !visited.has(cursorId)) {
      visited.add(cursorId)
      ancestorSet.add(cursorId)
      cursorId = parentOf(cursorId)
    }
  }
  const roots = [...new Set([...rootChains, family.root])].filter(id => chains.has(id))
  roots.sort((a, b) => {
    const aChain = ancestorSet.has(a) || a === currentId ? 1 : 0
    const bChain = ancestorSet.has(b) || b === currentId ? 1 : 0
    if (aChain !== bChain) return aChain - bChain
    return createdAtOf(b) - createdAtOf(a)
  })

  const rows: TreeRowView[] = []
  const ordered: Array<{ node: TreeNode; depth: number }> = []
  const seen = new Set<TreeNode>()
  const stack: Array<{ node: TreeNode; depth: number }> = roots
    .map(id => ({ node: chains.get(id)![0]!, depth: 0 }))
    .reverse()
  while (stack.length > 0) {
    const popped = stack.pop()
    if (popped === undefined) continue
    const { node, depth } = popped
    if (seen.has(node)) continue
    seen.add(node)
    ordered.push({ node, depth })
    if (node.entry !== null && node.entry.kind !== 'c') {
      const line = rows.length
      node.line = line
      rows.push({
        line,
        depth,
        session: node.session,
        seq: node.entry.seq,
        kind: node.entry.kind,
        preview: node.entry.preview,
        fullText: node.entry.fullText,
      })
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i]!, depth: node.children[i]!.session === node.session ? depth : depth + 1 })
    }
  }

  // display：渲染序显示项（u/a + c）。c 的 followLine = 同链上其后第一个 u/a 节点的行号，
  // 无后继取其前最后一个 u/a 节点的行号，两者皆无（会话没有任何自有行）则不进 display。
  // 会话自有节点在 DFS 序里连续（主干先于分支整段访问），链内前后查即显示序前后查。
  const display: TreeDisplayEntry[] = []
  for (const { node, depth } of ordered) {
    const entry = node.entry
    if (entry === null) continue
    if (entry.kind !== 'c') {
      if (node.line !== null) display.push(rows[node.line]!)
      continue
    }
    const chain = chains.get(node.session) ?? []
    const index = chain.indexOf(node)
    let followLine: number | null = null
    for (let i = index + 1; i < chain.length; i++) {
      const candidate = chain[i]!
      if (candidate.entry !== null && candidate.entry.kind !== 'c' && candidate.line !== null) {
        followLine = candidate.line
        break
      }
    }
    if (followLine === null) {
      for (let i = index - 1; i >= 0; i--) {
        const candidate = chain[i]!
        if (candidate.entry !== null && candidate.entry.kind !== 'c' && candidate.line !== null) {
          followLine = candidate.line
          break
        }
      }
    }
    if (followLine === null) continue
    display.push({ kind: 'c', depth, session: node.session, seq: entry.seq, preview: entry.preview, followLine })
  }

  // 当前行：当前会话日志最后一条 u/a 行 → 显示它的链上节点
  let currentLine: number | null = null
  {
    let lastRowEvent: FamilyEvent | undefined
    for (const event of eventsOf(currentId)) {
      if (isUserRow(event) || isAssistantRow(event)) lastRowEvent = event
    }
    if (lastRowEvent !== undefined) {
      let cursorId: string | undefined = currentId
      for (;;) {
        if (lastRowEvent.seq > displayCut(cursorId)) {
          const node = (chains.get(cursorId) ?? []).find(candidate => candidate.entry !== null
            && candidate.entry.kind !== 'c' && candidate.entry.seq === lastRowEvent.seq)
          if (node?.line != null) {
            currentLine = node.line
            break
          }
        }
        const parentId = parentOf(cursorId)
        if (parentId === undefined) break
        cursorId = parentId
      }
    }
  }

  // 分支视图（非根链）：锚行号 + last 标记
  const branches = new Map<string, TreeBranchView>()
  for (const { forkId, anchor } of resolvedForks) {
    const group = [...forksAtNode.entries()].find(([, list]) => list.includes(forkId))
    const last = group !== undefined ? group[1].at(-1) === forkId : false
    branches.set(forkId, {
      depth: chainDepth.get(forkId) ?? 0,
      anchorLine: anchor?.line ?? null,
      last,
    })
  }

  const rootMember = byId.get(family.root)
  return {
    currentId,
    count: family.count,
    rootId: family.root,
    rootCwd: typeof rootMember?.cwd === 'string' && rootMember.cwd !== '' ? rootMember.cwd : null,
    totalRows: rows.length,
    currentLine,
    rows,
    display,
    branches,
  }
}

// ---------------------------------------------------------------- /trees 窗口

/**
 * /trees 行址（input 层 `parseTreeWindowSpec` 产出）：none = 当前行上下各 10 行；
 * abs = 输出里的行号，rel = 相对当前行的偏移。from / to 是闭区间两端（abs 的 -1 已解析为
 * Infinity），解析时已保证 to >= from。
 */
export type TreeWindowSpec =
  | { mode: 'none' }
  | { mode: 'abs' | 'rel'; from: number; to: number }

/**
 * 把闭区间 [start, end] 的两端各自收拢到 [0, length - 1]：低于开头取开头，高于结尾取结尾。
 * 返回 null = 与有效范围没有交集（起点在末尾之后，或终点在开头之前），调用方回“参数错误，无可显示内容”。
 * `-1`（Infinity）一律按无穷大处理：作起点时必然没有交集，只适合用作终点。
 * 两种情况返回空区间 { start: 0, end: -1 }，不算没有交集：length <= 0（没有任何会话 / 树没有行），
 * 以及 end < start（解析阶段保证 start <= end，唯一的例外是单参数数量为 0 的空窗口，/sessions 0 → [0, -1]）。
 * /trees 的行窗口（resolveTreeWindow）和 /sessions 的编号窗口（listSessions）共用。
 */
export function clampRange(start: number, end: number, length: number): { start: number; end: number } | null {
  if (length <= 0 || end < start) return { start: 0, end: -1 }
  const last = length - 1
  if (start > last || end < 0) return null
  return { start: Math.min(Math.max(start, 0), last), end: Math.min(Math.max(end, 0), last) }
}

/**
 * 把 /trees 行址解析成 0 起的闭区间行窗口：abs 直接取行号；rel / none 加上当前行的偏移
 * （none 即上下各 10 行）；然后两端收拢进树内（clampRange）。用法错误已由
 * parseTreeWindowSpec 排除；返回 null 表示范围与树没有交集。
 */
export function resolveTreeWindow(
  spec: TreeWindowSpec,
  currentLine: number | null,
  totalRows: number,
): { start: number; end: number } | null {
  const current = currentLine ?? 0
  if (spec.mode === 'abs') return clampRange(spec.from, spec.to, totalRows)
  if (spec.mode === 'rel') return clampRange(current + spec.from, current + spec.to, totalRows)
  return clampRange(current - 10, current + 10, totalRows)
}

// ---------------------------------------------------------------- 树文本渲染

export interface TreeLabels {
  header: (count: number) => string
  noBody: string
  currentMark: string
  cursor: string
}

function shortId(id: string): string {
  return id.slice(0, 8)
}

/**
 * 渲染窗口内显示项（display）：首行「会话树（N 个会话）：」+ 根会话行；行 = `<n>  u|a <preview>`
 * （u / a 行没有文字时都用 noBody——纯媒体的用户消息，media.md §6）；压缩行 = 行缩进 + 3 空格
 * （行号槽）+ `c <预览>`，不占行号，随其后（无后继随其前）紧邻的自有行显隐（followLine 在窗口内
 * 才显示）。分支头在「该分支在窗口内的第一个显示项（含压缩行）」之前输出
 * （`├|└ 分支 <短id>（从 #<锚行号> 后分叉）`，无锚省略括号）；`· 当前` 标
 * 当前会话行（根行/分支头）；`◀` 标当前行（在窗内时）。缩进：根行 4、行 6+2*深度、
 * 分支头 = 父行缩进。树整体不做段落化改写（调用方决定 plain 原样或 markdown 代码块）。
 */
export function renderTreeText(
  model: TreeModel,
  window: { start: number; end: number },
  labels: TreeLabels,
): string {
  const lines: string[] = [labels.header(model.count)]
  const rootCurrent = model.currentId === model.rootId
  lines.push(
    `    ${shortId(model.rootId)} · ${model.rootCwd ?? '--'}${rootCurrent ? ` ${labels.currentMark}` : ''}`,
  )
  const opened = new Set<string>()
  const openBranchOf = (session: string): void => {
    const branch = model.branches.get(session)
    if (branch === undefined || opened.has(session)) return
    opened.add(session)
    const indent = ' '.repeat(Math.max(4, 4 + 2 * branch.depth))
    const reference = branch.anchorLine !== null ? `（从 #${branch.anchorLine} 后分叉）` : ''
    lines.push(
      `${indent}${branch.last ? '└' : '├'} 分支 ${shortId(session)}${reference}`
      + `${session === model.currentId ? labels.currentMark : ''}`,
    )
  }
  for (const entry of model.display) {
    if (entry.kind === 'c') {
      // 压缩行：不占行号；followLine 不在窗口内则整行隐藏。
      if (entry.followLine < window.start || entry.followLine > window.end) continue
      openBranchOf(entry.session)
      lines.push(`${' '.repeat(6 + 2 * entry.depth)}   c ${entry.preview}`)
      continue
    }
    if (entry.line < window.start || entry.line > window.end) continue
    openBranchOf(entry.session)
    const indent = ' '.repeat(6 + 2 * entry.depth)
    const preview = entry.preview !== '' ? entry.preview : labels.noBody
    lines.push(
      `${indent}${entry.line}  ${entry.kind} ${preview}`
      + `${entry.line === model.currentLine ? ` ${labels.cursor}` : ''}`,
    )
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------- preset

/**
 * 会话记录的 agent preset（live/持久化同口径）：末条 agent-preset/selected 的
 * data.agentPreset 优先，回退 header.agentPreset。
 */
export function recordedPresetOf(
  header: { agentPreset?: unknown } | undefined,
  events: readonly FamilyEvent[],
): string | undefined {
  let selected: string | undefined =
    typeof header?.agentPreset === 'string' && header.agentPreset !== '' ? header.agentPreset : undefined
  for (const event of events) {
    if (event.type !== 'agent-preset/selected') continue
    const value = (dataOf(event) as unknown as PresetSelectedData).agentPreset
    if (typeof value === 'string' && value !== '') selected = value
  }
  return selected
}
