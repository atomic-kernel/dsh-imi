// L4 black-box: status-flow through the frozen harness API only.
//
// The test observes only bubbles (h.bubbles) plus the user-side oracle
// (h.user). No event names, no output machine, no internal state.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  startHarness,
  DISCARD_TEXT,
  ATTEMPT_HEADER,
  TURN_ABORTED_TEXT,
  TURN_UNKNOWN_PREFIX,
  exact,
  hold,
  includes,
  isAutoWake,
  isIdleMarker,
  isSuccessBubble,
  startsWith,
  text,
  toolCall,
} from './lib/index.mjs'

test('a user run has one idle marker and no auto-wake bubble', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('done'))

    await h.say('hello')
    await h.bubbles.waitFor(isIdleMarker)

    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.bubbles.countOf(isAutoWake), 0)
    // User-side counting (status-flow §1.2): the message cell opened by say()
    // is closed by the single idle marker; the scan agrees on idle.
    assert.equal(h.user.count, 0)
    assert.equal(h.user.clamped, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('/esc interrupts a run whose model request is still held', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(hold())

    await h.say('hello')
    await h.wait(() => h.model.pending().length === 1)
    const held = h.model.pending()[0]

    await h.input('/esc')
    await h.bubbles.waitFor(startsWith(TURN_ABORTED_TEXT))
    await h.bubbles.waitFor(isIdleMarker)
    await h.wait(() => held.signal.aborted)

    assert.equal(held.signal.aborted, true)
    // The interrupted run still closes its idle marker; the oracle reads idle.
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('/esc discards each queued steer with its own [INFO]; the anchor cell waits for the idle marker', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(hold())

    await h.say('first') // wake anchor: opens one cell
    await h.wait(() => h.model.pending().length === 1)
    await h.say('second') // queued steer while the model request is held
    await h.say('third')
    assert.equal(h.user.count, 3)

    await h.input('/esc')
    await h.bubbles.waitFor(startsWith(TURN_ABORTED_TEXT))
    await h.bubbles.waitFor(isIdleMarker)

    // One [INFO] per discarded message: the two prompts close the two steer
    // cells, so the anchor cell waits for the idle marker and nothing clamps.
    assert.equal(h.bubbles.countOf(exact(DISCARD_TEXT)), 2)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.user.count, 0)
    assert.equal(h.user.clamped, 0)
    assert.equal(h.user.unreliable, false)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('a steer claimed by the next step gets [插话] 已进入当前回合 and reaches the model', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    // Step 1 is held by hand; the script answers step 2 with 'done'.
    h.model.chat(hold(), text('done'))

    await h.say('first') // wake anchor
    await h.wait(() => h.model.pending().length === 1)
    await h.say('second') // steer queued for the next step

    h.model.chatAt(0).respond({
      parts: [toolCall('bash', { command: 'printf steer-ok', description: 'Mark the steer claim' }, { id: 'call-steer' })],
      usage: { inputTokens: 1, outputTokens: 1 },
    })

    await h.bubbles.waitFor(isSuccessBubble)
    await h.wait(() => h.model.chats().length === 2)
    assert.equal(
      h.model.chatAt(1).messages.some(message =>
        message.role === 'user' && message.content?.some(block => block.text === 'second')),
      true,
    )

    await h.bubbles.waitFor(isIdleMarker)
    assert.equal(h.bubbles.countOf(isSuccessBubble), 1)
    // first closed by the idle marker, second by its steer-ok terminal.
    assert.equal(h.user.count, 0)
    assert.equal(h.user.clamped, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('a finished background job wakes the idle agent with an auto-wake marker', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    // timeoutMs moves the command to a background job, but the tool RESULT
    // still comes back to the model: run 1 has two steps (background it,
    // acknowledge), ends idle; ~1s later the job finishes, DSH wakes the
    // agent (tool-jobs source) and run 2 needs its own script entry.
    h.model.chat(
      toolCall('bash', { command: 'sleep 1', description: 'Background job', timeoutMs: 100 }, { id: 'call-bg' }),
      text('awake-done'),
      text('job-done'),
    )

    await h.say('go')
    await h.bubbles.waitFor(t => t.includes('moved to background job'))
    await h.bubbles.waitFor(t => t.includes('awake-done'))
    await h.bubbles.waitFor(isIdleMarker)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1) // run 1 settled

    await h.bubbles.waitFor(isAutoWake, { timeoutMs: 20_000 })
    await h.bubbles.waitFor(t => t.includes('job-done'))
    await h.wait(() => h.bubbles.countOf(isIdleMarker) === 2)

    assert.equal(h.bubbles.countOf(isAutoWake), 1)
    assert.equal(h.bubbles.has(includes('[任务]')), true) // the tool-jobs N block
    // The say cell was closed by run 1's idle marker; the auto-wake cell by
    // run 2's idle marker — the §1.2 ledger balances without clamping.
    assert.equal(h.user.count, 0)
    assert.equal(h.user.clamped, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('a mid-stream model error leaves an attempt bubble with the header, then one turn-end notice', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    // Half a text, then a stream error; a second entry covers a possible retry.
    h.model.chat(
      { parts: [text('half-')], finish: 'error', error: { message: 'boom', code: 'invalid_request_error' } },
      text('recovered'),
    )

    await h.say('go')
    const attempt = await h.bubbles.waitFor(includes(ATTEMPT_HEADER))
    assert.equal(attempt.split('\n')[0], ATTEMPT_HEADER)

    // The attempt keeps the visible prefix; the run settles into idle either
    // way (no retry: turn error; retry: the 'recovered' entry finishes it).
    assert.equal(h.bubbles.has(includes('half-')), true)
    await h.bubbles.waitFor(isIdleMarker)
    // invalid_request_error 默认不重试：回合以 error 结束，有一条回合结束提示。
    assert.equal(h.bubbles.countOf(includes(TURN_UNKNOWN_PREFIX)), 1)
    assert.equal(h.user.status, 'idle')
    assert.equal(h.user.count, 0)
  } finally {
    await h.close()
  }
})
