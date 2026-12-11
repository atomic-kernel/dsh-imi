// P0 smoke: the real DSH core boots in this process, the manual backend
// starts, and the harness can be closed cleanly.

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from './harness.mjs'

test('in-process DSH + manual backend boot and shutdown', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0 })
  try {
    assert.equal(typeof h.input, 'function')
    assert.equal(typeof h.onBubble, 'function')
    assert.equal(typeof h.model.onRequest, 'function')
    assert.equal(Array.isArray(h.model.requests), true)
  } finally {
    await h.close()
  }
})
