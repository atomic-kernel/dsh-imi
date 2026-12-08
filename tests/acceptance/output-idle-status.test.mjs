// L1 acceptance: status-flow §7 sequences, idle folding, wake attribution,
// anchor/success ordering, blocked/error paths. No input/session modules.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachineHarness, defaultPrefs } from '../helpers/acceptance-machine.mjs'
import {
  assistantMessage,
  compactionEnd,
  compactionStart,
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
  parseBubble,
} from '../helpers/acceptance-asserts.mjs'
import {
  AUTO_WAKE_TEXT,
  BLOCKED_TEXT,
  ERROR_TEXT,
  IDLE_TEXT,
  LOST_TEXT,
  STEER_OK_TEXT,
} from '../helpers/golden-texts.mjs'

test('idle flush folds FIFO into an idle footer and does not emit D', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 5,
  })
  h.emit(assistantMessage({ text: 'pending', time: 1000 }))
  await h.settle()
  assert.equal(h.texts().length, 0)

  h.status('idle')
  await h.settle()

  assert.equal(h.texts().length, 1)
  assertBodyContains(h.texts()[0], ['pending'])
  assertFooter(h.texts()[0], { status: 'idle' })
})

test('idle with empty FIFO emits D', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.status('idle')
  await h.settle()
  assertSendTexts(h.texts(), [IDLE_TEXT])
})

test('idle with an open B uses running footer and then D', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 500 })
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"sleep 1"}', time: 1000 }))
  h.status('idle')
  await h.settle()

  assert.equal(h.texts().length, 2)
  assertBodyContains(h.texts()[0], ['[bash] (sleep 1)'])
  assertFooter(h.texts()[0], { status: 'running' })
  assert.equal(h.texts()[1], IDLE_TEXT)
})

test('idle with an open but fully filtered B emits only D', async () => {
  const prefs = defaultPrefs()
  prefs.showTools = { pattern: /^never$/u, maxArgLines: 1 }
  const h = createMachineHarness({ agentStatus: 'running', prefs })
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"x"}', time: 1000 }))
  h.status('idle')
  await h.settle()

  assertSendTexts(h.texts(), [IDLE_TEXT])
})

test('manual compaction K blocks use idle footer but are not idle markers (no D)', async () => {
  const prefs = defaultPrefs()
  prefs.showCompact = true
  const h = createMachineHarness({ agentStatus: 'idle', prefs })
  h.emit(compactionStart({ turn: null, time: 1000 }))
  h.emit(compactionEnd({ turn: null, time: 1000 }))
  await h.settle()

  assert.equal(h.texts().length, 1)
  assertFooter(h.texts()[0], { status: 'idle' })
  assert.notEqual(h.texts()[0], IDLE_TEXT)
})

test('auto wake emits an immediate marker for a non-user run', async () => {
  const h = createMachineHarness({ agentStatus: 'idle' })
  h.status('running')
  await h.settle()

  assertSendTexts(h.texts(), [AUTO_WAKE_TEXT])
})

test('user wake emits no start bubble; anchor claim is silent and idle closes it', async () => {
  const h = createMachineHarness({ agentStatus: 'idle' })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.claimed('m1')
  h.emit(userMessage({ id: 'm1', text: 'hello', time: 1000 }))
  await h.settle()
  assert.equal(h.texts().length, 0)

  h.status('idle')
  await h.settle()
  assertSendTexts(h.texts(), [IDLE_TEXT])
})

test('non-anchor claim emits success before the idle marker', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m2', { steer: false })
  h.claimed('m2')
  h.emit(userMessage({ id: 'm2', text: 'hello', time: 1000 }))
  await h.settle()
  h.status('idle')
  await h.settle()

  assertSendTexts(h.texts(), [STEER_OK_TEXT, IDLE_TEXT])
})

test('pending message across idle becomes the next run anchor without success', async () => {
  const h = createMachineHarness({ agentStatus: 'idle' })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running') // m1 is the first run anchor; leave it pending
  h.status('idle') // pending survives idle
  await h.settle()
  assertSendTexts(h.texts(), [IDLE_TEXT])

  h.status('running') // latched run: m1 is the anchor, no auto marker
  h.claimed('m1') // anchor claim is silent
  h.emit(userMessage({ id: 'm1', text: 'hello', time: 1000 }))
  await h.settle()
  h.status('idle')
  await h.settle()

  assertSendTexts(h.texts(), [IDLE_TEXT, IDLE_TEXT])
  assert.ok(!h.texts().includes(STEER_OK_TEXT))
})

test('N generated before idle stays before the idle marker; N after idle is a new run', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    outputIntervalSec: 5,
  })
  h.emit(userMessage({ id: 'n1', source: 'tool-jobs', text: 'before', time: 1000 }))
  h.status('idle')
  await h.settle()
  assert.equal(h.texts().length, 1)
  assertBodyContains(h.texts()[0], ['[任务]', 'before'])
  assertFooter(h.texts()[0], { status: 'idle' })

  h.status('running') // auto run
  h.emit(userMessage({ id: 'n2', source: 'tool-jobs', text: 'after', time: 2000 }))
  h.status('idle')
  await h.settle()

  const texts = h.texts()
  assert.equal(texts.length, 3)
  assert.equal(texts[1], AUTO_WAKE_TEXT)
  assertBodyContains(texts[2], ['[任务]', 'after'])
  assertFooter(texts[2], { status: 'idle' })
})

test('one fixed error per turn: agent/error then turn/end error; aborted is silent', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.agentError(1)
  h.emit(turnEnd(1, { kind: 'error' }, 1000))
  h.agentError(1)
  await h.settle()
  assertSendTexts(h.texts(), [ERROR_TEXT])

  h.emit(turnEnd(2, { kind: 'aborted' }, 2000))
  h.emit(turnEnd(3, { kind: 'max-tokens' }, 3000))
  h.emit(turnEnd(4, { kind: 'blocked' }, 4000))
  await h.settle()
  assertSendTexts(h.texts(), [ERROR_TEXT])
})

test('blocked turn with a pending delivery emits one possible-lost notice, no pending cleanup', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', { steer: false })
  h.emit(turnEnd(1, { kind: 'blocked' }, 1000))
  await h.settle()

  assertSendTexts(h.texts(), [BLOCKED_TEXT])

  // Pending delivery is not cleared: a later claim still succeeds as a non-anchor.
  h.claimed('m1')
  await h.settle()
  assertSendTexts(h.texts(), [BLOCKED_TEXT, STEER_OK_TEXT])
})

test('blocked pending survives idle; state inference is the documented exception', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', { steer: false })
  h.emit(turnEnd(1, { kind: 'blocked' }, 1000))
  await h.settle()

  h.status('idle')
  await h.settle()

  assertSendTexts(h.texts(), [BLOCKED_TEXT, IDLE_TEXT])
  assert.equal(h.inspect().delivery.pending, true)
})

test('steer success is a running state bubble and closes only its own cell', async () => {
  const h = createMachineHarness({ agentStatus: 'idle', toolSettleDelayMs: 0 })
  let count = 0
  // m1 is the user wake anchor; m2 is a steer claimed in the same run.
  h.machine.inputBegin('m1', { steer: false })
  count += 1
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.claimed('m1')
  h.emit(userMessage({ id: 'm1', text: 'hello', time: 1000 }))
  await h.settle()

  h.machine.inputBegin('m2', { steer: true })
  count += 1
  h.claimed('m2')
  h.emit(userMessage({ id: 'm2', text: 'steer', time: 1100 }))
  await h.settle()
  assertSendTexts(h.texts(), [STEER_OK_TEXT])
  count -= 1 // m2's terminal

  h.status('idle')
  await h.settle()
  // success is a running state bubble before the idle marker; it does not add a run cell.
  assertSendTexts(h.texts(), [STEER_OK_TEXT, IDLE_TEXT])
  count -= 1 // m1 anchor closed by idle
  assert.equal(count, 0)
})

test('synchronous steer rejection is a message terminal, not a running state bubble', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', { steer: true })
  h.machine.inputDeliveryFailed('m1', '投递失败')
  await h.settle()

  assertSendTexts(h.texts(), ['[插话] 未送入：投递失败'])
})

test('success after an idle marker belongs to the new run and stays before its idle marker', async () => {
  const h = createMachineHarness({ agentStatus: 'idle', toolSettleDelayMs: 0 })

  // First run: m1 anchor, m2 non-anchor success.
  h.machine.inputBegin('m1', { steer: false })
  h.machine.inputBegin('m2', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.claimed('m1')
  h.claimed('m2')
  h.emit(userMessage({ id: 'm1', text: 'hello', time: 1000 }))
  h.emit(userMessage({ id: 'm2', text: 'steer', time: 1010 }))
  await h.settle()
  h.status('idle')
  await h.settle()

  // New run after idle: m3 anchor, m4 non-anchor success.
  h.machine.inputBegin('m3', { steer: false })
  h.machine.inputBegin('m4', { steer: false })
  h.machine.noteDirectWake('m3')
  h.status('running')
  h.claimed('m3')
  h.claimed('m4')
  h.emit(userMessage({ id: 'm3', text: 'new', time: 2000 }))
  h.emit(userMessage({ id: 'm4', text: 'steer2', time: 2010 }))
  await h.settle()
  h.status('idle')
  await h.settle()

  assertSendTexts(h.texts(), [
    STEER_OK_TEXT, IDLE_TEXT,
    STEER_OK_TEXT, IDLE_TEXT,
  ])
})

test('auto marker and steer success coexist; neither cancels the other', async () => {
  const h = createMachineHarness({ agentStatus: 'idle' })
  h.status('running') // auto wake marker
  await h.settle()

  h.machine.inputBegin('m1', { steer: true })
  h.claimed('m1')
  h.emit(userMessage({ id: 'm1', text: 'steer', time: 1100 }))
  await h.settle()
  assertSendTexts(h.texts(), [AUTO_WAKE_TEXT, STEER_OK_TEXT])

  h.status('idle')
  await h.settle()
  assertSendTexts(h.texts(), [AUTO_WAKE_TEXT, STEER_OK_TEXT, IDLE_TEXT])
})

test('anchor claim followed by turn/end without visibility emits one LOST', async () => {
  const h = createMachineHarness({ agentStatus: 'idle' })
  h.machine.inputBegin('m1', { steer: false })
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.claimed('m1')
  h.emit(turnEnd(1, { kind: 'completed' }, 1000))
  await h.settle()

  assertSendTexts(h.texts(), [LOST_TEXT])
})

test('disposed agent resets output and emits one DISCARD for outstanding input', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', { steer: false })
  h.disposed()
  await h.settle()

  assertSendTexts(h.texts(), ['[消息] 已丢弃。'])
})
