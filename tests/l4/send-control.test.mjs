// L4 black-box: backend send outcome control.
//
// The tester is the backend, so it may fail a logical message exactly like a
// real transport would. The core must emit one fixed failure bubble and keep
// later sends working.

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from './harness.mjs'

const FAIL_TEXT = '[发送失败] 消息未送达。'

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
        reject(new Error('L4 send-control wait timed out'))
        return
      }
      setTimeout(tick, intervalMs)
    }
    tick()
  })
}

test('one failed send adds exactly one fixed failure bubble, then later sends work', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0 })
  try {
    const bubbles = []
    h.onBubble(text => bubbles.push(text))

    let sends = 0
    h.setSendHandler(() => {
      sends += 1
      return sends !== 1
    })

    h.model.onRequest(request => {
      if (request.purpose !== undefined) {
        request.respond({ parts: [] })
        return
      }
      request.respond({ parts: [{ type: 'text', text: 'body' }] })
    })

    await h.input('hello')
    await waitFor(() => bubbles.includes(FAIL_TEXT))

    assert.equal(bubbles.filter(text => text === FAIL_TEXT).length, 1)
    assert.equal(sends >= 2, true)
  } finally {
    await h.close()
  }
})
