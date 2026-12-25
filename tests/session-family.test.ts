// family.ts 纯逻辑单测：切口算法、seed 构造、候选枚举、家族计算、树索引、
// 窗口解析、渲染（需求 §3 的树示例做 byte-exact 黄金断言）。
// 事件数组手造（seq 从 0 连续），不涉及 ctx/IO。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PREVIEW_LIMIT, assistantCutAt, buildTree, clampRange, computeFamily,
  previewOf, recordedPresetOf, renderTreeText,
  resolveTreeWindow, rewindCandidates, textOfMessage, userCutAt,
} from '../dist/src/session/family.js'
import type { FamilyEvent, FamilyMember, TreeLabels, TreeWindowSpec } from '../src/session/family.js'

// ---------------------------------------------------------------- 事件构造

/** builder 产出的测试事件（seq = 下标；data 是构造时的 Record）。 */
interface BuilderEvent extends FamilyEvent {
  readonly data: Record<string, unknown>
}

/** turn/step 定位选项（user/assistant/tool 行共用）。 */
interface StepOptions {
  turn?: number
  step?: number
}

/** user/message 行的 content 视图（断言用：首段文本）。 */
type UserContentView = Array<{ text: string }>

const firstText = (event: BuilderEvent): string => (event.data.content as UserContentView)[0].text

/** 顺序追加事件（seq = 当前长度）。 */
function builder() {
  const events: BuilderEvent[] = []
  const add = (type: string, data: Record<string, unknown> = {}): BuilderEvent => {
    const event: BuilderEvent = { type, seq: events.length, time: 1000 + events.length, data }
    events.push(event)
    return event
  }
  return {
    events,
    add,
    turnStart: (turn = 1) => add('turn/start', { turn }),
    turnEnd: (turn = 1, reason: Record<string, unknown> = { kind: 'completed' }) => add('turn/end', { turn, reason }),
    stepStart: (turn = 1, step = 1) => add('step/start', { turn, step }),
    stepEnd: (turn = 1, step = 1) => add('step/end', { turn, step }),
    user: (text: string, { turn = 1, step = 1, source = 'user' }: StepOptions & { source?: string } = {}) =>
      add('user/message', { id: `m${events.length}`, turn, step, role: 'user', content: [{ type: 'text', text }], source: { kind: source } }),
    assistant: (text: string, { turn = 1, step = 1 }: StepOptions = {}) =>
      add('assistant/message', { turn, step, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
    toolCall: (name: string, { turn = 1, step = 1 }: StepOptions = {}) =>
      add('tool/call', { callId: `c${events.length}`, turn, step, name, arguments: {} }),
    toolResult: (name: string, { turn = 1, step = 1 }: StepOptions = {}) =>
      add('tool/result', { turn, step, message: { role: 'tool', source: { kind: 'tool', name } } }),
    preset: (id: string) => add('agent-preset/selected', { agentPreset: id }),
    claim: (target: 'next-turn' | 'next-step' = 'next-turn', removedCount = 1) =>
      add('agent/inbox/spliced', { target, start: 0, removedCount, inserted: [] }),
    compaction: (summaryText: string, id = 'k1', turn: number | null = null) => {
      add('compaction/start', { compactionId: id, turn })
      add('compaction/summary', {
        compactionId: id, summary: [{ type: 'text', text: summaryText }],
        shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [], shadowedTokenCount: 0, provider: 'p', model: 'm',
      })
      add('user/message', {
        id: `ck${events.length}`, turn, role: 'user',
        content: [{ type: 'text', text: 'checkpoint' }], source: { kind: 'compact-checkpoint' },
      })
      add('compaction/end', { compactionId: id, turn })
    },
  }
}

/** 复制父前缀 + 标记 + 自有事件（模拟宿主 markedSeed 形状；seq 统一重排为下标）。 */
function seedChild(parentEvents: BuilderEvent[], ownEvents: BuilderEvent[]) {
  const events: BuilderEvent[] = [
    ...parentEvents.map(event => ({ ...event })),
    { type: 'session/end-seed', seq: -1, time: parentEvents.at(-1)?.time ?? 1000, data: { inherited: true } },
    ...ownEvents.map(event => ({ ...event })),
  ]
  const fixed = events.map((event, index) => (event.seq === index ? event : { ...event, seq: index }))
  return { events: fixed, cut: parentEvents.length }
}

// ---------------------------------------------------------------- 切口锚定（userCutAt / assistantCutAt）

test('userCutAt: first message of a turn drops the whole turn (turn/start - 1)', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.claim(); b.stepStart(2, 1); b.user('two')
  const events = b.events
  const user2 = events.find(event => event.type === 'user/message' && firstText(event) === 'two')
  assert.ok(user2) // 上一行 b.user('two') 已追加
  assert.equal(userCutAt(events, user2.seq), events.find(event => event.type === 'turn/start' && event.seq > 5)!.seq - 1)
})

test('userCutAt: steer message keeps the completed steps before it (previous step/end)', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1)
  b.claim(); b.stepStart(1, 2); b.user('steer'); b.assistant('a2'); b.stepEnd(1, 2); b.turnEnd(1)
  const events = b.events
  const steer = events.find(event => event.type === 'user/message' && firstText(event) === 'steer')
  assert.ok(steer) // 上一行 b.user('steer') 已追加
  const stepEnd1 = events.find(event => event.type === 'step/end')!
  assert.equal(userCutAt(events, steer.seq), stepEnd1.seq)
})

test('userCutAt: pre-step auto-compaction between the claim and step/start still anchors', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2)
  b.claim()
  // pre-step 自动压缩：事务四事件夹在领取簇与 step/start 之间（research §4）。
  b.add('compaction/start', { compactionId: 'k1', turn: 2 })
  b.add('compaction/summary', { compactionId: 'k1', summary: [{ type: 'text', text: 'compact' }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [], shadowedTokenCount: 0, provider: 'p', model: 'm' })
  b.add('user/message', { id: 'ck1', turn: 2, role: 'user', content: [{ type: 'text', text: 'checkpoint' }], source: { kind: 'compact-checkpoint' } })
  b.add('compaction/end', { compactionId: 'k1', turn: 2 })
  b.stepStart(2, 1); b.user('two')
  const events = b.events
  const user2 = events.find(event => event.type === 'user/message' && firstText(event) === 'two')
  assert.ok(user2) // 上一行 b.user('two') 已追加
  const turnStart2 = events.find(event => event.type === 'turn/start' && event.seq > 5)!
  assert.equal(userCutAt(events, user2.seq), turnStart2.seq - 1)
})

test('userCutAt: dual claim cluster (next-step clear + next-turn take) stops above the run', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1)
  b.claim('next-step', 2); b.claim('next-turn', 1)
  b.stepStart(1, 2); b.user('steer'); b.assistant('a2'); b.stepEnd(1, 2); b.turnEnd(1)
  const events = b.events
  const steer = events.find(event => event.type === 'user/message' && firstText(event) === 'steer')
  assert.ok(steer) // 上一行 b.user('steer') 已追加
  const stepEnd1 = events.find(event => event.type === 'step/end')!
  assert.equal(userCutAt(events, steer.seq), stepEnd1.seq)
})

test('userCutAt: turn-stopping window mixed-in events become the anchor (known deviation)', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  // turn-stopping await 窗口：workspace/changes 与迟到的入队落在边界与领取簇之间。
  b.turnStart(2)
  b.add('workspace/changes', { turn: 2, changes: [] })
  b.add('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'late', role: 'user', content: [], source: { kind: 'user' } }] })
  b.claim()
  b.stepStart(2, 1); b.user('two')
  const events = b.events
  const user2 = events.find(event => event.type === 'user/message' && firstText(event) === 'two')
  assert.ok(user2) // 上一行 b.user('two') 已追加
  // 锚 = 领取簇上方第一个非领取事件 = 迟到的入队 splice（混入事件中最低者，workspace/changes 在其上）。
  const lateEnqueue = events.find(
    event => event.type === 'agent/inbox/spliced' && Array.isArray((event.data as { inserted?: unknown[] }).inserted)
      && (event.data as { inserted?: unknown[] }).inserted!.length > 0,
  )!
  assert.equal(userCutAt(events, user2.seq), lateEnqueue.seq) // 停在混入事件（多含几条模型不可见事件）
})

test('userCutAt: minimal log (nothing before the turn) is -1', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one')
  const user = b.events.find(event => event.type === 'user/message')
  assert.ok(user) // 上一行 b.user('one') 已追加
  assert.equal(userCutAt(b.events, user.seq), -1)
})

test('userCutAt: real-host shape (internal context events before the first turn) is rewindable', () => {
  const b = builder()
  b.add('user/message', { id: 'ctx0', role: 'user', content: [{ type: 'text', text: 'agent instructions' }], source: { kind: 'runtime-context' } })
  b.add('system/message', { id: 'sys0', message: { role: 'system', content: [] } })
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('hello')
  const user = b.events.find(event => event.type === 'user/message' && firstText(event) === 'hello')
  assert.ok(user) // 上一行 b.user('hello') 已追加
  const turnStart = b.events.find(event => event.type === 'turn/start')!
  assert.equal(userCutAt(b.events, user.seq), turnStart.seq - 1)
  assert.ok(userCutAt(b.events, user.seq) >= 0)
})

test('userCutAt: two messages claimed by one step share the same cut', () => {
  const b = builder()
  b.turnStart(1)
  b.claim('next-step', 2) // 一次领取两条
  b.stepStart(1, 1); b.user('one'); b.user('two'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  const events = b.events
  const [one, two] = events.filter(event => event.type === 'user/message')
  assert.ok(one && two) // 上一行 b.user(...) 已追加
  assert.equal(userCutAt(events, one.seq), userCutAt(events, two.seq))
  assert.equal(userCutAt(events, two.seq), events.find(event => event.type === 'turn/start')!.seq - 1)
})

test('userCutAt: row without a claim event (malformed) is -1', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('no claim')
  const user = b.events.find(event => event.type === 'user/message')
  assert.ok(user) // 上一行 b.user('no claim') 已追加
  assert.equal(userCutAt(b.events, user.seq), -1)
})

test('assistantCutAt: single-step turn cuts at its step/end', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  const events = b.events
  const a1 = events.find(event => event.type === 'assistant/message')!
  assert.equal(assistantCutAt(events, a1.seq), events.find(event => event.type === 'step/end')!.seq)
})

test('assistantCutAt: first step of a multi-step turn keeps the whole step (tools included)', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.toolCall('read'); b.toolResult('read'); b.stepEnd(1, 1)
  b.claim(); b.stepStart(1, 2); b.assistant('a2'); b.stepEnd(1, 2); b.turnEnd(1)
  const events = b.events
  const a1 = events.find(event => event.type === 'assistant/message')!
  const stepEnd1 = events.find(event => event.type === 'step/end')!
  assert.equal(assistantCutAt(events, a1.seq), stepEnd1.seq)
})

test('assistantCutAt: open tail with no step/end ahead falls back to the log end', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one'); b.assistant('running')
  const events = b.events
  const aRunning = events.find(event => event.type === 'assistant/message')!
  assert.equal(assistantCutAt(events, aRunning.seq), events.length - 1)
})

// ---------------------------------------------------------------- rewindCandidates

test('rewindCandidates lists newest first and pre-filters the root first turn', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('first'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.claim(); b.stepStart(2, 1); b.user('second'); b.stepEnd(2, 1); b.turnEnd(2)
  b.turnStart(3); b.claim(); b.stepStart(3, 1); b.user('third'); b.stepEnd(3, 1); b.turnEnd(3)
  const { items, more } = rewindCandidates(b.events)
  assert.deepEqual(items.map(item => item.preview), ['third', 'second'])
  assert.equal(more, false)
  assert.equal(items[0].fullText, 'third')
})

test('rewindCandidates caps at 10 and reports more', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('first'); b.assistant('a'); b.stepEnd(1, 1); b.turnEnd(1)
  for (let i = 2; i <= 12; i++) {
    b.turnStart(i); b.claim(); b.stepStart(i, 1); b.user(`msg ${i}`); b.stepEnd(i, 1); b.turnEnd(i)
  }
  const { items, more } = rewindCandidates(b.events)
  assert.equal(items.length, 10)
  assert.equal(more, true)
  assert.equal(items[0].preview, 'msg 12')
  assert.equal(items[9].preview, 'msg 3')
})

test('rewindCandidates excludes async sources and joins multi-part text', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('first'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.claim(); b.stepStart(2, 1)
  b.add('user/message', {
    id: 'm1', turn: 2, step: 1, role: 'user',
    content: [{ type: 'text', text: 'part one' }, { type: 'text', text: 'part two' }],
    source: { kind: 'user' },
  })
  b.add('user/message', {
    id: 'm2', turn: 2, step: 1, role: 'user',
    content: [{ type: 'text', text: 'async notice' }],
    source: { kind: 'tool-jobs' },
  })
  b.turnEnd(2)
  const { items } = rewindCandidates(b.events)
  assert.equal(items.length, 1)
  assert.equal(items[0].fullText, 'part one\npart two')
  assert.equal(items[0].preview, 'part one')
})

test('rewindCandidates keeps a branch session own first turn (inherited prefix precedes)', () => {
  const root = builder()
  root.turnStart(1); root.claim(); root.stepStart(1, 1); root.user('first'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  const own = builder()
  own.turnStart(1); own.claim(); own.stepStart(1, 1); own.user('branch first')
  const { events } = seedChild(root.events, own.events)
  const { items } = rewindCandidates(events)
  assert.deepEqual(items.map(item => item.preview), ['branch first'])
})

// ---------------------------------------------------------------- computeFamily

function member(overrides: Partial<FamilyMember> = {}): FamilyMember {
  return { id: 's0', cwd: '/w', createdAt: 1, ...overrides }
}

test('computeFamily: ancestor chain plus all descendants of the topmost; subagents excluded', () => {
  const members = [
    member({ id: 'root', parentSession: undefined, createdAt: 1 }),
    member({ id: 'mid', parentSession: 'root', createdAt: 2 }),
    member({ id: 'current', parentSession: 'mid', createdAt: 3 }),
    member({ id: 'sibling', parentSession: 'root', createdAt: 4 }),
    member({ id: 'cousin', parentSession: 'sibling', createdAt: 5 }),
    member({ id: 'sub', parentSession: 'current', createdAt: 6, origin: 'subagent' }),
    member({ id: 'deep', parentSession: 'sub', createdAt: 7, delegationDepth: 1 }),
  ]
  const family = computeFamily(members, 'current')
  assert.deepEqual([...family.ids].sort(), ['cousin', 'current', 'mid', 'root', 'sibling'])
  assert.equal(family.root, 'root')
  assert.equal(family.count, 5)
  assert.equal(family.tooLarge, false)
})

test('computeFamily: missing parent stops the walk (current becomes the root)', () => {
  const members = [member({ id: 'current', parentSession: 'deleted', createdAt: 1 })]
  const family = computeFamily(members, 'current')
  assert.deepEqual([...family.ids], ['current'])
  assert.equal(family.root, 'current')
})

test('computeFamily: over 24 members flags tooLarge but reports the count', () => {
  const members = [member({ id: 'root', createdAt: 0 })]
  for (let i = 1; i <= 25; i++) members.push(member({ id: `s${i}`, parentSession: 'root', createdAt: i }))
  const family = computeFamily(members, 's1')
  assert.equal(family.count, 26)
  assert.equal(family.tooLarge, true)
})

test('computeFamily: parent cycle does not hang', () => {
  const members = [
    member({ id: 'a', parentSession: 'b', createdAt: 1 }),
    member({ id: 'b', parentSession: 'a', createdAt: 2 }),
    member({ id: 'current', parentSession: 'a', createdAt: 3 }),
  ]
  const family = computeFamily(members, 'current')
  assert.ok(family.ids.includes('current'))
  assert.ok(family.ids.includes('a'))
  assert.ok(family.ids.includes('b'))
})

// ---------------------------------------------------------------- buildTree + render（需求 §3 黄金示例）

const TREE_LABELS: TreeLabels = {
  header: count => `会话树（${count} 个会话）：`,
  noBody: '（无正文）',
  currentMark: '· 当前',
  cursor: '◀',
}

function exampleFamily() {
  const root = builder()
  root.turnStart(1)
  root.stepStart(1, 1)
  root.user('帮我看看 README 里的命令有没有过时')
  root.assistant('我先对照命令目录检查了一遍，/whoami 和 /stop 已删除但 README 还提到')
  root.stepEnd(1, 1)
  root.turnEnd(1)

  const b1 = builder()
  b1.turnStart(1)
  b1.stepStart(1, 1)
  b1.user('只改 README，别动 CHANGELOG')
  b1.assistant('已删除 README 中 /whoami 和 /stop 的引用')
  b1.stepEnd(1, 1)
  b1.turnEnd(1)
  const branch1 = seedChild(root.events, b1.events)

  const c9 = builder()
  c9.turnStart(1)
  c9.stepStart(1, 1)
  c9.user('把过时的命令从文档里全删掉')
  c9.assistant('已删除 /whoami、/stop、/cancel 的所有残留引用，共 3 处')
  c9.stepEnd(1, 1)
  c9.turnEnd(1)
  c9.turnStart(2)
  c9.stepStart(2, 1)
  c9.user('再提交一下')
  const branchCurrent = seedChild(root.events, c9.events)

  const members = [
    { id: 'a3f8c2d1-1111-1111-1111-111111111111', cwd: '~/code/dsh-imi', createdAt: 1, parentSession: undefined },
    { id: 'b7e4f21c-2222-2222-2222-222222222222', cwd: '~/code/dsh-imi', createdAt: 2, parentSession: 'a3f8c2d1-1111-1111-1111-111111111111' },
    { id: 'c9f2a05e-3333-3333-3333-333333333333', cwd: '~/code/dsh-imi', createdAt: 3, parentSession: 'a3f8c2d1-1111-1111-1111-111111111111' },
  ]
  const eventsOf = new Map([
    ['a3f8c2d1-1111-1111-1111-111111111111', root.events],
    ['b7e4f21c-2222-2222-2222-222222222222', branch1.events],
    ['c9f2a05e-3333-3333-3333-333333333333', branchCurrent.events],
  ])
  const cutOf = new Map([
    ['a3f8c2d1-1111-1111-1111-111111111111', 0],
    ['b7e4f21c-2222-2222-2222-222222222222', branch1.cut],
    ['c9f2a05e-3333-3333-3333-333333333333', branchCurrent.cut],
  ])
  const currentId = 'c9f2a05e-3333-3333-3333-333333333333'
  const family = computeFamily(members, currentId)
  const model = buildTree({
    family,
    memberOf: id => members.find(m => m.id === id),
    eventsOf: id => eventsOf.get(id)!, // members 的 id 都在 eventsOf 里（上方同一张表构造）
    cutOf: id => cutOf.get(id) ?? 0,
    currentId,
  })
  return { model, members }
}

test('renderTreeText reproduces the requirement §3 example rows byte-exact (abs 0 -1; the compact-row format is covered below)', () => {
  const { model } = exampleFamily()
  const window = resolveTreeWindow({ mode: 'abs', from: 0, to: Infinity }, model.currentLine, model.totalRows)
  assert.ok(window) // abs 0 -1 覆盖全部行
  const text = renderTreeText(model, window, TREE_LABELS)
  assert.equal(text, [
    '会话树（3 个会话）：',
    '    a3f8c2d1 · ~/code/dsh-imi',
    '      0  u 帮我看看 README 里的命令有没有过时',
    '      1  a 我先对照命令目录检查了一遍，/whoami 和 /stop 已删除但 README 还提到',
    '      ├ 分支 b7e4f21c（从 #1 后分叉）',
    '        2  u 只改 README，别动 CHANGELOG',
    '        3  a 已删除 README 中 /whoami 和 /stop 的引用',
    '      └ 分支 c9f2a05e（从 #1 后分叉）· 当前',
    '        4  u 把过时的命令从文档里全删掉',
    '        5  a 已删除 /whoami、/stop、/cancel 的所有残留引用，共 3 处',
    '        6  u 再提交一下 ◀',
  ].join('\n'))
  assert.equal(model.totalRows, 7)
  assert.deepEqual(model.rows.map(row => row.line), [0, 1, 2, 3, 4, 5, 6])
  assert.equal(model.currentLine, 6)
})

test('renderTreeText windows: relative around the current row and header suppression (0-based closed ranges)', () => {
  const { model } = exampleFamily()
  const window = resolveTreeWindow({ mode: 'rel', from: -10, to: 0 }, model.currentLine, model.totalRows)
  // 全部落在窗内（树只有 7 行）；等价于 -10 0 显示到当前行（行号 0..6）
  assert.deepEqual(window, { start: 0, end: 6 })
  // 窗口只含 4..6：只显示该分支头
  const narrow = resolveTreeWindow({ mode: 'abs', from: 4, to: 6 }, model.currentLine, model.totalRows)
  assert.deepEqual(narrow, { start: 4, end: 6 })
  assert.ok(narrow) // 上一行已断言窗口形状
  const text = renderTreeText(model, narrow, TREE_LABELS)
  assert.equal(text, [
    '会话树（3 个会话）：',
    '    a3f8c2d1 · ~/code/dsh-imi',
    '      └ 分支 c9f2a05e（从 #1 后分叉）· 当前',
    '        4  u 把过时的命令从文档里全删掉',
    '        5  a 已删除 /whoami、/stop、/cancel 的所有残留引用，共 3 处',
    '        6  u 再提交一下 ◀',
  ].join('\n'))
  // 窗口只含根的行（0..1）：无分支头
  const rootOnly = resolveTreeWindow({ mode: 'abs', from: 0, to: 1 }, model.currentLine, model.totalRows)
  assert.deepEqual(rootOnly, { start: 0, end: 1 })
  assert.ok(rootOnly) // 上一行已断言窗口形状
  const rootText = renderTreeText(model, rootOnly, TREE_LABELS)
  assert.equal(rootText, [
    '会话树（3 个会话）：',
    '    a3f8c2d1 · ~/code/dsh-imi',
    '      0  u 帮我看看 README 里的命令有没有过时',
    '      1  a 我先对照命令目录检查了一遍，/whoami 和 /stop 已删除但 README 还提到',
  ].join('\n'))
  // 当前行在窗外 → 无 ◀
  const off = renderTreeText(model, { start: 0, end: 2 }, TREE_LABELS)
  assert.ok(!off.includes('◀'))
})

test('buildTree: main continuation precedes branch subtrees (DFS pre-order)', () => {
  // 根在分叉点之后还有自有行：主干行先输出，分支头随后（从 #N 引用的行号可能远在前面）。
  const root = builder()
  root.turnStart(1); root.stepStart(1, 1); root.user('one'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  const forkPoint = root.events.length
  root.turnStart(2); root.stepStart(2, 1); root.user('two'); root.assistant('a2'); root.stepEnd(2, 1); root.turnEnd(2)
  const own = builder()
  own.turnStart(1); own.stepStart(1, 1); own.user('branch'); own.turnEnd(1)
  const branch = seedChild(root.events.slice(0, forkPoint), own.events)
  const members = [
    { id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined },
    { id: 'branch', cwd: '/w', createdAt: 2, parentSession: 'root' },
  ]
  const eventsOf = new Map([['root', root.events], ['branch', branch.events]])
  const cutOf = new Map([['root', 0], ['branch', branch.cut]])
  const model = buildTree({
    family: computeFamily(members, 'root'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: id => eventsOf.get(id)!, // root/branch 都在 eventsOf 里（上方同一张表构造)
    cutOf: id => cutOf.get(id) ?? 0,
    currentId: 'root',
  })
  assert.deepEqual(model.rows.map(row => [row.line, row.session, row.kind]), [
    [0, 'root', 'u'], [1, 'root', 'a'], [2, 'root', 'u'], [3, 'root', 'a'],
    [4, 'branch', 'u'],
  ])
  assert.equal(model.branches.get('branch')!.anchorLine, 1) // 上一行已断言 branch 行存在
  const text = renderTreeText(model, { start: 0, end: 4 }, TREE_LABELS)
  assert.ok(text.includes('└ 分支 branch（从 #1 后分叉）'))
})

test('buildTree: orphan (parent log missing) shows its whole log, no branch header', () => {
  const root = builder()
  root.turnStart(1); root.stepStart(1, 1); root.user('one'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  const own = builder()
  own.turnStart(1); own.stepStart(1, 1); own.user('two'); own.assistant('a2'); own.stepEnd(1, 1); own.turnEnd(1)
  const orphan = seedChild(root.events, own.events)
  // orphan 的 parent 'gone' 不在家族内 → 按 detached 根处理，显示全量（含继承前缀的行）
  const members = [
    { id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined },
    { id: 'orphan', cwd: '/w', createdAt: 2, parentSession: 'gone' },
  ]
  const model = buildTree({
    family: computeFamily(members, 'orphan'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: id => (id === 'root' ? root.events : orphan.events),
    cutOf: id => (id === 'root' ? 0 : orphan.cut),
    currentId: 'orphan',
  })
  // 全量显示：继承前缀的行（one/a1）+ 自有行（two/a2），全部归在 orphan 链上
  assert.deepEqual(model.rows.map(row => [row.session, row.kind, row.preview]), [
    ['orphan', 'u', 'one'],
    ['orphan', 'a', 'a1'],
    ['orphan', 'u', 'two'],
    ['orphan', 'a', 'a2'],
  ])
  assert.equal(model.branches.get('orphan'), undefined) // 无父边 → 根，不显示分支头
  assert.equal(model.currentLine, 3)
})

test('buildTree: current session without own rows marks the ancestor row', () => {
  const root = builder()
  root.turnStart(1); root.stepStart(1, 1); root.user('one'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  const own = builder() // 无自有行（刚分叉未发言）
  const current = seedChild(root.events, own.events)
  const members = [
    { id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined },
    { id: 'current', cwd: '/w', createdAt: 2, parentSession: 'root' },
  ]
  const model = buildTree({
    family: computeFamily(members, 'current'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: id => (id === 'root' ? root.events : current.events),
    cutOf: id => (id === 'root' ? 0 : current.cut),
    currentId: 'current',
  })
  assert.equal(model.totalRows, 2) // 行都在 root 链上
  assert.equal(model.currentLine, 1) // 当前行 = current 日志最后一条行（a1，显示在 root 链上）
  assert.deepEqual(model.rows.map(row => row.session), ['root', 'root'])
})

test('buildTree: assistant row without text renders （无正文） and stays addressable', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one')
  b.add('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [] } })
  b.stepEnd(1, 1); b.turnEnd(1)
  const members = [{ id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined }]
  const model = buildTree({
    family: computeFamily(members, 'root'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: () => b.events,
    cutOf: () => 0,
    currentId: 'root',
  })
  const text = renderTreeText(model, { start: 0, end: 1 }, TREE_LABELS)
  assert.ok(text.includes('1  a （无正文）'))
  assert.equal(model.currentLine, 1)
})

test('buildTree: a row without text previews the tool-call summary (names joined in order)', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('one')
  b.add('assistant/message', {
    turn: 1, step: 1,
    message: {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
        { type: 'tool-call', id: 'c2', name: 'read', arguments: '{}' },
        { type: 'tool-call', id: 'c3', name: 'read', arguments: '{}' },
      ],
    },
  })
  b.stepEnd(1, 1); b.turnEnd(1)
  const members = [{ id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined }]
  const model = buildTree({
    family: computeFamily(members, 'root'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: () => b.events,
    cutOf: () => 0,
    currentId: 'root',
  })
  assert.equal(model.rows[1]!.preview, 'bash、read、read') // 重复保留、按调用顺序
  // 无正文无工具调用 → （无正文）
  const text = renderTreeText(model, { start: 0, end: 1 }, TREE_LABELS)
  assert.ok(text.includes('1  a bash、read、read'))
})

test('buildTree: compaction rows render between own rows, take no line numbers, and follow the window', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('first'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.compaction('已压缩 38 行早期对话')
  b.turnStart(2); b.claim(); b.stepStart(2, 1); b.user('second'); b.assistant('a2'); b.stepEnd(2, 1); b.turnEnd(2)
  const members = [{ id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined }]
  const model = buildTree({
    family: computeFamily(members, 'root'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: () => b.events,
    cutOf: () => 0,
    currentId: 'root',
  })
  assert.deepEqual(model.rows.map(row => row.line), [0, 1, 2, 3]) // c 不占行号
  const all = renderTreeText(model, { start: 0, end: 3 }, TREE_LABELS)
  assert.equal(all, [
    '会话树（1 个会话）：',
    '    root · /w · 当前',
    '      0  u first',
    '      1  a a1',
    '         c 已压缩 38 行早期对话',
    '      2  u second',
    '      3  a a2 ◀',
  ].join('\n'))
  // 窗口只含其跟随行（2..3）→ c 显示；跟随行出窗（0..1）→ c 隐藏。
  assert.ok(renderTreeText(model, { start: 2, end: 3 }, TREE_LABELS).includes('c 已压缩'))
  assert.ok(!renderTreeText(model, { start: 0, end: 1 }, TREE_LABELS).includes('c 已压缩'))
})

test('buildTree: a compaction at the log end follows its preceding own row', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('first'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.compaction('末尾压缩摘要')
  const members = [{ id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined }]
  const model = buildTree({
    family: computeFamily(members, 'root'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: () => b.events,
    cutOf: () => 0,
    currentId: 'root',
  })
  const compaction = model.display.find(entry => entry.kind === 'c')!
  assert.equal(compaction.followLine, 1) // 无后继自有行 → 随其前（行 1）
  const all = renderTreeText(model, { start: 0, end: 1 }, TREE_LABELS)
  assert.ok(all.includes('1  a a1'))
  assert.ok(all.includes('c 末尾压缩摘要'))
  assert.ok(!renderTreeText(model, { start: 0, end: 0 }, TREE_LABELS).includes('c 末尾压缩摘要'))
})

test('buildTree: failed compaction and prune produce no rows; a compaction below the cut is hidden', () => {
  const b = builder()
  b.turnStart(1); b.claim(); b.stepStart(1, 1); b.user('first'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.add('compaction/start', { compactionId: 'k2', turn: null })
  b.add('compaction/end', { compactionId: 'k2', turn: null, error: 'model refused' }) // 失败压缩：无 summary
  b.add('compaction/prune', { shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [], shadowedTokenCount: 0 })
  b.turnStart(2); b.claim(); b.stepStart(2, 1); b.user('second'); b.stepEnd(2, 1); b.turnEnd(2)
  const members = [{ id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined }]
  const model = buildTree({
    family: computeFamily(members, 'root'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: () => b.events,
    cutOf: () => 0,
    currentId: 'root',
  })
  assert.equal(model.display.filter(entry => entry.kind === 'c').length, 0)
  // cut 之下的 summary（继承前缀里）也不显示：branch 的 cut 覆盖 root 的压缩事务。
  const root = builder()
  root.turnStart(1); root.claim(); root.stepStart(1, 1); root.user('first'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  root.compaction('继承前缀里的压缩')
  const own = builder()
  own.turnStart(1); own.claim(); own.stepStart(1, 1); own.user('branch'); own.stepEnd(1, 1); own.turnEnd(1)
  const branch = seedChild(root.events, own.events)
  const branchMembers = [
    { id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined },
    { id: 'branch', cwd: '/w', createdAt: 2, parentSession: 'root' },
  ]
  const branchModel = buildTree({
    family: computeFamily(branchMembers, 'branch'),
    memberOf: id => branchMembers.find(m => m.id === id),
    eventsOf: id => (id === 'root' ? root.events : branch.events),
    cutOf: id => (id === 'root' ? 0 : branch.cut),
    currentId: 'branch',
  })
  // root 的 c 是 root 的自有条目（正常显示）；branch 自身的 c = 0——继承前缀里的
  // summary 在 branch.cut 之下，不属于 branch 的自有条目。
  const compactions = branchModel.display.filter(entry => entry.kind === 'c')
  assert.equal(compactions.length, 1)
  assert.equal((compactions[0] as { session: string }).session, 'root')
  assert.equal(compactions[0]!.preview, '继承前缀里的压缩')
})

test('buildTree: a fork whose first own entry is a compaction row gets its branch header before it', () => {
  // fork 子会话的自有事件从 pre-step 自动压缩开始：分支的第一个显示项是 c 行。
  const root = builder()
  root.turnStart(1); root.claim(); root.stepStart(1, 1); root.user('one'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  const forkPoint = root.events.length
  const own = builder()
  own.compaction('分支前压缩')
  own.turnStart(1); own.claim(); own.stepStart(1, 1); own.user('branch'); own.stepEnd(1, 1); own.turnEnd(1)
  const branch = seedChild(root.events.slice(0, forkPoint), own.events)
  const members = [
    { id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined },
    { id: 'branch', cwd: '/w', createdAt: 2, parentSession: 'root' },
  ]
  const model = buildTree({
    family: computeFamily(members, 'branch'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: id => (id === 'root' ? root.events : branch.events),
    cutOf: id => (id === 'root' ? 0 : branch.cut),
    currentId: 'branch',
  })
  const text = renderTreeText(model, { start: 0, end: 3 }, TREE_LABELS)
  const headerIndex = text.indexOf('分支 branch（从 #1 后分叉）· 当前')
  const compactionIndex = text.indexOf('c 分支前压缩')
  const firstBranchRowIndex = text.indexOf('2  u branch')
  assert.ok(headerIndex >= 0 && compactionIndex > headerIndex && firstBranchRowIndex > compactionIndex)
})

test('buildTree: findAnchor skips compaction entries (fork cut lands after a summary)', () => {
  // /fork 的 cut 落在日志末、末尾恰是手动 /compact 的 summary：锚必须仍引用最后一个 u/a 行。
  const root = builder()
  root.turnStart(1); root.claim(); root.stepStart(1, 1); root.user('one'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  root.compaction('末尾压缩摘要')
  const forkPoint = root.events.length // cut 的 boundary = forkPoint - 1 = compaction/end（> summary 的 seq）
  const own = builder()
  own.turnStart(1); own.claim(); own.stepStart(1, 1); own.user('branch'); own.stepEnd(1, 1); own.turnEnd(1)
  const branch = seedChild(root.events.slice(0, forkPoint), own.events)
  const members = [
    { id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined },
    { id: 'branch', cwd: '/w', createdAt: 2, parentSession: 'root' },
  ]
  const model = buildTree({
    family: computeFamily(members, 'branch'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: id => (id === 'root' ? root.events : branch.events),
    cutOf: id => (id === 'root' ? 0 : branch.cut),
    currentId: 'branch',
  })
  const branchView = model.branches.get('branch')!
  assert.equal(branchView.anchorLine, 1) // 锚 = 最后一个 u/a 行（a1，行 1），不是 c 条目
  const text = renderTreeText(model, { start: 0, end: 3 }, TREE_LABELS)
  assert.ok(text.includes('（从 #1 后分叉）'))
})

test('buildTree: a session whose own entries are only compactions renders nothing for it', () => {
  const root = builder()
  root.turnStart(1); root.claim(); root.stepStart(1, 1); root.user('one'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  const forkPoint = root.events.length
  const own = builder()
  own.compaction('只有压缩') // 自有条目只有 c：不进 display，但分叉结构保持
  const branch = seedChild(root.events.slice(0, forkPoint), own.events)
  const members = [
    { id: 'root', cwd: '/w', createdAt: 1, parentSession: undefined },
    { id: 'branch', cwd: '/w', createdAt: 2, parentSession: 'root' },
  ]
  const model = buildTree({
    family: computeFamily(members, 'branch'),
    memberOf: id => members.find(m => m.id === id),
    eventsOf: id => (id === 'root' ? root.events : branch.events),
    cutOf: id => (id === 'root' ? 0 : branch.cut),
    currentId: 'branch',
  })
  assert.equal(model.display.filter(entry => entry.kind === 'c').length, 0)
  assert.deepEqual(model.rows.map(row => row.line), [0, 1]) // 只剩 root 的行
})

// ---------------------------------------------------------------- 窗口解析

// 参数语法（parseTreeWindowSpec）的用例在 tests/input-slash.test.mjs；这里只测行址 → 窗口。

test('resolveTreeWindow: intersecting ranges clamp inward; ranges without intersection are null; empty tree stays empty', () => {
  // 7 行（行号 0..6）、当前行 6
  const seven: TreeWindowSpec = { mode: 'abs', from: 0, to: Infinity }
  assert.deepEqual(resolveTreeWindow(seven, 6, 7), { start: 0, end: 6 })
  assert.deepEqual(resolveTreeWindow({ mode: 'abs', from: 3, to: 5 }, 6, 7), { start: 3, end: 5 })
  assert.deepEqual(resolveTreeWindow({ mode: 'abs', from: 5, to: Infinity }, 6, 7), { start: 5, end: 6 })
  assert.deepEqual(resolveTreeWindow({ mode: 'abs', from: 3, to: 100 }, 6, 7), { start: 3, end: 6 })
  // 没有交集：起点在末尾之后 → null（-1 一律按无穷大处理，-1 -1 同样没有交集）
  assert.equal(resolveTreeWindow({ mode: 'abs', from: 100, to: 200 }, 6, 7), null)
  assert.equal(resolveTreeWindow({ mode: 'abs', from: Infinity, to: Infinity }, 6, 7), null)
  // 当前行是末行：下方 3..5 行整体在末行之后
  assert.equal(resolveTreeWindow({ mode: 'rel', from: 3, to: 5 }, 5, 6), null)
  // 10 行（行号 0..9）、当前行 4：相对偏移先加当前行，再判断交集、收拢
  // 换算后是 -26 到 -16：终点在开头之前 → null
  assert.equal(resolveTreeWindow({ mode: 'rel', from: -30, to: -20 }, 4, 10), null)
  assert.equal(resolveTreeWindow({ mode: 'rel', from: -30, to: -26 }, 4, 10), null)
  // 当前行是首行：上方 5 到 3 行同样没有交集
  assert.equal(resolveTreeWindow({ mode: 'rel', from: -5, to: -3 }, 0, 10), null)
  // 换算后是 9 到 54：与末行有交集，只显示第 9 行
  assert.deepEqual(resolveTreeWindow({ mode: 'rel', from: 5, to: 50 }, 4, 10), { start: 9, end: 9 })
  // 无参 = 当前行上下各 10 行
  assert.deepEqual(resolveTreeWindow({ mode: 'none' }, 4, 10), { start: 0, end: 9 })
  assert.deepEqual(resolveTreeWindow({ mode: 'none' }, 2, 10), { start: 0, end: 9 })
  assert.deepEqual(resolveTreeWindow({ mode: 'rel', from: -10, to: 0 }, 2, 10), { start: 0, end: 2 })
  assert.deepEqual(resolveTreeWindow({ mode: 'rel', from: -1, to: 1 }, 2, 10), { start: 1, end: 3 })
  // 空树：空窗口（只输出首行与根会话行）
  assert.deepEqual(resolveTreeWindow({ mode: 'none' }, null, 0), { start: 0, end: -1 })
  assert.deepEqual(resolveTreeWindow({ mode: 'rel', from: -5, to: 5 }, null, 0), { start: 0, end: -1 })
  assert.deepEqual(resolveTreeWindow({ mode: 'abs', from: 0, to: Infinity }, null, 0), { start: 0, end: -1 })
  // 树没有任何行时不报参数错误：再越界的范围也是空窗口
  assert.deepEqual(resolveTreeWindow({ mode: 'abs', from: 100, to: 200 }, null, 0), { start: 0, end: -1 })
})

test('clampRange: intersecting ranges clamp inward; no intersection is null; empty ranges stay empty', () => {
  assert.deepEqual(clampRange(0, Infinity, 5), { start: 0, end: 4 })
  assert.deepEqual(clampRange(-5, 2, 5), { start: 0, end: 2 })
  assert.deepEqual(clampRange(4, 54, 10), { start: 4, end: 9 }) // 有交集：起点不变，终点收拢到末项
  assert.deepEqual(clampRange(0, 9, 0), { start: 0, end: -1 }) // 长度为 0
  assert.deepEqual(clampRange(0, -1, 12), { start: 0, end: -1 }) // 数量为 0 的空窗口保持为空
  assert.deepEqual(clampRange(100, 200, 0), { start: 0, end: -1 }) // 没有任何元素时不报参数错误
  // 没有交集：起点在末尾之后（-1 按无穷大算），或终点在开头之前
  assert.equal(clampRange(3, 3, 2), null)
  assert.equal(clampRange(12, 20, 12), null)
  assert.equal(clampRange(20, Infinity, 12), null)
  assert.equal(clampRange(Infinity, Infinity, 5), null)
  assert.equal(clampRange(-26, -16, 10), null)
  // [start, end] 是闭区间：slice(start, end + 1) 取到的元素个数
  const items = ['a', 'b', 'c', 'd', 'e']
  const clamped = clampRange(1, 3, items.length)
  assert.ok(clamped) // 有交集
  const { start, end } = clamped
  assert.deepEqual(items.slice(start, end + 1), ['b', 'c', 'd'])
})

// ---------------------------------------------------------------- 文本工具

test('textOfMessage joins text parts with newline; previewOf takes the first non-empty line', () => {
  assert.equal(textOfMessage([{ type: 'text', text: 'a' }, { type: 'tool', text: 'ignored' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(textOfMessage(undefined), '')
  assert.equal(previewOf('line one\nline two'), 'line one')
  assert.equal(previewOf('\n\n  \nfirst real\nsecond'), 'first real')
  const long = 'x'.repeat(PREVIEW_LIMIT + 5)
  assert.equal(previewOf(long), `${'x'.repeat(PREVIEW_LIMIT)}…`)
  assert.equal(previewOf('x'.repeat(PREVIEW_LIMIT)), 'x'.repeat(PREVIEW_LIMIT))
})

test('recordedPresetOf: last agent-preset/selected wins over the header', () => {
  const b = builder()
  b.turnStart(1)
  b.preset('standard')
  b.preset('minimal')
  assert.equal(recordedPresetOf({ agentPreset: 'ptc' }, b.events), 'minimal')
  assert.equal(recordedPresetOf({ agentPreset: 'ptc' }, []), 'ptc')
  assert.equal(recordedPresetOf(undefined, b.events), 'minimal')
  assert.equal(recordedPresetOf({}, b.events), 'minimal')
  assert.equal(recordedPresetOf({}, builder().events), undefined)
})
