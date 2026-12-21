import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, type BlockView } from './output-helpers.js'
import { IDLE_TEXT, STEER_OK_TEXT, TURN_UNKNOWN_TEXT } from '../dist/src/output/texts.js'

// F3 动态探针：把 rev 审核时的一次性验证固化为回归测试。

test('probe: duplicate claimed does not send a second STEER_OK_TEXT', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.claimed('m1')
  h.claimed('m1')
  h.claimed('m1')
  await h.settle()
  assert.equal(h.sent.filter(text => text === STEER_OK_TEXT).length, 1)
})

test('probe: old agent idle after reset is filtered (no idle marker)', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.resetOutputState()
  const afterReset = h.sent.length
  h.status('idle')
  await h.settle()
  assert.equal(h.sent.length, afterReset)
  assert.ok(!h.sent.includes(IDLE_TEXT))
  assert.equal(h.inspect().mainAgent, null)
})

test('probe: turn/start activation flush sends old A without consuming new turn target', async () => {
  const h = createHarness({
    agentStatus: 'running',
    outputIntervalSec: 10,
    toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind),
  })
  h.assistantMessage({ text: 'old' }) // 无原因：进 FIFO
  await h.settle()
  assert.equal(h.sent.length, 0)
  assert.equal(h.inspect().fifo.length, 1)
  h.turnStart(2)
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^old\nfooter:running$/)
  assert.deepEqual(h.inspect().zero.turn, { targetAId: null, open: true })
  h.assistantMessage({ turn: 2, text: 'new' })
  await h.settle()
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1], /^new\nfooter:running$/)
  assert.equal(h.inspect().zero.turn, undefined)
})

test('probe: turn/end error first, then agent/error, sends exactly one turn-end notice', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 5, reason: { kind: 'error' } } })
  h.agentError(5)
  await h.settle()
  assert.deepEqual(h.sent, [`${TURN_UNKNOWN_TEXT} {"kind":"error"}\nfooter:running`])
})

test('probe: closeOutput with pending delivery clears state and rejects later sends', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  assert.doesNotThrow(() => h.machine.closeOutput())
  const state = h.inspect()
  assert.equal(state.closed, true)
  assert.equal(state.mainAgent, null)
  assert.equal(state.delivery.size, 0)
  assert.equal(await h.machine.sendRealtime('after close'), false)
})
