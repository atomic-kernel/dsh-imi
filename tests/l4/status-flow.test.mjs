// L4 black-box: status-flow through the frozen harness API only.
//
// The test observes only bubbles. No event names, no output machine, no
// internal state.

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from './harness.mjs'

function isIdleEvidence(text) {
  return text === '[状态变更] idle' || /^ctx .+ · idle · .+ tps · ttft .+$/mu.test(text)
}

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
        reject(new Error('L4 status-flow wait timed out'))
        return
      }
      setTimeout(tick, intervalMs)
    }
    tick()
  })
}

test('a user run has one idle marker and no auto-wake bubble', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    const bubbles = []
    h.onBubble(text => bubbles.push(text))

    const off = h.model.onRequest(request => {
      if (request.purpose === 'session-title' || request.purpose === 'compaction') {
        request.respond({ parts: [] })
        return
      }
      request.respond({
        parts: [{ type: 'text', text: 'done' }],
        usage: { inputTokens: 1, outputTokens: 1 },
      })
    })

    try {
      await h.input('hello')
      await waitFor(() => bubbles.some(isIdleEvidence))

      assert.equal(bubbles.filter(isIdleEvidence).length, 1)
      assert.equal(bubbles.includes('[状态变更] 模型自动唤醒'), false)
    } finally {
      off()
    }
  } finally {
    await h.close()
  }
})

test('/esc interrupts a run whose model request is still held', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    const bubbles = []
    h.onBubble(text => bubbles.push(text))

    let held
    const off = h.model.onRequest(request => {
      if (request.purpose !== undefined) {
        request.respond({ parts: [] })
        return
      }
      held = request
      // Intentionally do not respond: the turn is now waiting for the model.
    })

    try {
      await h.input('hello')
      await waitFor(() => held !== undefined)

      await h.input('/esc')
      await waitFor(() => bubbles.some(text => text === '[已中断] 当前回合已停止。'))
      await waitFor(() => bubbles.some(isIdleEvidence))
      await waitFor(() => held.signal.aborted)

      assert.equal(held.signal.aborted, true)
    } finally {
      off()
    }
  } finally {
    await h.close()
  }
})
