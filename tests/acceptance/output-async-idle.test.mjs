// L1 acceptance: all N labels, N/idle ordering, and idle with A+B open.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachineHarness } from '../helpers/acceptance-machine.mjs'
import {
  assistantMessage,
  toolCall,
  userMessage,
} from '../helpers/acceptance-events.mjs'
import { assertBodyContains, assertFooter } from '../helpers/acceptance-asserts.mjs'
import { AUTO_WAKE_TEXT, IDLE_TEXT } from '../helpers/golden-texts.mjs'

test('all six async sources use their fixed label', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  const cases = [
    ['tool-jobs', '[任务]'],
    ['subagent-settled', '[子 agent]'],
    ['agent-message', '[agent]'],
    ['team-message', '[team]'],
    ['webhook', '[webhook]'],
    ['schedule', '[schedule]'],
  ]
  for (const [source, label] of cases) {
    h.emit(userMessage({ id: `n-${source}`, source, text: source, time: h.clock.now() }))
  }
  await h.settle()

  assert.equal(h.texts().length, cases.length)
  cases.forEach(([, label], index) => {
    assert.equal(h.texts()[index].split('\n')[0], label)
  })
})

test('async notification text is truncated to 20 lines with an ellipsis', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  const text = Array.from({ length: 25 }, (_, index) => `line${index + 1}`).join('\n')
  h.emit(userMessage({ id: 'n1', source: 'webhook', text, time: 1000 }))
  await h.settle()

  const body = h.texts()[0].split('\n').slice(0, -1).join('\n')
  assert.equal(body.split('\n').length, 22) // label + 20 lines + ellipsis
  assert.equal(body.split('\n')[0], '[webhook]')
  assert.equal(body.split('\n').at(-1), '...')
})

test('an auto-wake marker is not cancelled by a later visible N', async () => {
  const h = createMachineHarness({ agentStatus: 'idle' })
  h.status('running')
  await h.settle()
  assert.deepEqual(h.texts(), [AUTO_WAKE_TEXT])

  h.emit(userMessage({ id: 'n1', source: 'tool-jobs', text: 'notice', time: 1000 }))
  await h.settle()
  assert.deepEqual(h.texts()[0], AUTO_WAKE_TEXT)
  assertBodyContains(h.texts()[1], ['[任务]', 'notice'])
})

test('idle with an open B and A: running footer for both, then D', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 500 })
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"b"}', time: 1000 }))
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'a', time: 1000 }))
  h.status('idle')
  await h.settle()

  assert.equal(h.texts().length, 2)
  assertBodyContains(h.texts()[0], ['[bash(callId: c1)] (b)', 'a'])
  assertFooter(h.texts()[0], { status: 'running' })
  assert.equal(h.texts()[1], IDLE_TEXT)
})
