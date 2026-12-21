import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, settle } from './output-helpers.js'
import { DISCARD_TEXT } from '../dist/src/output/texts.js'
import type { Agent, HostContext } from '../src/host.js'

test('resetOutputState drops open blocks/FIFO/timers/ledger and sends one DISCARD', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 10_000 })
  h.assistantMessage({ text: 'open' })
  h.machine.inputBegin('m1', {})
  h.machine.resetOutputState()
  await h.settle()
  assert.equal(h.sent.filter(text => text === DISCARD_TEXT).length, 1)
  const state = h.inspect()
  assert.equal(state.mainAgent, null)
  assert.equal(state.status, 'idle')
  assert.equal(state.window.length, 0)
  assert.equal(state.fifo.length, 0)
  assert.equal(state.delivery.size, 0)
  assert.deepEqual(state.zero, { user: undefined, turn: undefined, interaction: undefined, compaction: false })
  assert.equal(state.configuredSec, 5)
  assert.equal(state.closed, false)
  assert.equal(h.clock.pending(), 0)
})

test('after reset old agent events are filtered and do not send', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.resetOutputState()
  await h.settle()
  const before = h.sent.length
  h.assistantMessage({ text: 'late' })
  h.emitSession({ type: 'turn/start', time: h.clock.now(), data: { turn: 2 } })
  h.disposed()
  await h.settle()
  assert.equal(h.sent.length, before)
})

test('reset-first switch: reset sends one DISCARD per message; later discards are no-ops', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  // core 同步段：reset -> cancel(discarded)
  h.machine.resetOutputState()
  h.discarded('m1')
  h.discarded('m2')
  await h.settle()
  assert.deepEqual(h.sent, [DISCARD_TEXT, DISCARD_TEXT])
})

test('attach same agent is a no-op; a different agent resets and reports DISCARD', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.attachMainAgent(h.agent)
  assert.equal(h.inspect().delivery.size, 1)
  assert.ok(h.warnings.some(args => String(args[0]).includes('same agent')))
  // 假 agent：只有 session.id 与 status（machine 只读这两项）。
  const next = { session: { id: 'next' }, status: 'idle' } as unknown as Agent
  h.machine.attachMainAgent(next)
  await h.settle()
  assert.equal(h.inspect().mainAgent, next)
  assert.equal(h.sent.filter(text => text === DISCARD_TEXT).length, 1)
})

test('closeOutput is idempotent and rejects later realtime sends', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.closeOutput()
  h.machine.closeOutput()
  assert.equal(h.inspect().closed, true)
  assert.equal(h.inspect().mainAgent, null)
  assert.equal(await h.machine.sendRealtime('x'), false)
  assert.equal(await h.machine.sendRealtime('y'), false)
})

test('disposed resets only for the current main agent; reset is idempotent', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.disposed()
  await h.settle()
  assert.equal(h.inspect().mainAgent, null)
  assert.equal(h.sent.filter(text => text === DISCARD_TEXT).length, 1)
  const before = h.sent.length
  h.disposed()
  await h.settle()
  assert.equal(h.sent.length, before)
})

test('wire is idempotent and returns the same disposer', () => {
  const h = createHarness({ attach: false })
  // 假 ctx 只实现了 on/dispatch（见 output-helpers），按 HostContext 视图交给 machine.wire。
  const first = h.machine.wire(h.ctx as unknown as HostContext)
  const second = h.machine.wire(h.ctx as unknown as HostContext)
  assert.equal(first, second)
  first()
  first() // disposer 幂等
})

test('wire filters other agents and sessions while main is attached', async () => {
  const h = createHarness({ agentStatus: 'running' })
  const other = { session: { id: 'other' }, status: 'idle' }
  h.ctx.dispatch('agent/status', { agent: other, status: 'idle' })
  h.ctx.dispatch('session/event', other.session, {
    type: 'assistant/message', time: h.clock.now(),
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'other' }] }, stream: [] },
  })
  h.ctx.dispatch('agent/inbox/discarded', { agent: other, message: { id: 'm1' } })
  await h.settle()
  assert.equal(h.sent.length, 0)
  assert.equal(h.inspect().status, 'running')
})
