// L4 black-box: status ledger, idle markers, /esc layers, and /new reset.
//
// The oracle is used only on the steady-state paths the spec guarantees;
// batch/compaction paths are covered by bubble-level assertions elsewhere.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DISCARD_TEXT,
  TURN_ABORTED_TEXT,
  footerStatus,
  hold,
  includes,
  isAutoWake,
  isIdleMarker,
  startHarness,
  startsWith,
  text,
} from './lib/index.mjs'

test('two sequential user runs each close with exactly one idle marker and no auto-wake marker', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('run-one'), text('run-two'))

    await h.say('first')
    await h.bubbles.waitFor(includes('run-one'))
    await h.bubbles.waitFor(isIdleMarker)

    await h.say('second')
    await h.bubbles.waitFor(includes('run-two'))
    await h.wait(() => h.bubbles.countOf(isIdleMarker) === 2)

    assert.equal(h.bubbles.countOf(isIdleMarker), 2)
    assert.equal(h.bubbles.countOf(isAutoWake), 0)
    assert.equal(h.user.count, 0)
    assert.equal(h.user.clamped, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('/esc while idle has no visible action', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    await h.input('/esc')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(h.bubbles.count, 0)
    assert.equal(h.user.status, 'unknown')
  } finally {
    await h.close()
  }
})

test('/esc interrupts a held run without a queued steer: interrupted + idle, no discard bubble', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(hold())
    await h.say('held-run')
    await h.wait(() => h.model.pending().length === 1)
    const held = h.model.pending()[0]

    await h.input('/esc')
    await h.bubbles.waitFor(startsWith(TURN_ABORTED_TEXT))
    await h.bubbles.waitFor(isIdleMarker)
    await h.wait(() => held.signal.aborted)

    assert.equal(h.bubbles.countOf(t => t === DISCARD_TEXT), 0)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(held.signal.aborted, true)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('/status after a run carries the fixed fields and no footer', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('status-run'))
    await h.say('hello')
    await h.bubbles.waitFor(includes('status-run'))
    await h.bubbles.waitFor(isIdleMarker)

    await h.input('/status')
    const status = await h.bubbles.waitFor(t => t.startsWith('session: '), { timeoutMs: 10_000 })
    assert.equal(footerStatus(status), null)
    assert.match(status, /^session: .+/mu)
    assert.match(status, /^cwd: .+/mu)
    assert.match(status, /^model: .+\/.+$/mu)
    assert.match(status, /^effort: .+/mu)
    assert.match(status, /^permission: .+/mu)
    assert.match(status, /^status: (running|idle)$/mu)
    assert.match(status, /^ctx: /mu)
  } finally {
    await h.close()
  }
})

test('/new resets the window: session none + next; the next say creates a new session and a new idle marker', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('old-session-run'), text('new-session-run'))

    await h.say('old')
    await h.bubbles.waitFor(includes('old-session-run'))
    await h.bubbles.waitFor(isIdleMarker)
    const oldSessionId = h.model.chatAt(0).sessionId

    await h.input('/new')
    await h.bubbles.waitFor(includes('已准备新会话'), { timeoutMs: 10_000 })
    await h.input('/status')
    const emptyStatus = await h.bubbles.waitFor(t => t.startsWith('session: none'), { timeoutMs: 10_000 })
    assert.match(emptyStatus, /^next: /mu)
    assert.equal(footerStatus(emptyStatus), null)

    await h.say('new')
    await h.bubbles.waitFor(includes('new-session-run'))
    await h.wait(() => h.bubbles.countOf(isIdleMarker) === 2)

    const newSessionId = h.model.chatAt(1).sessionId
    assert.equal(typeof oldSessionId, 'string')
    assert.equal(typeof newSessionId, 'string')
    assert.notEqual(newSessionId, oldSessionId)
    assert.equal(h.bubbles.countOf(isIdleMarker), 2)
    assert.equal(h.user.count, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})
