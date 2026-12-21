// flush 的部件拼接（media.md §5.3）：各块 parts 按序拼接、块间 separator、footer 追加后与相邻 text 合并。
// 直接构造 FlushView（与 output-flush.test.ts 同款假视图），render 返回部件，enqueue 记录原样气泡。

import test from 'node:test'
import assert from 'node:assert/strict'

import { flushFifo } from '../dist/src/output/flush.js'
import { footerSeparator, sectionSeparator, textPart } from '../dist/src/output/format.js'
import type { Bubble, BubblePart } from '../src/backends.js'
import type { LiveBlock } from '../src/output/blocks.js'
import type { FlushState, FlushView } from '../src/output/flush.js'
import { createClock, type FakeClock } from './output-helpers.js'

const SEP = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
const image = { type: 'image' as const, path: '/tmp/a.png' }
const file = { type: 'file' as const, path: '/tmp/x.pdf', name: 'x.pdf' }
const text = (value: string) => ({ type: 'text' as const, text: value })

function block(id: number, kind: LiveBlock['kind']): LiveBlock {
  return { id, kind, metrics: {}, timer: null, done: false, segments: [] } as unknown as LiveBlock
}

function makeView(render: (id: number) => BubblePart[], prefs: Record<string, unknown> = { separator: SEP }) {
  const clock: FakeClock = createClock()
  const bubbles: Bubble[] = []
  const view: FlushView = {
    state: { window: [], fifo: { items: [], timer: null }, zero: { compaction: false }, status: 'running', configuredSec: 0 },
    deps: {
      clock,
      pushEvent: () => {},
      render: (item) => render('id' in item ? item.id : 0),
      prefsSnapshot: () => prefs,
      footer: () => 'footer',
    },
    deliveryEmpty: () => true,
    currentCtx: () => ({}),
    enqueue: (bubble) => { bubbles.push(bubble) },
  }
  return { view, bubbles }
}

test('flush parts: blocks join with the separator; text around a media part merges with its neighbours', () => {
  const { view, bubbles } = makeView(id => (id === 1 ? [text('a'), image] : [text('b')]))
  view.state.fifo.items.push({ block: block(1, 'assistant') }, { block: block(2, 'tool') })
  assert.equal(flushFifo(view), true)
  assert.deepEqual(bubbles, [[text('a'), image, text(`\n${SEP}\nb\nfooter`)]])
})

test('flush parts: a bubble ending in media gets the footer as its own text part', () => {
  const { view, bubbles } = makeView(() => [text('a'), file])
  view.state.fifo.items.push({ block: block(1, 'assistant') })
  flushFifo(view)
  assert.deepEqual(bubbles, [[text('a'), file, text('\nfooter')]])
  // markdown：footer 分隔是空行，同样只与相邻 text 合并。
  const md = makeView(() => [text('a'), file], { markdown: true, separator: SEP })
  md.view.state.fifo.items.push({ block: block(1, 'assistant') })
  flushFifo(md.view)
  assert.deepEqual(md.bubbles, [[text('a'), file, text('\n\nfooter')]])
})

test('flush parts: without media the result is exactly one text part equal to the old string join', () => {
  const { view, bubbles } = makeView(id => [text(id === 1 ? 'a' : 'b')])
  view.state.fifo.items.push(
    { block: block(1, 'assistant') },
    { id: 9, parts: [text('sealed')], metrics: {} },
    { block: block(2, 'tool') },
  )
  flushFifo(view)
  assert.deepEqual(bubbles, [[text(`a${sectionSeparator({ separator: SEP })}sealed${sectionSeparator({ separator: SEP })}b${footerSeparator({ separator: SEP })}footer`)]])
})

test('flush parts: a media-only block is visible; whitespace-only text is not; all-empty flush sends nothing', () => {
  const { view, bubbles } = makeView(id => (id === 1 ? [image] : [text('  ')]))
  view.state.fifo.items.push({ block: block(1, 'tool') }, { block: block(2, 'assistant') })
  assert.equal(flushFifo(view), true)
  assert.deepEqual(bubbles, [[image, text('\nfooter')]])
  const empty = makeView(() => [text('  ')])
  empty.view.state.fifo.items.push({ block: block(1, 'tool') })
  assert.equal(flushFifo(empty.view), false)
  assert.deepEqual(empty.bubbles, [])
})

test('flush parts: sealed items pass their media parts through without re-rendering', () => {
  const { view, bubbles } = makeView(() => [text('rendered')])
  view.state.fifo.items.push({ id: 7, parts: [text('sealed'), file], metrics: {} })
  flushFifo(view)
  assert.deepEqual(bubbles, [[text('sealed'), file, text('\nfooter')]])
})
