// L4: what "concurrent" means at the core input boundary.
//
// A backend may call imi_core_input() again while a model request is pending.
// dsh-imi serializes input handling (FIFO), and one main agent has at most one
// active model request; the second input becomes steer/followup for the next
// step. This is production behavior, not a harness limitation.

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness, hold, includesText, text } from './lib/index.mjs'

test('a second input while the model is pending is queued, not a parallel chat request', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    // All chat requests are held: the test answers them by hand.
    h.model.chatDefault(hold())

    // Two backend calls are issued before either completes, exactly like a
    // real event loop delivering two user bubbles back to back.
    await Promise.all([h.input('first'), h.input('second')])
    await h.wait(() => h.model.chats().length === 1)

    // Same as a real backend receiving a second user bubble while the first
    // model call is still pending.
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(h.model.chats().length, 1)

    h.model.chatAt(0).respond({ parts: [{ type: 'text', text: 'first-done' }] })
    await h.wait(() => h.model.chats().length === 2)

    const second = h.model.chatAt(1)
    assert.equal(includesText(second, 'second'), true)
    second.respond({ parts: [{ type: 'text', text: 'second-done' }] })

    await h.wait(() => h.model.chats().length === 2 && h.model.pending().length === 0)
  } finally {
    await h.close()
  }
})
