// L1 acceptance: compaction blocks, step/turn boundaries, target-A edge cases,
// and interaction/user/turn cause overlap.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachineHarness, defaultPrefs } from '../helpers/acceptance-machine.mjs'
import {
  assistantMessage,
  compactionEnd,
  compactionStart,
  compactionSummary,
  stepStart,
  toolCall,
  turnEnd,
  turnStart,
  userMessage,
} from '../helpers/acceptance-events.mjs'
import {
  assertBodyContains,
  assertFooter,
  assertSendTexts,
} from '../helpers/acceptance-asserts.mjs'
import { COMPACT_START_TEXT, IDLE_TEXT, SECTION_SEPARATOR } from '../helpers/golden-texts.mjs'

test('compaction/start flushes old FIFO first, then K_start as its own bubble', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 5,
  })
  h.emit(assistantMessage({ text: 'old', time: 1000 }))
  await h.settle()
  assert.equal(h.texts().length, 0)

  h.emit(compactionStart({ turn: 1, time: 1000 }))
  await h.settle()

  assert.equal(h.texts().length, 2)
  assertBodyContains(h.texts()[0], ['old'])
  assert.equal(h.texts()[1].split('\n')[0], COMPACT_START_TEXT)
})

test('K_summary is shown only when showCompact is on and the summary is non-empty', async () => {
  const prefs = defaultPrefs()
  prefs.showCompact = true
  const h = createMachineHarness({ agentStatus: 'running', prefs })
  h.emit(compactionStart({ turn: 1, time: 1000 }))
  h.emit(compactionSummary({ summary: [], time: 1000 }))
  h.emit(compactionEnd({ turn: 1, time: 1000 }))
  await h.settle()
  assertSendTexts(h.texts().map(text => text.split('\n')[0]), [COMPACT_START_TEXT])

  const off = defaultPrefs()
  off.showCompact = false
  const h2 = createMachineHarness({ agentStatus: 'running', prefs: off })
  h2.emit(compactionStart({ turn: 1, time: 1000 }))
  h2.emit(compactionSummary({ text: 'summary', time: 1000 }))
  h2.emit(compactionEnd({ turn: 1, time: 1000 }))
  await h2.settle()
  assertSendTexts(h2.texts().map(text => text.split('\n')[0]), [COMPACT_START_TEXT])
})

test('missing compaction/end is cleared by the next turn/start (no 0 leak)', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 5,
  })
  h.emit(compactionStart({ turn: 1, time: 1000 }))
  h.emit(assistantMessage({ text: 'during', time: 1000 }))
  await h.settle()
  assert.equal(h.texts().length, 2) // K_start + A (0 cause)

  h.emit(turnStart(2, 2000))
  h.emit(assistantMessage({ text: 'after', time: 2000 }))
  await h.settle()
  assert.equal(h.texts().length, 3) // new turn/start cause

  h.emit(assistantMessage({ text: 'later', time: 3000 }))
  await h.settle()
  assert.equal(h.texts().length, 3) // causes are gone -> interval timer
  await h.advance(5000)
  assert.equal(h.texts().length, 4)
})

test('late compaction/end and summary without active compaction are ignored', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 5,
  })
  h.emit(compactionEnd({ turn: 1, time: 1000 }))
  h.emit(compactionSummary({ text: 'late', time: 1000 }))
  h.emit(assistantMessage({ text: 'x', time: 1000 }))
  await h.settle()
  assert.equal(h.texts().length, 0)
  await h.advance(5000)
  assert.equal(h.texts().length, 1)
})

test('step/start closes multiple open B blocks into one bubble/one footer', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 500 })
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"a"}', time: 1000 }))
  h.emit(toolCall({ callId: 'c2', name: 'bash', args: '{"command":"b"}', time: 1000 }))
  h.emit(stepStart(1, 1, 1000))
  await h.settle()

  assert.equal(h.texts().length, 1)
  assertBodyContains(h.texts()[0], ['[bash] (a)', SECTION_SEPARATOR, '[bash] (b)'])
  assertFooter(h.texts()[0], { status: 'running' })
  assert.ok(h.warnings.some(line => line.includes('tool block still open')))
})

test('turn/end keeps an open A; the next turn/start flushes it without consuming the new target', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 500 })
  h.emit(turnStart(1, 1000))
  h.emit(stepStart(1, 1, 1000))
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'old-turn', time: 1000 }))
  h.emit(turnEnd(1, { kind: 'completed' }, 1000))
  await h.settle()
  assert.equal(h.texts().length, 0)

  h.emit(turnStart(2, 2000))
  await h.settle()
  assert.equal(h.texts().length, 1)
  assertBodyContains(h.texts()[0], ['old-turn'])

  h.emit(stepStart(2, 1, 2000))
  h.emit(assistantMessage({ turn: 2, step: 1, text: 'new-turn', time: 2000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 2)
  assertBodyContains(h.texts()[1], ['new-turn'])
})

test('one A can clear both user and turn causes; the next A waits for the interval', async () => {
  const h = createMachineHarness({
    agentStatus: 'idle',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.emit(userMessage({ id: 'm1', text: 'hello', time: 1000 }))
  h.emit(turnStart(1, 1000))
  h.emit(stepStart(1, 1, 1000))
  h.emit(assistantMessage({ text: 'both', time: 1000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 1)

  h.emit(assistantMessage({ text: 'next', time: 1500 }))
  await h.advance(500)
  assert.equal(h.texts().length, 1)
  await h.advance(5000)
  assert.equal(h.texts().length, 2)
})

test('an empty target A is dropped and does not end the user cause', async () => {
  const h = createMachineHarness({
    agentStatus: 'idle',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.emit(userMessage({ id: 'm1', text: 'hello', time: 1000 }))

  h.emit(assistantMessage({ turn: 1, step: 1, content: [], time: 1000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 0) // empty A dropped; cause still active

  h.emit(assistantMessage({ text: 'real', time: 1500 }))
  await h.advance(500)
  assert.equal(h.texts().length, 1) // cause cleared by the real target

  h.emit(assistantMessage({ text: 'after', time: 2000 }))
  await h.advance(500)
  assert.equal(h.texts().length, 1)
  await h.advance(5000)
  assert.equal(h.texts().length, 2)
})

test('N and K blocks do not clear a pending user target or consume A', async () => {
  const h = createMachineHarness({
    agentStatus: 'idle',
    toolSettleDelayMs: 500,
    outputIntervalSec: 5,
  })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.emit(userMessage({ id: 'm1', text: 'hello', time: 1000 }))
  h.emit(userMessage({ id: 'n1', source: 'tool-jobs', text: 'notice', time: 1000 }))
  h.emit(compactionStart({ turn: 1, time: 1000 }))
  h.emit(compactionEnd({ turn: 1, time: 1000 }))
  await h.settle()

  // N/K are visible but the user cause remains 0.
  assert.equal(h.texts().length, 2) // N + K_start
  h.emit(assistantMessage({ text: 'target', time: 1500 }))
  await h.advance(500)
  assert.equal(h.texts().length, 3)
  assertBodyContains(h.texts()[2], ['target'])
})

test('idle marker after manual compaction K bubble remains absent', async () => {
  const h = createMachineHarness({ agentStatus: 'idle' })
  h.emit(compactionStart({ turn: null, time: 1000 }))
  h.emit(compactionEnd({ turn: null, time: 1000 }))
  await h.settle()
  assertSendTexts(h.texts().map(text => text.split('\n')[0]), [COMPACT_START_TEXT])
  assert.ok(!h.texts().includes(IDLE_TEXT))
})
