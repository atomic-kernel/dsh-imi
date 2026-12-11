// L4: what "concurrent" means at the core input boundary.
//
// A backend may call imi_core_input() again while a model request is pending.
// dsh-imi serializes input handling (FIFO), and one main agent has at most one
// active model request; the second input becomes steer/followup for the next
// step. This is production behavior, not a harness limitation.

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from './harness.mjs'

function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      let matched = false
      try {
        matched = predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (matched) {
        resolve()
        return
      }
      if (Date.now() >= deadline) {
        reject(new Error('L4 concurrency wait timed out'))
        return
      }
      setTimeout(tick, intervalMs)
    }
    tick()
  })
}

function chatRequests(h) {
  return h.model.requests.filter(request => request.purpose === undefined)
}

test('a second input while the model is pending is queued, not a parallel chat request', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    const requests = []
    const off = h.model.onRequest(request => {
      if (request.purpose !== undefined) {
        request.respond({ parts: [] })
        return
      }
      requests.push(request)
    })

    try {
      // Two backend calls are issued before either completes, exactly like a
      // real event loop delivering two user bubbles back to back.
      const firstCall = h.input('first')
      const secondCall = h.input('second')
      await Promise.all([firstCall, secondCall])
      await waitFor(() => chatRequests(h).length === 1)

      // Same as a real backend receiving a second user bubble while the first
      // model call is still pending.
      await new Promise(resolve => setTimeout(resolve, 300))
      assert.equal(chatRequests(h).length, 1)

      const first = chatRequests(h)[0]
      first.respond({ parts: [{ type: 'text', text: 'first-done' }] })

      await waitFor(() => chatRequests(h).length === 2)
      const second = chatRequests(h)[1]
      assert.equal(JSON.stringify(second.messages).includes('second'), true)

      second.respond({ parts: [{ type: 'text', text: 'second-done' }] })
      await waitFor(() => h.model.requests.length >= 2)
      assert.equal(chatRequests(h).length, 2)
    } finally {
      off()
    }
  } finally {
    await h.close()
  }
})
