// L4 black-box: backend send outcome control.
//
// The tester is the backend, so it may fail a logical message exactly like a
// real transport would. The core must emit one fixed failure bubble and keep
// later sends working.

import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness, SEND_FAIL_TEXT, exact, text } from './lib/index.mjs'

test('one failed send adds exactly one fixed failure bubble, then later sends work', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0 })
  try {
    h.model.chat(text('body'))

    let sends = 0
    h.setSendHandler(() => {
      sends += 1
      return sends !== 1
    })

    await h.say('hello')
    await h.bubbles.waitFor(exact(SEND_FAIL_TEXT))

    assert.equal(h.bubbles.countOf(exact(SEND_FAIL_TEXT)), 1)
    assert.equal(sends >= 2, true)
  } finally {
    await h.close()
  }
})
