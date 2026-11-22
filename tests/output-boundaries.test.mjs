import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, settle } from './output-helpers.mjs'
import { BLOCKED_TEXT, ERROR_TEXT, IDLE_TEXT } from '../src/output/texts.mjs'

test('step/start drains open A and flushes with running footer after boundary', async () => {
  const h = createHarness({ toolSettleDelayMs: 10_000, render: block => block.text ?? String(block.kind) })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.stepStart(1, 2)
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^hello\nfooter:running$/)
  assert.equal(h.inspect().openBlocks.length, 0)
})

test('turn/end does not flush or close A; next turn/start does', async () => {
  const h = createHarness({ toolSettleDelayMs: 10_000, render: block => block.text ?? String(block.kind) })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ text: 'hello' })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  await h.settle()
  assert.equal(h.sent.length, 0)
  assert.equal(h.inspect().openBlocks.length, 1)
  const open = h.inspect().openBlocks[0]
  assert.equal(open.kind, 'assistant')
  h.turnStart(2)
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^hello\nfooter:running$/)
})

test('idle with empty FIFO sends D', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [IDLE_TEXT])
})

test('idle flushes FIFO with idle footer instead of D', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0,
    render: block => block.text ?? String(block.kind) })
  h.assistantMessage({ text: 'kept' }) // 无零间隔原因：进入 FIFO
  await h.settle()
  assert.equal(h.sent.length, 0)
  h.status('idle')
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^kept\nfooter:idle$/)
  assert.ok(!h.sent.some(text => text === IDLE_TEXT))
})

test('idle with an open B flushes with running footer and then D', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 10_000 })
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.status('idle')
  await h.settle()
  assert.ok(h.sent.some(text => text.includes('footer:running')))
  assert.equal(h.sent.at(-1), IDLE_TEXT)
})

test('error is reported once per turn across agent/error and turn/end error', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.agentError(2)
  h.agentError(2)
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 2, reason: { kind: 'error' } } })
  h.agentError(1)
  await h.settle()
  assert.equal(h.sent.filter(text => text === ERROR_TEXT).length, 1)
  assert.equal(h.inspect().lastErrorTurn, 2)
})

test('aborted/max-tokens turn endings do not add an error bubble', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 3, reason: { kind: 'aborted' } } })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 4, reason: { kind: 'max-tokens' } } })
  await h.settle()
  assert.equal(h.sent.length, 0)
})

test('blocked turn with pending delivery sends blocked text and keeps pending', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 1, reason: { kind: 'blocked' } } })
  await h.settle()
  assert.ok(h.sent.includes(BLOCKED_TEXT))
  assert.equal(h.inspect().delivery.size, 1)
})

test('request/context updates ctxWindow and missing value clears it', () => {
  const h = createHarness()
  h.requestContext(128_000)
  assert.equal(h.inspect().metrics.ctxWindow, 128_000)
  h.requestContext(undefined)
  assert.equal(h.inspect().metrics.ctxWindow, undefined)
})

test('a B hidden by render still counts for the idle hadB branch', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 10_000,
    render: block => block.kind === 'tool' ? '' : (block.text ?? '') })
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [IDLE_TEXT])
})

test('turn/start clears a missing compaction/end fallback', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.compactionStart()
  assert.equal(h.inspect().zero.compaction, true)
  h.turnStart(2)
  assert.equal(h.inspect().zero.compaction, false)
})

test('auto wake marker is sent only for non-user idle->running flips', async () => {
  const h = createHarness({ agentStatus: 'idle' })
  h.status('running')
  await h.settle()
  assert.deepEqual(h.sent, ['[状态变更] 模型自动唤醒'])
  h.status('idle')
  await h.settle()
  h.machine.inputBegin('m1', {}) // latched wake：无 directWake，用首个 pending 归因
  h.status('running')
  assert.equal(h.inspect().runAnchor, 'm1')
  assert.equal(h.sent.filter(text => text === '[状态变更] 模型自动唤醒').length, 1)
})

test('idle reports claimed-but-invisible delivery as LOST', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.claimed('m1')
  h.status('idle')
  await h.settle()
  assert.ok(h.sent.includes('[消息] 未送达。'))
})

test('step/start warns when a tool block is still open', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 10_000 })
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.stepStart(1, 1)
  assert.ok(h.warnings.some(args => String(args[0]).includes('still open')))
})
