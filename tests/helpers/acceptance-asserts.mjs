// User-visible bubble assertions shared by acceptance tests.
// Order is always the send-call order; physical delivery timing is out of scope.

import assert from 'node:assert/strict'

export const FOOTER_RE = /^ctx (.+) · (running|idle) · (.+) tps · ttft (.+)$/u

export function parseBubble(text) {
  const value = String(text ?? '')
  const index = value.lastIndexOf('\n')
  if (index === -1) return { body: value, footer: null, fields: null }
  const last = value.slice(index + 1)
  const match = FOOTER_RE.exec(last)
  if (match === null) return { body: value, footer: null, fields: null }
  return {
    body: value.slice(0, index),
    footer: last,
    fields: {
      ctx: match[1],
      status: match[2],
      tps: match[3],
      ttft: match[4],
    },
  }
}

export function footerFields(text) {
  const parsed = parseBubble(text)
  assert.notEqual(parsed.fields, null, `expected a footer line, got:\n${text}`)
  return parsed.fields
}

export function bodyOf(text) {
  return parseBubble(text).body
}

export function assertFooter(text, expected = {}) {
  const fields = footerFields(text)
  if (expected.status !== undefined) assert.equal(fields.status, expected.status)
  if (expected.ctx !== undefined) assert.equal(fields.ctx, expected.ctx)
  if (expected.tps !== undefined) {
    assert.equal(fields.tps, String(expected.tps).replace(/\s*tps$/u, ''))
  }
  if (expected.ttft !== undefined) {
    assert.equal(fields.ttft, String(expected.ttft).replace(/^ttft\s+/u, ''))
  }
  return fields
}

export function assertNoFooter(text) {
  assert.equal(parseBubble(text).footer, null, `expected no footer, got:\n${text}`)
}

export function assertSendTexts(actual, expected) {
  assert.deepEqual(actual, expected)
}

/** Every expected substring appears in order (not necessarily contiguous). */
export function assertOrder(actualTexts, expectedSubstrings) {
  let cursor = 0
  for (const expected of expectedSubstrings) {
    const index = actualTexts.findIndex((text, i) => i >= cursor && String(text).includes(expected))
    assert.notEqual(index, -1, `missing ordered substring ${JSON.stringify(expected)} in:\n${actualTexts.join('\n---\n')}`)
    cursor = index + 1
  }
}

export function assertBubbleCount(harness, count) {
  assert.equal(harness.texts().length, count, `unexpected send count:\n${harness.texts().join('\n---\n')}`)
}

/** Assert one logical bubble contains the listed body fragments in order. */
export function assertBodyContains(text, fragments) {
  const body = bodyOf(text)
  let cursor = 0
  for (const fragment of fragments) {
    const index = body.indexOf(fragment, cursor)
    assert.notEqual(index, -1, `missing ${JSON.stringify(fragment)} in:\n${body}`)
    cursor = index + fragment.length
  }
}

export function isIdleMarker(text) {
  const parsed = parseBubble(text)
  if (parsed.fields !== null) return parsed.fields.status === 'idle'
  return text === '[状态变更] idle'
}

export function isRunningStateBubble(text) {
  const parsed = parseBubble(text)
  if (parsed.fields !== null) return parsed.fields.status === 'running'
  return text === '[状态变更] 模型自动唤醒' || text === '[插话] 已进入当前回合'
}
