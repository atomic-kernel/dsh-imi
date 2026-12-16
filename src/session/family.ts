// 会话家族与分支的纯逻辑（/rewind、/fork、/tree-list、/tree）：
// 切口算法（dsh-tui sessionTree.ts 逐行移植）、seed 构造、家族计算、
// 树行索引/窗口解析/文本渲染、/rewind 候选枚举。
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

/** turn/start、turn/end、step/end 的公共 data 视图。 */
interface TurnEventData {
  turn?: number
  reason?: { kind?: string }
}

/** agent-preset/selected 的 data 视图。 */
interface PresetSelectedData {
  agentPreset?: string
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

// ---------------------------------------------------------------- 切口算法

/**
 * 从目标行回扫到所属 turn 的 turn/start，边界 = 该 turn/start 的 seq − 1（丢整轮）；
 * 先遇 turn/end 则停（行在轮间，边界回退为行自身 seq）。
 * dsh-tui sessionTree.ts:199-209 的移植。
 */
export function turnBoundary(events: readonly FamilyEvent[], seq: number): number {
  const start = events[seq]?.type === 'turn/end' ? seq - 1 : seq
  for (let i = start; i >= 0; i--) {
    const event = events[i]
    if (event === undefined) break
    if (event.type === 'turn/start') return event.seq - 1
    if (event.type === 'turn/end') break
  }
  return seq
}

/** rewindTarget 的返回：boundary = 含边界 seq；closeTurn = mid-turn 截断需补 turn/end 的轮号。 */
export interface RewindTarget {
  readonly boundary: number
  readonly closeTurn?: number
}

/**
 * 树行「回退到这里」的切口（dsh-tui sessionTree.ts:247-273 的逐行移植）：
 * - user/message 行 → 丢整轮（turnBoundary）；-1 = 根会话首条消息所在轮；
 * - turn/end 行 → 保留到该轮结束（boundary = 自身 seq）；
 * - 其它行（assistant 消息）→ 反向找所属 turn 号；前向（seq 增大方向）找该 turn 的
 *   step/end → { boundary, closeTurn }（保留整步）；先遇 turn/end → 边界即它（轮已闭合）；
 *   先遇 turn/start（行在轮间）或扫到日志尾 → 回退 turnBoundary（丢整轮）。
 */
export function rewindTarget(events: readonly FamilyEvent[], seq: number): RewindTarget {
  const selected = events[seq]
  if (selected === undefined || selected.type === 'user/message') {
    return { boundary: turnBoundary(events, seq) }
  }
  if (selected.type === 'turn/end') return { boundary: seq }
  let turn: number | undefined
  for (let i = seq; i >= 0; i--) {
    const event = events[i]
    if (event === undefined) break
    if (event.type === 'turn/start') {
      turn = asNumber((dataOf(event) as unknown as TurnEventData).turn)
      break
    }
    if (event.type === 'turn/end') break
  }
  for (let i = seq + 1; i < events.length; i++) {
    const event = events[i]
    if (event === undefined) break
    if (event.type === 'step/end' && turn !== undefined) {
      return { boundary: event.seq, closeTurn: turn }
    }
    if (event.type === 'turn/end') return { boundary: event.seq }
    if (event.type === 'turn/start') break
  }
  return { boundary: turnBoundary(events, seq) }
}

// ---------------------------------------------------------------- /rewind 候选

/** /rewind 列表与寻址共用的候选（序号即列表序，1 起）。 */
export interface RewindCandidate {
  readonly seq: number
  readonly preview: string
  readonly fullText: string
}

export const REWIND_LIST_LIMIT = 10

/**
 * 当前会话可回退的用户消息，最新在前。
 * 根会话第一轮（turnBoundary < 0，该轮之前没有任何历史）预过滤不列出；
 * 列表与 /rewind <n> 寻址共用同一份截断枚举（显示与寻址一致）。
 */
export function rewindCandidates(
  events: readonly FamilyEvent[],
  limit = REWIND_LIST_LIMIT,
): { items: RewindCandidate[]; more: boolean } {
  const candidates: RewindCandidate[] = []
  for (const event of events) {
    if (!isUserRow(event)) continue
    if (turnBoundary(events, event.seq) < 0) continue
    const fullText = textOfMessage((dataOf(event) as unknown as UserMessageData).content)
    candidates.push({ seq: event.seq, preview: previewOf(fullText), fullText })
  }
  candidates.reverse()
  return { items: candidates.slice(0, limit), more: candidates.length > limit }
}

/** /fork 全量快照的切口：整条日志；结尾落在开着的 turn 内则补 turn/end 闭合。
 * 只补 turn/end{kind:'forked'}，不合成 openTurnClosers 的 tool/result 与 step/end：
 * 正常路径不可达（/fork 限 idle，轮已闭合；崩溃尾在 resume 时已被宿主修复）；
 * 若真出现 dangling tool-call，副本续聊失败按异常从简处理。 */
export function fullCopyTarget(events: readonly FamilyEvent[]): RewindTarget {
  const boundary = events.length - 1
  let openTurn: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') openTurn = asNumber((dataOf(event) as unknown as TurnEventData).turn)
    else if (event.type === 'turn/end') openTurn = undefined
  }
  return openTurn === undefined ? { boundary } : { boundary, closeTurn: openTurn }
}

// ---------------------------------------------------------------- seed 构造

/**
 * 复制历史得到的新分支 seed：前缀浅拷贝 + 自带 `session/end-seed{inherited:true}` 标记
 * +（mid-turn 截断时）合成 `turn/end{kind:'forked'}` 闭合。
 * inheritedEventCount = 前缀长（不含标记）；宿主构造器 markedSeed 判定接受该形状
 * （0.2.2-rc.5 dsh-session/src/index.ts:715-731、0.3.0-rc.1 validation.ts:410-458，
 * 与 DSH 官方 buildForkSeed 同构）。前缀内祖先的标记保留（宿主只查 cut 之后的标记）。
 */
export function buildSeed(events: readonly FamilyEvent[], target: RewindTarget): { seed: FamilyEvent[]; inheritedEventCount: number } {
  const boundary = target.boundary
  const seed: FamilyEvent[] = events.slice(0, boundary + 1)
  const last = seed[seed.length - 1]
  const time = last !== undefined && Number.isSafeInteger(last.time) ? last.time : 0
  seed.push({ type: 'session/end-seed', seq: boundary + 1, time, data: { inherited: true } })
  if (target.closeTurn !== undefined) {
    seed.push({
      type: 'turn/end',
      seq: boundary + 2,
      time,
      data: { turn: target.closeTurn, reason: { kind: 'forked' } },
    })
  }
  return { seed, inheritedEventCount: boundary + 1 }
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

/** 树行（u/a 消息行；全局行号 = 渲染顺序 1 起）。 */
export interface TreeRowView {
  readonly line: number
  readonly depth: number
  readonly session: string
  readonly seq: number
  readonly kind: 'u' | 'a'
  readonly preview: string
  readonly fullText: string
}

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
  /** 全局行号顺序（rows[i].line === i + 1）。 */
  readonly rows: readonly TreeRowView[]
  /** 非根链的分支视图（sessionId → view）。 */
  readonly branches: ReadonlyMap<string, TreeBranchView>
}

export interface FamilyTreeInput {
  readonly family: FamilyResult
  readonly memberOf: (id: string) => FamilyMember | undefined
  readonly eventsOf: (id: string) => readonly FamilyEvent[]
  readonly cutOf: (id: string) => number
  readonly currentId: string
}

interface TreeNode {
  row: { session: string; seq: number; kind: 'u' | 'a'; preview: string; fullText: string } | null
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

  // 每会话的自有行
  const ownRows = new Map<string, Array<{ seq: number; kind: 'u' | 'a'; preview: string; fullText: string }>>()
  for (const id of family.ids) {
    const cut = displayCut(id)
    const rows: Array<{ seq: number; kind: 'u' | 'a'; preview: string; fullText: string }> = []
    for (const event of eventsOf(id)) {
      if (event.seq <= cut) continue
      if (isUserRow(event)) {
        const fullText = textOfMessage((dataOf(event) as unknown as UserMessageData).content)
        rows.push({ seq: event.seq, kind: 'u', preview: previewOf(fullText), fullText })
      } else if (isAssistantRow(event)) {
        const data = dataOf(event) as { message?: { content?: unknown } }
        const fullText = textOfMessage(data.message?.content)
        rows.push({ seq: event.seq, kind: 'a', preview: previewOf(fullText), fullText })
      }
    }
    ownRows.set(id, rows)
  }

  // 链（自有行线性链；无行会话给一个 head 占位，保证分叉结构可见）
  const chains = new Map<string, TreeNode[]>()
  for (const id of family.ids) {
    const rows = ownRows.get(id) ?? []
    if (rows.length === 0) {
      chains.set(id, [{ row: null, session: id, children: [], line: null }])
    } else {
      chains.set(id, rows.map(row => ({ row: { ...row, session: id }, session: id, children: [], line: null })))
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
          if (node.row !== null && node.row.seq <= boundary) return node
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

  // 无锚分支挂到父链 head；父链以行开头时先合成 head（分支结构保持可见）
  for (const { parentId, anchor } of resolvedForks) {
    if (anchor !== undefined) continue
    const chain = chains.get(parentId)
    if (chain === undefined || chain.length === 0) continue
    const first = chain[0]!
    if (first.row !== null) {
      const head: TreeNode = { row: null, session: parentId, children: [], line: null }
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

  // DFS：根优先（链成员先、createdAt 降序），全局行号 1 起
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
  const seen = new Set<TreeNode>()
  const stack: Array<{ node: TreeNode; depth: number }> = roots
    .map(id => ({ node: chains.get(id)![0]!, depth: 0 }))
    .reverse()
  while (stack.length > 0) {
    const entry = stack.pop()
    if (entry === undefined) continue
    const { node, depth } = entry
    if (seen.has(node)) continue
    seen.add(node)
    if (node.row !== null) {
      const line = rows.length + 1
      node.line = line
      rows.push({
        line,
        depth,
        session: node.row.session,
        seq: node.row.seq,
        kind: node.row.kind,
        preview: node.row.preview,
        fullText: node.row.fullText,
      })
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i]!, depth: node.children[i]!.session === node.session ? depth : depth + 1 })
    }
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
          const node = (chains.get(cursorId) ?? []).find(candidate => candidate.row?.seq === lastRowEvent.seq)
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
    branches,
  }
}

// ---------------------------------------------------------------- /tree-list 窗口

/** 行址语法：无参（当前行 ±10）/ abs 绝对 / 相对。 */
export type TreeWindowSpec =
  | { mode: 'none' }
  | { mode: 'abs'; from: number; to: number | 'end' }
  | { mode: 'rel'; from: string; to: string }

/**
 * 解析 /tree-list 参数。非法（单参数、行址语法错、abs 起止越权、rel 含 -0）返回 null。
 * abs：起 ∈ 0|正整数、止 ∈ -1|正整数；rel：两个 ±N（+0 = 当前行合法，-0 非法）。
 */
export function parseTreeWindowSpec(args: string): TreeWindowSpec | null {
  const tokens = typeof args === 'string' ? args.trim().split(/\s+/u).filter(token => token !== '') : []
  if (tokens.length === 0) return { mode: 'none' }
  if (tokens[0] === 'abs') {
    if (tokens.length !== 3) return null
    const fromToken = tokens[1]
    const toToken = tokens[2]
    if (!/^\d+$/u.test(fromToken)) return null
    const from = Number(fromToken)
    let to: number | 'end'
    if (toToken === '-1') to = 'end'
    else if (/^\d+$/u.test(toToken) && Number(toToken) > 0) to = Number(toToken)
    else return null
    return { mode: 'abs', from, to }
  }
  if (tokens.length !== 2) return null
  // -0 与 +0 语义相同（都指向当前行），但需求行址以符号表方向：拒绝 -0。
  const address = /^[+-]\d+$/u
  if (tokens.includes('-0')) return null
  if (!address.test(tokens[0]!) || !address.test(tokens[1]!)) return null
  return { mode: 'rel', from: tokens[0]!, to: tokens[1]! }
}

/**
 * 把行址解析成窗口并收拢。解析后要求 止 ≥ 起（不互换）；两端收拢进
 * [1, totalRows]（越过首行取首行、越过末行取末行，不回绕）；无行树返回空窗。
 * 返回 null = 用法错误（止 < 起）。
 */
export function resolveTreeWindow(
  spec: TreeWindowSpec,
  currentLine: number | null,
  totalRows: number,
): { from: number; to: number } | null {
  const current = currentLine ?? 0
  let fromPos: number
  let toPos: number
  if (spec.mode === 'none') {
    fromPos = current - 10
    toPos = current + 10
  } else if (spec.mode === 'abs') {
    fromPos = spec.from
    toPos = spec.to === 'end' ? totalRows : spec.to
  } else {
    fromPos = current + Number(spec.from)
    toPos = current + Number(spec.to)
  }
  if (toPos < fromPos) return null
  if (totalRows <= 0) return { from: 1, to: 0 }
  const clamp = (value: number): number => Math.min(Math.max(value, 1), totalRows)
  return { from: clamp(fromPos), to: clamp(toPos) }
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
 * 渲染窗口内行集：首行「会话树（N 个会话）：」+ 根会话行；行 = `<n>  u|a <preview>`
 * （a 行无文本用 noBody）；分支头只在「该分支在窗口内出现自有行」时、其首行之前
 * 输出（`├|└ 分支 <短id>（从 #<锚行号> 后分叉）`，无锚省略括号）；`· 当前` 标
 * 当前会话行（根行/分支头）；`◀` 标当前行（在窗内时）。缩进：根行 4、行 6+2*深度、
 * 分支头 = 父行缩进。树整体不做段落化改写（调用方走 raw）。
 */
export function renderTreeText(
  model: TreeModel,
  window: { from: number; to: number },
  labels: TreeLabels,
): string {
  const lines: string[] = [labels.header(model.count)]
  const rootCurrent = model.currentId === model.rootId
  lines.push(
    `    ${shortId(model.rootId)} · ${model.rootCwd ?? '--'}${rootCurrent ? ` ${labels.currentMark}` : ''}`,
  )
  const opened = new Set<string>()
  for (const row of model.rows) {
    if (row.line < window.from || row.line > window.to) continue
    const branch = model.branches.get(row.session)
    if (branch !== undefined && !opened.has(row.session)) {
      opened.add(row.session)
      const indent = ' '.repeat(Math.max(4, 4 + 2 * branch.depth))
      const reference = branch.anchorLine !== null ? `（从 #${branch.anchorLine} 后分叉）` : ''
      lines.push(
        `${indent}${branch.last ? '└' : '├'} 分支 ${shortId(row.session)}${reference}`
        + `${row.session === model.currentId ? labels.currentMark : ''}`,
      )
    }
    const indent = ' '.repeat(6 + 2 * row.depth)
    const preview = row.preview !== '' ? row.preview : (row.kind === 'a' ? labels.noBody : '')
    lines.push(
      `${indent}${row.line}  ${row.kind} ${preview}`
      + `${row.line === model.currentLine ? ` ${labels.cursor}` : ''}`,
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
