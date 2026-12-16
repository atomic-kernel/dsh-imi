// flush.ts 定稿管道单测（fifo-restructure §7.4：13 条不变量的直接锚点）。
// 用最小假视图直测 drainWindow/enterFifo/pump/restart/flush/flushFifo——
// 不经 machine，单独验证 §3.2–§3.4 的迁移纪律与 §3.3 的定稿语义。

import test from 'node:test'
import assert from 'node:assert/strict'
import { drainWindow, enterFifo, flush, flushFifo, pump, restart } from '../dist/output/flush.js'
import { createClock } from './output-helpers.mjs'

/** 最小 live 块（形状满足 flush.ts 消费的 LiveBlock 子集）。 */
function fakeBlock(id, kind, fields = {}) {
  return { id, kind, metrics: fields.metrics ?? {}, timer: null, done: false, segments: [], ...fields }
}

/**
 * 假视图：state.window/fifo/zero/status/configuredSec 可变（活读），
 * sent 收集 enqueue 文本，events 收集 pushEvent（flush tick）。
 */
function makeView(options = {}) {
  const clock = options.clock ?? createClock()
  const events = []
  const sent = []
  const view = {
    state: {
      window: options.window ?? [],
      fifo: options.fifo ?? { items: [], timer: null },
      zero: options.zero ?? { compaction: false },
      status: options.status ?? 'running',
      configuredSec: options.configuredSec ?? 0,
    },
    deps: {
      clock,
      pushEvent: (event) => events.push(event),
      render: options.render ?? (block => `[${block.kind}:${block.id}]`),
      prefsSnapshot: options.prefsSnapshot ?? (() => ({})),
      footer: options.footer ?? ((status, ctx, metrics) => `footer:${status}`),
    },
    deliveryEmpty: () => options.deliveryEmpty ?? true,
    currentCtx: () => ({}),
    enqueue: (text) => { sent.push(text) },
  }
  return { view, clock, events, sent }
}

/** 窗口块带一个真实 clock timer（验证迁移时取消）。 */
function arm(view, clock, block, ms = 100) {
  block.timer = clock.setTimeout(() => {}, ms)
  return block
}

// ---------------------------------------------------------------- drainWindow（§3.2 规则 2/3）

test('drainWindow migrates all window blocks silently: no pump, timers cancelled, order kept', () => {
  const { view, clock, sent, events } = makeView()
  const b1 = arm(view, clock, fakeBlock(1, 'assistant'))
  const b2 = arm(view, clock, fakeBlock(2, 'tool'))
  view.state.window.push(b1, b2)
  drainWindow(view)
  assert.deepEqual(view.state.window, [])
  assert.equal(view.state.fifo.items.length, 2)
  assert.equal(view.state.fifo.items[0].block, b1)
  assert.equal(view.state.fifo.items[1].block, b2)
  assert.equal(clock.pending(), 0) // timer 已取消
  assert.deepEqual(sent, []) // 静默：不逐块 pump
  assert.deepEqual(events, []) // 不触发 flush tick
})

test('drainWindow(upto) migrates only the creation-order prefix before upto (乱序兜底)', () => {
  const { view, clock } = makeView()
  const b1 = arm(view, clock, fakeBlock(1, 'tool'))
  const b2 = arm(view, clock, fakeBlock(2, 'tool'))
  const b3 = arm(view, clock, fakeBlock(3, 'tool'))
  view.state.window.push(b1, b2, b3)
  drainWindow(view, b3)
  assert.deepEqual(view.state.window.map(block => block.id), [3])
  assert.deepEqual(view.state.fifo.items.map(item => item.block.id), [1, 2])
  assert.equal(clock.pending(), 1) // b3 的 timer 仍在
})

test('drainWindow with an absent upto is a no-op', () => {
  const { view } = makeView()
  view.state.window.push(fakeBlock(1, 'tool'))
  drainWindow(view, fakeBlock(99, 'tool'))
  assert.equal(view.state.window.length, 1)
  assert.equal(view.state.fifo.items.length, 0)
})

// ---------------------------------------------------------------- enterFifo / pump（§3.2 / §3.4）

test('enterFifo removes the block from window, cancels its timer, and pumps (effective 0 = instant flush)', () => {
  const { view, clock, sent } = makeView()
  const b = arm(view, clock, fakeBlock(1, 'tool'))
  view.state.window.push(b)
  enterFifo(view, b)
  assert.deepEqual(view.state.window, [])
  assert.equal(view.state.fifo.items.length, 0) // 生效 0：入队即定稿（不变量 13）
  assert.deepEqual(sent, ['[tool:1]\nfooter:running']) // pump：生效 0 立即定稿
  assert.equal(b.done, true)
})

test('pump only flushes the FIFO and never touches window blocks (不变量 9)', () => {
  const { view, sent } = makeView()
  const a = fakeBlock(1, 'assistant')
  const b = fakeBlock(2, 'tool')
  view.state.window.push(a)
  view.state.fifo.items.push({ block: b })
  pump(view)
  assert.deepEqual(sent, ['[tool:2]\nfooter:running']) // 只有 FIFO 里的 B 被定稿
  assert.equal(b.done, true)
  assert.equal(a.done, false) // 窗口块不动
  assert.equal(view.state.window.length, 1)
})

test('pump at effective >0 arms a one-shot flush timer that enqueues a flush tick', () => {
  const { view, clock, events, sent } = makeView({ configuredSec: 5 })
  view.state.fifo.items.push({ block: fakeBlock(1, 'tool') })
  pump(view)
  assert.equal(clock.pending(), 1)
  assert.deepEqual(sent, [])
  clock.advance(5000)
  assert.deepEqual(events, [{ type: 'tick', kind: 'flush' }])
})

// ---------------------------------------------------------------- restart / flush

test('restart at effective 0 does the full flush: window blocks migrate and seal', () => {
  const { view, sent } = makeView()
  const a = fakeBlock(1, 'assistant')
  view.state.fifo.items.push({ id: 2, text: 'sealed', metrics: {} })
  view.state.window.push(a) // 迁移追加在既有 FIFO 项之后
  restart(view)
  assert.deepEqual(sent, ['sealed\n\n[assistant:1]\nfooter:running'])
  assert.equal(a.done, true)
  assert.equal(view.state.fifo.items.length, 0)
})

test('restart at effective >0 neither flushes nor drains; FIFO live blocks keep taking results', () => {
  const { view, clock, sent } = makeView({ configuredSec: 5 })
  const a = fakeBlock(1, 'assistant')
  view.state.window.push(a)
  view.state.fifo.items.push({ block: fakeBlock(2, 'tool') })
  restart(view)
  assert.deepEqual(sent, [])
  assert.equal(view.state.window.length, 1)
  assert.equal(clock.pending(), 1)
})

// ---------------------------------------------------------------- flushFifo（§3.3 定稿语义）

test('flushFifo renders live items at flush with one prefs snapshot and marks them done (不变量 1)', () => {
  let snapshots = 0
  const { view, sent } = makeView({
    prefsSnapshot: () => { snapshots += 1; return {} },
    render: (block, prefs) => `render:${block.id}:${JSON.stringify(prefs)}`,
  })
  const b = fakeBlock(1, 'tool')
  view.state.fifo.items.push({ block: b })
  assert.equal(flushFifo(view), true)
  assert.equal(snapshots, 1) // 整批一次快照（/show-* 生效时机拍板）
  assert.deepEqual(sent, ['render:1:{}\nfooter:running'])
  assert.equal(b.done, true)
  assert.equal(view.state.fifo.items.length, 0)
})

test('flushFifo passes sealed items through their cached text without re-rendering', () => {
  let renders = 0
  const { view, sent } = makeView({
    render: (block) => { renders += 1; return `render:${block.id}` },
  })
  view.state.fifo.items.push({ id: 7, text: 'sealed-text', metrics: { ttft: 3 } })
  assert.equal(flushFifo(view), true)
  assert.equal(renders, 0)
  assert.deepEqual(sent, ['sealed-text\nfooter:running'])
})

test('flushFifo drops empty-rendered live blocks; empty A routes to clearEmptyTarget (不变量 7/11)', () => {
  const { view, sent } = makeView({
    render: (block) => (block.id === 1 ? '   ' : 'body'),
  })
  const a = fakeBlock(1, 'assistant')
  const b = fakeBlock(2, 'tool')
  view.state.fifo.items.push({ block: a }, { block: b })
  view.state.zero = { compaction: false, user: { targetAId: 1, hasVisible: true } }
  assert.equal(flushFifo(view), true)
  assert.deepEqual(sent, ['body\nfooter:running'])
  assert.equal(a.done, true)
  // 空 A：清掉本次目标（targetAId 置空），用户原因保留（同 turn 内继续等下一 A）。
  assert.equal(view.state.zero.user.targetAId, null)
  assert.notEqual(view.state.zero.user, undefined)
})

test('an all-empty flush enqueues nothing, generates no footer, clears no targets, and returns false (不变量 7/10)', () => {
  const { view, sent } = makeView({ render: () => '' })
  const a = fakeBlock(1, 'assistant')
  view.state.fifo.items.push({ block: a })
  view.state.zero = { compaction: false, user: { targetAId: 1, hasVisible: true } }
  assert.equal(flushFifo(view), false)
  assert.deepEqual(sent, [])
  // 全空：零清因（clearSentTargets 不收任何 id；空 A 仍走 clearEmptyTarget）。
  assert.equal(view.state.zero.user.targetAId, null)
})

test('clearSentTargets only receives the ids of blocks that actually entered the send chain (不变量 11)', () => {
  const { view, sent } = makeView({
    render: (block) => (block.id === 1 ? '' : 'body'),
  })
  view.state.fifo.items.push({ block: fakeBlock(1, 'assistant') }, { block: fakeBlock(2, 'tool') })
  view.state.zero = {
    compaction: false,
    user: { targetAId: 1, hasVisible: true },
    turn: { targetAId: 2, open: true },
  }
  flushFifo(view)
  // id 1（空块）不入发送链：用户目标被 clearEmptyTarget 置空而非整因清除；
  // id 2 入发送链：turn 原因整因清除。
  assert.equal(view.state.zero.user.targetAId, null)
  assert.notEqual(view.state.zero.user, undefined)
  assert.equal(view.state.zero.turn, undefined)
  assert.equal(sent.length, 1)
})

test('footer metrics come from the last non-empty block; trailing empty blocks do not decide them (§7.5)', () => {
  const seen = []
  const { view } = makeView({
    render: (block) => (block.id === 3 ? '' : 'x'),
    footer: (status, ctx, metrics) => { seen.push(metrics); return `footer:${status}` },
  })
  view.state.fifo.items.push(
    { block: fakeBlock(1, 'tool', { metrics: { tps: 1 } }) },
    { id: 2, text: 'sealed', metrics: { tps: 2 } },
    { block: fakeBlock(3, 'tool', { metrics: { tps: 99 } }) }, // 渲染为空：不决定指标
  )
  flushFifo(view)
  assert.deepEqual(seen, [{ tps: 2 }])
})

test('flush = drainWindow + flushFifo: window blocks join the same bubble after existing FIFO items', () => {
  const { view, sent } = makeView()
  const a = fakeBlock(1, 'assistant')
  view.state.fifo.items.push({ block: fakeBlock(2, 'tool') })
  view.state.window.push(a)
  assert.equal(flush(view, 'idle'), true)
  assert.deepEqual(sent, ['[tool:2]\n\n[assistant:1]\nfooter:idle'])
  assert.equal(a.done, true)
})

test('flushFifo returns false on an empty FIFO and cancels a stale timer', () => {
  const { view, clock } = makeView({ configuredSec: 5 })
  view.state.fifo.timer = clock.setTimeout(() => {}, 100)
  assert.equal(flushFifo(view), false)
  assert.equal(clock.pending(), 0)
})
