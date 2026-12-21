// L4 black-box: A/B/C/E block lifecycle and boundaries.
//
// Only the frozen black-box API is used: the test scripts the model side and
// asserts user-visible bubbles. No repository `src/` or DSH internals.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ATTEMPT_HEADER,
  FOOTER_RE,
  footerStatus,
  hasAll,
  includes,
  isIdleMarker,
  reasoning,
  startHarness,
  text,
  toolCall,
  TURN_UNKNOWN_PREFIX,
} from './lib/index.js'

function indexOf(texts: string[], needle: string) {
  const index = texts.findIndex(value => value.includes(needle))
  assert.notEqual(index, -1, `expected a bubble containing ${JSON.stringify(needle)}`)
  return index
}

test('A absorbs a same-step tool call/result within the settle window', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 500, outputIntervalSec: 0 })
  try {
    h.model.chat(
      {
        parts: [
          text('before'),
          toolCall('bash', { command: 'printf absorbed-ok', description: 'Fast absorbed tool' }, { id: 'abs-1' }),
        ],
      },
      { parts: [text('after')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('after'))

    // Flush order: A goes out before the awaited tail, so the bubble exists.
    const first = h.bubbles.find(includes('before'))!
    assert.match(first, FOOTER_RE)
    assert.equal(first.includes('[bash] (printf absorbed-ok)'), true)
    assert.equal(first.includes('absorbed-ok'), true)
    // The tool call was absorbed by A, so there is no separate B/C bubble.
    assert.equal(h.bubbles.countOf(includes('[bash]')), 1)
    assert.equal(h.bubbles.countOf(includes('[工具结果] bash')), 0)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await h.close()
  }
})

test('A window expiry sends the call only, and a late result becomes C', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 500, outputIntervalSec: 0 })
  try {
    h.model.chat(
      {
        parts: [
          text('before-slow'),
          toolCall('bash', { command: 'sleep 1.2; printf slow-ok', description: 'Slow tool' }, { id: 'slow-1' }),
        ],
      },
      { parts: [text('after-slow')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('after-slow'))

    // Flush order: B goes out before the awaited tail, so the bubble exists.
    const callOnly = h.bubbles.find(includes('before-slow'))!
    assert.match(callOnly, FOOTER_RE)
    assert.equal(callOnly.includes('[bash(callId: slow-1)] (sleep 1.2; printf slow-ok)'), true)
    assert.equal(callOnly.includes('[工具结果]'), false)

    const result = h.bubbles.find(includes('[工具结果] bash(callId: slow-1)'))!
    assert.match(result, FOOTER_RE)
    assert.equal(result.includes('slow-ok'), true)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await h.close()
  }
})

test('toolSettleDelayMs=0: each call is B, each late result is C, and calls stay ordered', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      {
        parts: [
          text('before-zero'),
          toolCall('bash', { command: 'printf one', description: 'First call' }, { id: 'zero-1' }),
          toolCall('bash', { command: 'printf two', description: 'Second call' }, { id: 'zero-2' }),
        ],
      },
      { parts: [text('after-zero')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('after-zero'))

    const texts = h.bubbles.texts
    const callOne = indexOf(texts, '[bash(callId: zero-1)] (printf one)')
    const resultOne = indexOf(texts, '[工具结果] bash(callId: zero-1)\none')
    const callTwo = indexOf(texts, '[bash(callId: zero-2)] (printf two)')
    const resultTwo = indexOf(texts, '[工具结果] bash(callId: zero-2)\ntwo')
    assert.ok(callOne < resultOne, 'first call appears before its result')
    assert.ok(resultOne < callTwo, 'first result appears before the second call')
    assert.ok(callTwo < resultTwo, 'second call appears before its result')

    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    for (const bubble of texts) {
      if (bubble.includes('before-zero') || bubble.includes('after-zero')) {
        assert.match(bubble, FOOTER_RE)
      }
    }
  } finally {
    await h.close()
  }
})

test('/show-tools hides the call, and the result is hidden with it', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    await h.input('/show-tools nomatch 1')
    await h.bubbles.waitFor(includes('工具调用过滤：/nomatch/'))

    h.model.chat(
      toolCall('bash', { command: 'printf hidden-tool', description: 'Hidden tool' }, { id: 'hidden-1' }),
      { parts: [text('visible-after-hidden')] },
    )

    await h.say('go')
    const done = await h.bubbles.waitFor(includes('visible-after-hidden'))
    assert.match(done, FOOTER_RE)
    assert.equal(h.bubbles.has(includes('[bash]')), false)
    assert.equal(h.bubbles.has(includes('[工具结果] bash')), false)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await h.close()
  }
})

test('/show-tools-result hides only the result, leaving the call header', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    await h.input('/show-tools-result nomatch 3')
    await h.bubbles.waitFor(includes('工具结果过滤：/nomatch/'))

    h.model.chat(
      toolCall('bash', { command: 'printf visible-result', description: 'Visible call' }, { id: 'res-1' }),
      { parts: [text('visible-after-result-filter')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('visible-after-result-filter'))

    // B 在结果到达前就已关闭，所以调用头带 callId；被过滤的结果不发出。
    assert.equal(h.bubbles.has(includes('[bash(callId: res-1)] (printf visible-result)')), true)
    assert.equal(h.bubbles.has(includes('[工具结果] bash')), false)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await h.close()
  }
})

test('an empty attempt renders the non-complete header and exactly one turn-end notice', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat({
      parts: [],
      finish: 'error',
      error: { message: 'empty-boom', code: 'invalid_request_error' },
    })

    await h.say('go')
    const attempt = await h.bubbles.waitFor(includes(ATTEMPT_HEADER))
    assert.equal(attempt.split('\n')[0], ATTEMPT_HEADER)
    assert.match(attempt, FOOTER_RE)
    assert.equal(footerStatus(attempt), 'running')
    assert.equal(attempt.includes('[尝试]'), false)

    assert.equal(h.bubbles.countOf(includes(TURN_UNKNOWN_PREFIX)), 1)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await h.close()
  }
})

test('an attempt with a visible prefix keeps the header and the prefix, and one turn-end notice', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat({
      parts: [text('half-prefix')],
      finish: 'error',
      error: { message: 'prefix-boom', code: 'invalid_request_error' },
    })

    await h.say('go')
    const attempt = await h.bubbles.waitFor(includes(ATTEMPT_HEADER))
    assert.equal(attempt.split('\n')[0], ATTEMPT_HEADER)
    assert.equal(attempt.includes('half-prefix'), true)
    assert.match(attempt, FOOTER_RE)

    assert.equal(h.bubbles.countOf(includes(TURN_UNKNOWN_PREFIX)), 1)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await h.close()
  }
})

test('A display order is thinking, then text blocks, then absorbed tool segments', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 500, outputIntervalSec: 0 })
  try {
    await h.input('/show-thinking on 3')
    await h.bubbles.waitFor(includes('思考：on'))

    h.model.chat(
      {
        parts: [
          reasoning('think-visible'),
          text('text-A'),
          text('text-B'),
          toolCall('bash', { command: 'printf tool-visible', description: 'Visible tool' }, { id: 'order-1' }),
        ],
      },
      { parts: [text('after-order')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('after-order'))

    const first = h.bubbles.find(hasAll('think-visible', 'text-A', 'text-B', 'tool-visible'))
    assert.ok(first, 'A should contain thinking, both text blocks, and the tool result')
    const thinkAt = first.indexOf('[思考（共1行）]')
    const textAAt = first.indexOf('text-A')
    const textBAt = first.indexOf('text-B')
    const toolAt = first.indexOf('[bash] (printf tool-visible)')
    assert.ok(thinkAt !== -1 && textAAt !== -1 && textBAt !== -1 && toolAt !== -1)
    assert.ok(thinkAt < textAAt)
    assert.ok(textAAt < textBAt)
    assert.ok(textBAt < toolAt)
    assert.match(first, FOOTER_RE)
  } finally {
    await h.close()
  }
})
