import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, settle, type BlockView } from './output-helpers.js'
import { IDLE_TEXT } from '../dist/src/output/texts.js'
import type { FooterCtx, FooterMetrics } from '../src/output/footer.js'

test('effective 0 flushes each closed block immediately', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.assistantMessage({ text: 'a' })
  h.assistantMessage({ text: 'b' })
  await h.settle()
  assert.deepEqual(h.sent.map(text => text.split('\n')[0]), ['a', 'b'])
})

test('effective >0 aggregates FIFO into one bubble at the timer', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.assistantMessage({ text: 'a' })
  h.assistantMessage({ text: 'b' })
  assert.equal(h.clock.pending(), 1)
  await h.settle()
  assert.equal(h.sent.length, 0)
  h.clock.advance(5000)
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^a\n\nb\nfooter:/)
})

test('new blocks do not reset an existing timer', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.assistantMessage({ text: 'a' })
  h.clock.advance(3000)
  h.assistantMessage({ text: 'b' })
  assert.equal(h.clock.pending(), 1)
  h.clock.advance(2000)
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^a\n\nb\n/)
})

test('flush uses the last batch item metrics and footerStatus', async () => {
  const seen: Array<{ status: 'running' | 'idle'; ctx: FooterCtx | undefined; metrics: FooterMetrics }> = []
  const h = createHarness({
    agentStatus: 'running',
    outputIntervalSec: 5,
    toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind),
    metrics: {
      computeTtft: () => 10,
      computeTps: (records) => records.length,
      computeThinkingMs: () => undefined,
    },
    footer: (status, ctx, metrics) => {
      assert.ok(metrics) // flush 总是传入块级指标快照
      seen.push({ status, ctx, metrics })
      return `footer:${status}:${metrics.tps ?? '--'}`
    },
  })
  h.stepStart(1, 1)
  h.assistantMessage({ text: 'a', stream: [] })
  h.assistantMessage({ text: 'b', stream: [{ time: 1, chunk: {} }, { time: 2, chunk: {} }] })
  h.clock.advance(5000)
  await h.settle()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].metrics.tps, 2)
  assert.equal(seen[0].status, 'running')
})

test('empty flush is a no-op and cancels a stale timer', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5 })
  h.machine.setOutputInterval(5)
  assert.equal(h.clock.pending(), 0)
  const before = h.sent.length
  h.machine.setOutputInterval(0)
  await h.settle()
  assert.equal(h.sent.length, before)
  assert.equal(h.clock.pending(), 0)
})

test('timer callback after cancel/reset fires nothing', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.assistantMessage({ text: 'a' })
  const timer = h.inspect().timer
  assert.ok(timer !== null)
  h.machine.resetOutputState()
  assert.equal(h.clock.pending(), 0)
  h.clock.advance(5000)
  await h.settle()
  assert.ok(!h.sent.some(text => text.startsWith('a\n')))
})

test('idle marker is sent when FIFO was empty; D is exactly one per run', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.status('idle')
  h.status('idle') // 重复 idle：no-op
  await h.settle()
  assert.equal(h.sent.filter(text => text === IDLE_TEXT).length, 1)
})
