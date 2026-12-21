// family.ts 纯逻辑单测：切口算法、seed 构造、候选枚举、家族计算、树索引、
// 窗口解析、渲染（需求 §3 的树示例做 byte-exact 黄金断言）。
// 事件数组手造（seq 从 0 连续），不涉及 ctx/IO。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PREVIEW_LIMIT, buildSeed, buildTree, clampRange, computeFamily, fullCopyTarget,
  previewOf, recordedPresetOf, renderTreeText,
  resolveTreeWindow, rewindCandidates, rewindTarget, textOfMessage, turnBoundary,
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

// ---------------------------------------------------------------- turnBoundary

test('turnBoundary drops the enclosing turn (boundary = turn/start - 1)', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.stepStart(2, 1); b.user('two')
  const events = b.events
  const user2 = events.find(event => event.type === 'user/message' && firstText(event) === 'two')
  assert.ok(user2) // 上一行 b.user('two') 已追加
  assert.equal(turnBoundary(events, user2.seq), 5) // seq 6 的 turn/start − 1
})

test('turnBoundary of the log-first turn is -1 (root first turn not rewindable)', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one')
  const user = b.events.find(event => event.type === 'user/message')
  assert.ok(user) // 上一行 b.user('one') 已追加
  assert.equal(turnBoundary(b.events, user.seq), -1)
})

test('turnBoundary of a between-turns row falls back to the row seq itself', () => {
  const b = builder()
  b.turnStart(1); b.user('one'); b.turnEnd(1)
  b.user('between', { turn: 0, step: 0 }) // 轮间异步消息
  b.turnStart(2); b.user('two'); b.turnEnd(2)
  const between = b.events.find(event => event.type === 'user/message' && firstText(event) === 'between')
  assert.ok(between) // 上一行 b.user('between', …) 已追加
  assert.equal(turnBoundary(b.events, between.seq), between.seq)
})

// ---------------------------------------------------------------- rewindTarget

test('rewindTarget: user row drops the whole turn', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.stepStart(2, 1); b.user('two'); b.assistant('a2'); b.stepEnd(2, 1); b.turnEnd(2)
  const user2 = b.events.filter(event => event.type === 'user/message')[1]
  assert.deepEqual(rewindTarget(b.events, user2.seq), { boundary: 5 })
})

test('rewindTarget: assistant row keeps its enclosing step and closes the turn', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1)
  b.stepStart(1, 2); b.assistant('a2'); b.toolCall('read'); b.toolResult('read'); b.stepEnd(1, 2)
  b.stepStart(1, 3); b.assistant('a3'); b.stepEnd(1, 3); b.turnEnd(1)
  const events = b.events
  const a2 = events.filter(event => event.type === 'assistant/message')[1]
  const stepEnd2 = events.filter(event => event.type === 'step/end')[1]
  assert.deepEqual(rewindTarget(events, a2.seq), { boundary: stepEnd2.seq, closeTurn: 1 })
})

test('rewindTarget: assistant row followed directly by turn/end keeps through the turn end (no closer)', () => {
  // 合成形状：该 step 未写 step/end、turn 直接闭合（算法的「先遇 turn/end」分支）。
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one')
  b.assistant('a2')
  b.turnEnd(1)
  const events = b.events
  const a2 = events.filter(event => event.type === 'assistant/message')[0]
  const turnEnd = events.find(event => event.type === 'turn/end')
  assert.ok(turnEnd) // 上一行 b.turnEnd(1) 已追加
  assert.deepEqual(rewindTarget(events, a2.seq), { boundary: turnEnd.seq })
})

test('rewindTarget: turn/end row keeps through itself', () => {
  const b = builder()
  b.turnStart(1); b.user('one'); b.turnEnd(1, { kind: 'aborted', reason: { kind: 'user' } })
  const turnEnd = b.events.find(event => event.type === 'turn/end')
  assert.ok(turnEnd) // 上一行 b.turnEnd(1, …) 已追加
  assert.deepEqual(rewindTarget(b.events, turnEnd.seq), { boundary: turnEnd.seq })
})

test('rewindTarget: open-turn tail with no step/end ahead falls back to dropping the turn', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.stepStart(2, 1); b.user('two'); b.assistant('running')
  const events = b.events
  const aRunning = events.filter(event => event.type === 'assistant/message').at(-1)
  assert.ok(aRunning) // 上一行 b.assistant('running') 已追加
  assert.deepEqual(rewindTarget(events, aRunning.seq), { boundary: 5 })
})

test('rewindTarget: between-turns guard — a step/end of a later turn is not the cut', () => {
  // 腐坏形状：assistant 行出现在轮间（真实日志不可达，防御分支）。
  const b = builder()
  b.turnStart(1); b.user('one'); b.turnEnd(1)
  b.assistant('between')
  b.turnStart(2); b.stepStart(2, 1); b.stepEnd(2, 1); b.turnEnd(2)
  const events = b.events
  const between = events.find(event => event.type === 'assistant/message')
  assert.ok(between) // 上一行 b.assistant('between') 已追加
  // 轮间行：turn 未定义 → 越过 step/end，先遇 turn/start → 回退 turnBoundary（= 自身 seq）
  assert.deepEqual(rewindTarget(events, between.seq), { boundary: between.seq })
})

// ---------------------------------------------------------------- rewindCandidates

test('rewindCandidates lists newest first and pre-filters the root first turn', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('first'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.stepStart(2, 1); b.user('second'); b.turnEnd(2)
  b.turnStart(3); b.stepStart(3, 1); b.user('third'); b.turnEnd(3)
  const { items, more } = rewindCandidates(b.events)
  assert.deepEqual(items.map(item => item.preview), ['third', 'second'])
  assert.equal(more, false)
  assert.equal(items[0].fullText, 'third')
})

test('rewindCandidates caps at 10 and reports more', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('first'); b.assistant('a'); b.stepEnd(1, 1); b.turnEnd(1)
  for (let i = 2; i <= 12; i++) {
    b.turnStart(i); b.stepStart(i, 1); b.user(`msg ${i}`); b.stepEnd(i, 1); b.turnEnd(i)
  }
  const { items, more } = rewindCandidates(b.events)
  assert.equal(items.length, 10)
  assert.equal(more, true)
  assert.equal(items[0].preview, 'msg 12')
  assert.equal(items[9].preview, 'msg 3')
})

test('rewindCandidates excludes async sources and joins multi-part text', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('first'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.stepStart(2, 1)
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
  root.turnStart(1); root.stepStart(1, 1); root.user('first'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  const own = builder()
  own.turnStart(1); own.stepStart(1, 1); own.user('branch first')
  const { events } = seedChild(root.events, own.events)
  const { items } = rewindCandidates(events)
  assert.deepEqual(items.map(item => item.preview), ['branch first'])
})

// ---------------------------------------------------------------- buildSeed

test('buildSeed: u-row cut is the bare prefix plus marker (no closer)', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1); b.turnEnd(1)
  b.turnStart(2); b.stepStart(2, 1); b.user('two')
  const events = b.events
  const target = { boundary: 5 }
  const { seed, inheritedEventCount } = buildSeed(events, target)
  assert.equal(inheritedEventCount, 6)
  assert.equal(seed.length, 7)
  assert.deepEqual(seed.slice(0, 6).map(event => event.seq), [0, 1, 2, 3, 4, 5])
  const marker = seed[6]
  assert.equal(marker.type, 'session/end-seed')
  assert.equal(marker.seq, 6)
  assert.deepEqual(marker.data, { inherited: true })
  assert.equal(marker.time, events[5].time)
})

test('buildSeed: mid-turn cut appends a forked turn/end closer', () => {
  const b = builder()
  b.turnStart(1); b.stepStart(1, 1); b.user('one'); b.assistant('a1'); b.stepEnd(1, 1)
  b.stepStart(1, 2); b.assistant('a2'); b.stepEnd(1, 2)
  b.stepStart(1, 3); b.assistant('a3'); b.stepEnd(1, 3); b.turnEnd(1)
  const events = b.events
  const stepEnd2 = events.filter(event => event.type === 'step/end')[1]
  const { seed, inheritedEventCount } = buildSeed(events, { boundary: stepEnd2.seq, closeTurn: 1 })
  assert.equal(inheritedEventCount, stepEnd2.seq + 1)
  assert.equal(seed.length, stepEnd2.seq + 3)
  assert.equal(seed[stepEnd2.seq + 1].type, 'session/end-seed')
  const closer = seed[stepEnd2.seq + 2]
  assert.equal(closer.type, 'turn/end')
  assert.equal(closer.seq, stepEnd2.seq + 2)
  assert.deepEqual(closer.data, { turn: 1, reason: { kind: 'forked' } })
  assert.equal(closer.time, events[stepEnd2.seq].time)
})

test('buildSeed keeps an ancestor marker inside the prefix (re-fork of a branch)', () => {
  const root = builder()
  root.turnStart(1); root.stepStart(1, 1); root.user('first'); root.assistant('a1'); root.stepEnd(1, 1); root.turnEnd(1)
  const own = builder()
  own.turnStart(1); own.stepStart(1, 1); own.user('branch'); own.assistant('b1'); own.stepEnd(1, 1); own.turnEnd(1)
  const branch = seedChild(root.events, own.events)
  const { seed, inheritedEventCount } = buildSeed(branch.events, { boundary: branch.events.length - 1 })
  // 前缀里含有上一代 marker（seq = root 长度），保留；cut 处再补一个新 marker。
  assert.equal(seed.filter(event => event.type === 'session/end-seed').length, 2)
  assert.equal(inheritedEventCount, branch.events.length)
  assert.equal(seed.at(-1)!.type, 'session/end-seed') // 上方已断言 seed 非空
})

test('fullCopyTarget closes an open tail turn; closed log has no closer', () => {
  const open = builder()
  open.turnStart(1); open.stepStart(1, 1); open.user('one'); open.assistant('running')
  assert.deepEqual(fullCopyTarget(open.events), { boundary: 3, closeTurn: 1 })
  const closed = builder()
  closed.turnStart(1); closed.stepStart(1, 1); closed.user('one'); closed.stepEnd(1, 1); closed.turnEnd(1)
  assert.deepEqual(fullCopyTarget(closed.events), { boundary: 4 })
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

test('renderTreeText reproduces the requirement §3 example byte-exact (abs 0 -1; line numbers start at 0)', () => {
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
