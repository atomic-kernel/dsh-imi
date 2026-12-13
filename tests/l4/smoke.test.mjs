// P0 smoke: the real DSH core boots in this process, the manual backend
// starts, the lib layer is wired, and the harness can be closed cleanly.

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from './lib/index.mjs'

test('in-process DSH + manual backend boot and shutdown', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0 })
  try {
    assert.equal(typeof h.input, 'function')
    assert.equal(typeof h.say, 'function')
    assert.equal(typeof h.onBubble, 'function')
    assert.equal(typeof h.setSendHandler, 'function')
    assert.equal(typeof h.bubbles.waitFor, 'function')
    assert.equal(typeof h.model.chat, 'function')
    assert.equal(typeof h.model.chatAt, 'function')
    assert.equal(typeof h.model.pending, 'function')
    assert.equal(Array.isArray(h.model.requests), true)
    assert.equal(h.user.status, 'unknown')
    assert.equal(h.bubbles.count, 0)
  } finally {
    await h.close()
  }
})

test('a second harness may start only after the previous one closed', { timeout: 45_000 }, async () => {
  const first = await startHarness({ toolSettleDelayMs: 0 })
  try {
    await assert.rejects(startHarness({ toolSettleDelayMs: 0 }), /one active harness per process/u)
  } finally {
    await first.close()
  }

  // Sequential cycles are fine and start from a clean model-controller state.
  const second = await startHarness({ toolSettleDelayMs: 0 })
  try {
    assert.equal(second.model.requests.length, 0)
  } finally {
    await second.close()
  }
})
