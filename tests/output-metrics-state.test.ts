import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, settle } from './output-helpers.js'
import type { AssistantBlock, Block } from '../src/output/blocks.js'

test('message metrics use step ttft first-wins and update lastUsage', async () => {
  const h = createHarness({
    agentStatus: 'running',
    metrics: {
      // Number.isFinite 不是类型守卫：undefined 判断只为收窄（undefined 本就不 finite）。
      computeTtft: (start, first) => start !== undefined && first !== undefined && Number.isFinite(start) && Number.isFinite(first) ? first - start : undefined,
      computeTps: (records) => records.length,
      computeThinkingMs: () => undefined,
    },
    toolSettleDelayMs: 10_000,
  })
  h.stepStart(1, 1) // stepStartAt = clock.now() = 1000
  h.assistantMessage({
    text: 'a',
    stream: [{ time: 1010, chunk: { type: 'text-delta', index: 0, text: 'x' } }],
    usage: { inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4 },
  })
  const metrics = h.inspect().metrics
  assert.deepEqual(metrics.latest, { ttft: 10, tps: 1 })
  assert.deepEqual(metrics.lastUsage, { inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4 })
  await h.settle()
})

test('retry attempt contributes the earlier first stream record to ttft', async () => {
  const h = createHarness({
    agentStatus: 'running',
    metrics: {
      computeTtft: (start, first) => start !== undefined && first !== undefined && Number.isFinite(start) && Number.isFinite(first) ? first - start : undefined,
      computeTps: () => undefined,
      computeThinkingMs: () => undefined,
    },
  })
  h.stepStart(1, 1)
  h.assistantAttempt({ stream: [{ time: 1005, chunk: { type: 'text-delta', index: 0, text: 'r' } }] })
  h.assistantMessage({ text: 'a', stream: [{ time: 1010, chunk: { type: 'text-delta', index: 0, text: 'x' } }] })
  assert.equal(h.inspect().metrics.latest!.ttft, 5) // setup：assistantMessage 后 latest 非 null
  await h.settle()
})

test('interrupted A keeps previous latest/lastUsage and uses the snapshot', async () => {
  const blocks: Block[] = []
  const h = createHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 10_000,
    render: (block) => { blocks.push(block); return block.kind === 'assistant' ? (block.text || 'x') : 'x' },
    metrics: {
      computeTtft: () => 7,
      computeTps: () => 3,
      computeThinkingMs: () => undefined,
    },
  })
  h.stepStart(1, 1)
  h.assistantMessage({ text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } })
  const latestBefore = h.inspect().metrics.latest
  const usageBefore = h.inspect().metrics.lastUsage
  h.stepStart(1, 2)
  h.assistantMessage({ text: 'cut', interrupted: true, usage: { inputTokens: 99, outputTokens: 99 } })
  const state = h.inspect()
  assert.deepEqual(state.metrics.latest, latestBefore)
  assert.deepEqual(state.metrics.lastUsage, usageBefore)
  h.stepStart(1, 3) // 关闭 A，render 时能看到 A.metrics
  const interrupted = blocks.filter((block): block is AssistantBlock => block.kind === 'assistant' && block.text === 'cut').at(-1)
  assert.deepEqual(interrupted!.metrics, latestBefore) // setup：stepStart(1, 3) 已渲染被中断的 A
  await h.settle()
})

test('currentCtx prefers projection, then tokenMeter, then lastUsage, with safeRead', () => {
  const withProjection = createHarness({
    attach: false,
    ctx: {
      projection: () => ({ values: { contextPressure: { projectedTokens: 100, contextWindow: 1000 } } }),
      tokenMeter: () => ({ pressureTokens: 50, contextWindow: 2000 }),
    },
  })
  withProjection.machine.attachMainAgent(withProjection.agent)
  assert.deepEqual(withProjection.machine.currentCtx(), { used: 100, window: 1000 })

  // snapshot 分支已删除（deprecated）：只有 snapshot 的宿主不再被调用 → tokenMeter 回退。
  const snapshotOnly = createHarness({
    attach: false,
    ctx: {
      projection: () => ({ values: { contextPressure: { projectedTokens: 70, contextWindow: 700 } } }),
      tokenMeter: () => ({ pressureTokens: 50, contextWindow: 2000 }),
    },
  })
  const projections = snapshotOnly.ctx.sessionProjections as unknown as Record<string, unknown>
  delete projections.getProjections
  projections.snapshot = () => ({ values: { contextPressure: { projectedTokens: 999, contextWindow: 9 } } })
  snapshotOnly.machine.attachMainAgent(snapshotOnly.agent)
  assert.deepEqual(snapshotOnly.machine.currentCtx(), { used: 50, window: 2000 })

  const withMeter = createHarness({
    attach: false,
    ctx: {
      projection: () => ({ values: {} }),
      tokenMeter: () => ({ pressureTokens: 50, contextWindow: 2000 }),
    },
  })
  withMeter.machine.attachMainAgent(withMeter.agent)
  assert.deepEqual(withMeter.machine.currentCtx(), { used: 50, window: 2000 })

  const broken = createHarness({
    attach: false,
    ctx: {
      projection: () => { throw new Error('nope') },
      tokenMeter: () => { throw new Error('nope') },
    },
  })
  broken.machine.attachMainAgent(broken.agent)
  assert.deepEqual(broken.machine.currentCtx(), {})
})

test('currentCtx falls back to lastUsage and returns empty without main agent', () => {
  const h = createHarness({ attach: false })
  assert.deepEqual(h.machine.currentCtx(), {})
  h.machine.attachMainAgent(h.agent)
  h.requestContext(1000)
  h.assistantMessage({ text: 'a', usage: { inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 3 } })
  assert.deepEqual(h.machine.currentCtx(), { used: 15, window: 1000 })
})

test('reset clears MetricsState', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.requestContext(1000)
  h.assistantMessage({ text: 'a', usage: { inputTokens: 1 } })
  h.machine.resetOutputState()
  const metrics = h.inspect().metrics
  assert.equal(metrics.ctxWindow, undefined)
  assert.equal(metrics.lastUsage, undefined)
  assert.equal(metrics.latest, null)
  assert.equal(metrics.stepStartAt, undefined)
  assert.equal(metrics.firstStreamRecordAt, undefined)
  await settle()
})
