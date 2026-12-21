import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, settle, type BlockView } from './output-helpers.js'

test('user input target A keeps effective interval 0 and clears the reason when flushed', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 10, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.machine.inputBegin('m1', {})
  h.userMessage({ id: 'm1', text: 'u' })
  h.assistantMessage({ text: 'a' })
  await h.settle()
  assert.equal(h.sent.length, 1) // 生效 0 立即 flush
  assert.equal(h.inspect().zero.user, undefined)
})

test('target A waits until every input is visible or removed', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 10, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  h.userMessage({ id: 'm1' })
  h.assistantMessage({ text: 'a' })
  await h.settle()
  assert.equal(h.inspect().zero.user?.targetAId ?? null, null) // m2 仍未可见，不能选目标
  h.userMessage({ id: 'm2' })
  h.assistantMessage({ text: 'b' })
  await h.settle()
  assert.equal(h.inspect().zero.user, undefined)
})

test('an A created while an input is still waiting stays non-target even if that input is removed before the A is sent', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 10, toolSettleDelayMs: 500,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  h.userMessage({ id: 'm1' })
  h.assistantMessage({ text: 'a' }) // 创建时 m2 仍在等待：不是用户目标
  h.discarded('m2') // A 还在工具窗口里，m2 被移除：不改变 A 是否为目标
  assert.equal(h.inspect().zero.user?.targetAId ?? null, null)
  h.clock.advance(500) // A 进入发送链，仍不结束用户原因
  await h.settle()
  assert.ok(h.sent.includes('a\nfooter:running'))
  assert.notEqual(h.inspect().zero.user, undefined)
  h.assistantMessage({ text: 'b' }) // 创建时已无等待输入：下一条 A 才是目标
  h.clock.advance(500)
  await h.settle()
  assert.equal(h.inspect().zero.user, undefined)
})

test('new input invalidates an unsent target A without clearing the reason', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 10_000 })
  h.machine.inputBegin('m1', {})
  h.userMessage({ id: 'm1' })
  h.assistantMessage({ text: 'a' })
  const target = h.inspect().zero.user!.targetAId // setup：m1 可见后创建的 A 就是用户目标，原因存在
  assert.ok(target !== null && target !== undefined)
  h.machine.inputBegin('m2', {})
  assert.equal(h.inspect().zero.user!.targetAId, null) // 新输入只作废目标，不清原因
  h.stepStart(1, 1) // 旧 A 关闭并 flush，不匹配新输入，不清用户原因
  await h.settle()
  assert.notEqual(h.inspect().zero.user, undefined)
})

test('empty A clears the turn target but keeps waiting inside an open turn', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 10, toolSettleDelayMs: 0,
    render: block => block.kind === 'assistant' ? '   ' : String(block.kind) })
  h.turnStart(1)
  h.assistantMessage({ text: 'invisible' })
  await h.settle()
  assert.equal(h.inspect().zero.turn?.targetAId ?? null, null)
  assert.equal(h.inspect().zero.turn?.open, true)
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(h.inspect().zero.turn, undefined)
})

test('interaction reason flushes FIFO on start and restores configured interval on end', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 10, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.assistantMessage({ text: 'pending' })
  await h.settle()
  assert.equal(h.sent.length, 0)
  const token = h.machine.onInteractionStart()
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.equal(h.machine.isInteractionActive(token), true)
  h.machine.onInteractionEnd(token)
  assert.equal(h.machine.isInteractionActive(token), false)
  assert.equal(h.machine.onInteractionEnd(token), false) // 幂等
})

test('compaction start enters 0; the first of summary/end clears it and K_end waits for compaction/end', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 10 })
  h.compactionStart()
  await h.settle()
  assert.equal(h.inspect().zero.compaction, true)
  assert.equal(h.sent[0], '[压缩] 已开始压缩。') // realtime, no footer
  h.compactionSummary([{ type: 'text', text: 'S' }])
  await h.settle()
  assert.equal(h.inspect().zero.compaction, false) // the summary ends the compaction period
  assert.deepEqual(h.sent.slice(1), []) // K_end is not sent yet: ctx only reflects the compaction after end
  assert.equal(h.inspect().compactSummary, true)
  h.compactionEnd()
  await h.settle()
  assert.deepEqual(h.sent.slice(1), ['S']) // K_end, realtime, no footer
  assert.equal(h.inspect().compactSummary, false)

  // end without a summary (failure/cancel) -> abort bubble
  h.compactionStart()
  h.compactionEnd()
  await h.settle()
  assert.equal(h.inspect().zero.compaction, false)
  assert.deepEqual(h.sent.slice(2), ['[压缩] 已开始压缩。', '[压缩] 压缩已中止。'])

  // summary without end (abnormal): the pending K_end is dropped at the next boundary
  h.compactionStart()
  h.compactionSummary([{ type: 'text', text: 'T' }])
  h.turnStart(2)
  h.compactionEnd()
  await h.settle()
  assert.equal(h.inspect().compactSummary, false)
  assert.equal(h.sent.includes('T'), false)
})

test('/output-interval same value reprocesses FIFO and cancels timer', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.assistantMessage({ text: 'queued' })
  await h.settle()
  assert.equal(h.clock.pending(), 1)
  h.machine.setOutputInterval(5) // 同值：取消旧 timer 并按新值重新计时
  assert.equal(h.clock.pending(), 1)
  h.machine.setOutputInterval(0)
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.equal(h.clock.pending(), 0)
})

test('turn/start target A is the first flushed A of the turn', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 10, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.turnStart(1)
  h.assistantMessage({ text: 'first' })
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.equal(h.inspect().zero.turn, undefined)
})

test('/pending queued inputBegin opens no user reason and neither flushes nor re-arms the interval timer', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 2, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.turnStart(1)
  h.assistantMessage({ text: 'first' }) // turn 目标 A：立即发送
  await h.settle()
  assert.equal(h.sent.length, 1)
  h.assistantMessage({ text: 'queued' }) // 第二条 A 进 FIFO，interval timer 到 t+2s
  await h.settle()
  assert.equal(h.inspect().fifo.length, 1)
  assert.equal(h.clock.pending(), 1)
  h.clock.advance(1000) // t+1s
  await h.settle()
  assert.equal(h.sent.length, 1)

  h.machine.inputBegin('q0', { steer: false, queued: { text: 'A', images: [], files: [] } })
  await h.settle()
  // 不开用户输入原因（noteUser）、不 flush FIFO、不 restart（restart 会把 deadline 重置到 t+3s）
  assert.equal(h.inspect().zero.user, undefined)
  assert.equal(h.inspect().fifo.length, 1)
  assert.equal(h.sent.length, 1)

  h.clock.advance(1000) // 原 deadline t+2s 到点：定时器未被重置则此时 flush
  await h.settle()
  assert.equal(h.sent.length, 2)
  assert.ok(h.sent[1].includes('queued'))
  assert.equal(h.clock.pending(), 0)
})
