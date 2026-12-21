// L1 acceptance: OutputFifo/flush, effective interval, the four temporary
// zero-interval causes, target A and reset-first. Uses virtual clock only.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachineHarness } from '../helpers/acceptance-machine.js'
import type { FakeSession } from '../helpers/acceptance-context.js'
import type { Agent } from '../../src/host.js'
import {
  assistantMessage,
  compactionEnd,
  compactionStart,
  stepStart,
  textStream,
  turnStart,
  userMessage,
} from '../helpers/acceptance-events.js'
import {
  assertBodyContains,
  assertFooter,
  assertSendTexts,
} from '../helpers/acceptance-asserts.js'
import {
  DISCARD_TEXT,
  WARN_TEXT,
  SECTION_SEPARATOR,
  steerFail,
} from '../helpers/golden-texts.js'

test('interval >0 batches blocks and the first timer is not reset by new blocks', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 2,
  })
  h.emit(assistantMessage({ text: 'a', time: 1000 }))
  await h.settle()
  assert.equal(h.texts().length, 0)

  await h.advance(1000)
  h.emit(assistantMessage({ text: 'b', time: 2000 }))
  await h.settle()
  assert.equal(h.texts().length, 0)

  await h.advance(999)
  assert.equal(h.texts().length, 0)
  await h.advance(1)

  assert.equal(h.texts().length, 1)
  assertBodyContains(h.texts()[0], ['a', SECTION_SEPARATOR, 'b'])
  assertFooter(h.texts()[0], { status: 'running' })

  h.emit(assistantMessage({ text: 'c', time: 3000 }))
  await h.settle()
  assert.equal(h.texts().length, 1)
  await h.advance(2000)
  assert.equal(h.texts().length, 2)
})

test('0 -> >0 does not force-close an open A; >0 -> 0 flushes FIFO immediately', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 500 })
  h.emit(assistantMessage({ text: 'slow', time: 1000 }))
  h.machine.setOutputInterval(5)
  await h.settle()
  assert.equal(h.texts().length, 0)

  await h.advance(500) // A window closes -> FIFO -> timer, no send yet
  assert.equal(h.texts().length, 0)
  await h.advance(5000)
  assert.equal(h.texts().length, 1)

  const h2 = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 5,
  })
  h2.emit(assistantMessage({ text: 'queued', time: 1000 }))
  await h2.settle()
  assert.equal(h2.texts().length, 0)
  h2.machine.setOutputInterval(0)
  await h2.settle()
  assert.equal(h2.texts().length, 1)
})

test('setting the same interval restarts the one-shot timer', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 5,
  })
  h.emit(assistantMessage({ text: 'a', time: 1000 }))
  await h.settle()
  await h.advance(3000) // timer due at 6000
  h.machine.setOutputInterval(5) // restart at 3000 -> due at 8000
  await h.advance(2999) // 5999: old timer must not fire
  assert.equal(h.texts().length, 0)
  await h.advance(2001) // 8000
  assert.equal(h.texts().length, 1)
})

test('user-input cause holds 0 until the visible target A enters the send chain', async () => {
  const h = createMachineHarness({
    agentStatus: 'idle',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.emit(stepStart(1, 1, 1000))

  h.emit(assistantMessage({ text: 'first', time: 1000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 1) // visible not reached yet, but 0 cause sends A

  h.emit(userMessage({ id: 'm1', text: 'hello', time: 1500 }))
  h.emit(assistantMessage({ text: 'second', time: 1500 }))
  await h.advance(500)
  assert.equal(h.texts().length, 2) // A after visible is target; flush clears the cause

  h.emit(assistantMessage({ text: 'third', time: 2000 }))
  await h.advance(500) // A closes into FIFO; user cause is gone -> interval timer
  assert.equal(h.texts().length, 2)
  await h.advance(4999)
  assert.equal(h.texts().length, 2)
  await h.advance(1)
  assert.equal(h.texts().length, 3)
})

test('a new input invalidates the previous target A; the old A cannot clear the new cause', async () => {
  const h = createMachineHarness({
    agentStatus: 'idle',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.emit(stepStart(1, 1, 1000))
  h.emit(userMessage({ id: 'm1', text: 'one', time: 1000 }))

  h.emit(assistantMessage({ text: 'old-target', time: 1000 }))
  h.machine.inputBegin('m2', { steer: false }) // invalidates old target before it is sent
  await h.advance(500)
  assert.equal(h.texts().length, 1) // old A sent, user cause still active

  h.emit(userMessage({ id: 'm2', text: 'two', time: 1500 }))
  h.emit(assistantMessage({ text: 'new-target', time: 1500 }))
  await h.advance(500)
  assert.equal(h.texts().length, 2) // new target sent; cause cleared

  h.emit(assistantMessage({ text: 'after', time: 2000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 2)
  await h.advance(5000)
  assert.equal(h.texts().length, 3)
})

test('claimed-but-not-visible input becomes WARN_TEXT and does not block later A', async () => {
  const h = createMachineHarness({
    agentStatus: 'idle',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.claimed('m1')
  h.emit(turnStart(1, 1000))
  h.emit(stepStart(1, 1, 1000))
  h.emit(assistantMessage({ text: 'A', time: 1000 }))
  await h.advance(500)

  assertSendTexts(h.texts().slice(0, 2).map(text => text.split('\n')[0]), [WARN_TEXT, 'A'])
  assert.equal(h.texts().length, 2)

  h.emit(assistantMessage({ text: 'later', time: 1500 }))
  await h.advance(500) // user cause gone after failClaimed+settleUser
  assert.equal(h.texts().length, 2)
  await h.advance(5000)
  assert.equal(h.texts().length, 3)
})

test('interaction cause holds 0 only while active', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  const token = h.machine.onInteractionStart()
  h.emit(assistantMessage({ text: 'during', time: 1000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 1)

  assert.equal(h.machine.onInteractionEnd(token), true)
  h.emit(assistantMessage({ text: 'after', time: 1500 }))
  await h.advance(500)
  assert.equal(h.texts().length, 1) // now waits for the interval timer
  await h.advance(5000)
  assert.equal(h.texts().length, 2)
})

test('compaction cause holds 0 between start and end; K_abort itself is realtime', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  h.emit(compactionStart({ turn: 1, time: 1000 }))
  h.emit(assistantMessage({ text: 'during', time: 1000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 2) // K_start + A
  h.emit(compactionEnd({ turn: 1, time: 1500 }))
  h.emit(assistantMessage({ text: 'after', time: 2000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 3) // + K_abort; "after" now waits for the interval
  await h.advance(5000)
  assert.equal(h.texts().length, 4)
})

test('each discarded message emits its own DISCARD_TEXT', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.inputBegin('m2', { steer: false })
  h.discarded('m1')
  h.discarded('m2')
  await h.settle()

  assertSendTexts(h.texts(), [DISCARD_TEXT, DISCARD_TEXT])
})

test('sync delivery failure uses steer vs followup wording', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.machine.inputBegin('s1', { steer: true })
  h.machine.inputDeliveryFailed('s1', '投递失败')
  h.machine.inputBegin('f1', { steer: false })
  h.machine.inputDeliveryFailed('f1', '会话不可用')
  await h.settle()

  assertSendTexts(h.texts(), [steerFail('投递失败'), DISCARD_TEXT])
})

test('reset-first drops open/FIFO output, emits one DISCARD, and filters old events', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  // An open A plus a pending delivery entry; reset must drop the block, clear
  // the delivery ledger and emit exactly one DISCARD_TEXT. 用户消息先登记、再开 A：
  // 登记那一刻没有开放块（有的话按保序规则会先发出）。
  h.machine.inputBegin('m1', { steer: false })
  h.emit(assistantMessage({ text: 'old', time: 1000 }))
  await h.settle()
  assert.equal(h.texts().length, 0)

  h.machine.resetOutputState()
  await h.settle()
  assertSendTexts(h.texts(), [DISCARD_TEXT])

  // Late events from the old agent must be filtered.
  h.emit(assistantMessage({ text: 'late-old', time: 1000 }))
  h.status('idle')
  await h.settle()
  assert.equal(h.texts().length, 1)

  // 只带 header + append 的裸 session（整体 shim）：新 attach 的 agent 只用它的 header.id 比对来源。
  const newSession: Pick<FakeSession, 'header'> & { append(type: string, data?: unknown, options?: { time?: number }): void } = {
    header: { id: 'session-new', cwd: '/tmp', origin: 'main' },
    append: (type, data, { time } = {}) => {
      h.ctx.dispatch('session/event', newSession, { seq: 1, type, time, data })
    },
  }
  // 只带 id/status/session 的裸 agent：machine 的 attachMainAgent 只读这三项。
  const newAgent = { session: newSession, status: 'running', id: 'session-new' } as unknown as Agent
  h.machine.attachMainAgent(newAgent)
  h.machine.setOutputInterval(0)
  h.session.onEvent = (session, event) => {
    if (session === newSession) h.ctx.dispatch('session/event', session, event)
  }
  newSession.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'new' }] },
    stream: [],
  }, { time: 2000 })
  await h.advance(500)

  assert.equal(h.texts().length, 2)
  assert.equal(h.texts()[1].split('\n')[0], 'new')
})
