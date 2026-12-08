// L1 acceptance: send-chain failure/order and footer metrics/ctx chains.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachineHarness } from '../helpers/acceptance-machine.mjs'
import {
  assistantMessage,
  requestContext,
  textStream,
  turnStart,
} from '../helpers/acceptance-events.mjs'
import {
  assertBodyContains,
  assertFooter,
  assertNoFooter,
  assertSendTexts,
  footerFields,
} from '../helpers/acceptance-asserts.mjs'
import { FAIL_TEXT, SECTION_SEPARATOR } from '../helpers/golden-texts.mjs'

test('send false inserts one FAIL_TEXT after the failed message, then continues', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.backend.failNext(1)
  h.machine.sendRealtime('first')
  h.machine.sendRealtime('second')
  await h.settle()

  assertSendTexts(h.texts(), ['first', FAIL_TEXT, 'second'])
  assertNoFooter(h.texts()[1])
})

test('send throw behaves like false; a failing FAIL_TEXT does not recurse', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.backend.throwNext(1)
  h.machine.sendRealtime('boom')
  await h.settle()
  assertSendTexts(h.texts(), ['boom', FAIL_TEXT])

  const h2 = createMachineHarness({ agentStatus: 'running' })
  h2.backend.failNext(2) // original + compensation both fail
  h2.machine.sendRealtime('only')
  await h2.settle()
  assertSendTexts(h2.texts(), ['only', FAIL_TEXT])
})

test('slow send keeps call order; second send waits for the first result', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.backend.setManual(true)
  h.machine.sendRealtime('a')
  h.machine.sendRealtime('b')
  await h.settle()

  assertSendTexts(h.texts(), ['a'])
  assert.equal(h.backend.pending().length, 1)
  h.backend.resolve(1, true)
  await h.settle()
  assertSendTexts(h.texts(), ['a', 'b'])
  h.backend.resolve(2, true)
  await h.settle()
  assert.equal(h.backend.pending().length, 0)
})

test('empty flush does not clear the user-input target cause', async () => {
  const h = createMachineHarness({
    agentStatus: 'idle',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.emit(assistantMessage({ text: 'visible-anchor', time: 1000 }))
  h.machine.setOutputInterval(5) // restart with an empty FIFO must be a no-op
  h.emit(requestContext(64000, 1000))
  await h.advance(500) // cause still active -> immediate send

  assert.equal(h.texts().length, 1)
})

test('ctx prefers projection, then tokenMeter, then lastUsage', async () => {
  const projection = {
    values: { contextPressure: { projectedTokens: 13000, contextWindow: 64000 } },
  }
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    projection,
  })
  h.emit(assistantMessage({ text: 'p', time: 1000 }))
  await h.settle()
  assertFooter(h.texts()[0], { ctx: '13k/64k (20%)' })

  const h2 = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    tokenMeter: { pressureTokens: 5000, contextWindow: 10000 },
  })
  h2.emit(assistantMessage({ text: 'm', time: 1000 }))
  await h2.settle()
  assertFooter(h2.texts()[0], { ctx: '5k/10k (50%)' })

  const h3 = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
  })
  h3.emit(requestContext(8000, 1000))
  h3.emit(assistantMessage({
    text: 'u',
    time: 1000,
    usage: {
      inputTokens: 1000,
      cacheReadTokens: 500,
      cacheWriteTokens: 500,
      outputTokens: 2,
    },
  }))
  await h3.settle()
  assertFooter(h3.texts()[0], { ctx: '2k/8k (25%)' })
})

test('interrupted A displays text but reuses the previous successful metrics', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
  })
  h.emit(turnStart(1, 0))
  h.emit({ type: 'step/start', data: { turn: 1, step: 1 }, time: 0 })
  h.emit(assistantMessage({
    turn: 1,
    step: 1,
    text: 'first',
    time: 15000,
    usage: { outputTokens: 140 },
    stream: [
      ...textStream([{ at: 1000, text: 'x' }]),
    ],
  }))
  await h.settle()
  const first = footerFields(h.texts()[0])

  h.emit(turnStart(2, 15000))
  h.emit({ type: 'step/start', data: { turn: 2, step: 1 }, time: 15000 })
  h.emit(assistantMessage({
    turn: 2,
    step: 1,
    text: 'partial',
    time: 16000,
    interrupted: true,
    usage: { outputTokens: 99 },
    stream: textStream([{ at: 15500, text: 'p' }]),
  }))
  await h.settle()

  assert.equal(h.texts().length, 2)
  assertBodyContains(h.texts()[1], ['partial'])
  const second = footerFields(h.texts()[1])
  assert.equal(second.tps, first.tps)
  assert.equal(second.ttft, first.ttft)
  assert.equal(first.tps, '10')
  assert.equal(first.ttft, '1.0s')
})

test('idle aggregate footer uses the last block metrics + current ctx + idle status', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 5,
  })
  h.emit(requestContext(64000, 0))
  h.emit({ type: 'step/start', data: { turn: 1, step: 1 }, time: 0 })
  h.emit(assistantMessage({
    turn: 1,
    step: 1,
    text: 'a',
    time: 1000,
    usage: { outputTokens: 5 },
    stream: textStream([{ at: 500, text: 'a' }]),
  }))
  h.emit({ type: 'step/start', data: { turn: 1, step: 2 }, time: 2000 })
  h.emit(assistantMessage({
    turn: 1,
    step: 2,
    text: 'b',
    time: 3000,
    usage: { outputTokens: 30 },
    stream: textStream([{ at: 2000, text: 'b' }]),
  }))
  await h.settle()
  h.status('idle')
  await h.settle()

  assert.equal(h.texts().length, 1)
  assertBodyContains(h.texts()[0], ['a', SECTION_SEPARATOR, 'b'])
  assertFooter(h.texts()[0], { status: 'idle', ctx: '0/64k (0%)', tps: '30' })
})

test('a zero tps / zero ttft bubble shows 0 tps and 0.0s instead of placeholders', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 0 })
  h.emit(turnStart(1, 1000))
  h.emit({ type: 'step/start', data: { turn: 1, step: 1 }, time: 1000 })
  h.emit(assistantMessage({
    turn: 1,
    step: 1,
    text: 'zero',
    time: 1100,
    usage: { outputTokens: 0 },
    stream: textStream([{ at: 1000, text: 'zero' }]),
  }))
  await h.settle()

  assertFooter(h.texts()[0], { tps: '0 tps', ttft: '0.0s' })
})
