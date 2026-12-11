import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SLACK_TEXT_MAX,
  sanitizeOutboundText,
  segmentText,
} from '../src/segment.mjs'

test('segment: sanitizes Slack mention and broadcast control tokens', () => {
  assert.equal(sanitizeOutboundText('<@U123> hi'), '@U123 hi')
  assert.equal(sanitizeOutboundText('<@U123|alice> hi'), '@U123 hi')
  assert.equal(sanitizeOutboundText('<!channel>'), '@channel')
  assert.equal(sanitizeOutboundText('<!here|team>'), '@here')
  assert.equal(sanitizeOutboundText('<!everyone>'), '@everyone')
  assert.equal(sanitizeOutboundText('<b> & text'), '<b> & text')
  assert.equal(sanitizeOutboundText(''), '')
})

test('segment: empty and short text', () => {
  assert.deepEqual(segmentText(''), [])
  assert.deepEqual(segmentText('hello'), ['hello'])
  assert.deepEqual(segmentText('x'.repeat(SLACK_TEXT_MAX)), ['x'.repeat(SLACK_TEXT_MAX)])
})

test('segment: hard boundary is lossless and every chunk is within max', () => {
  const text = 'a'.repeat(SLACK_TEXT_MAX) + 'b'
  const chunks = segmentText(text)
  assert.ok(chunks.length >= 2)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) assert.ok(chunk.length <= SLACK_TEXT_MAX)
})

test('segment: prefers line breaks and keeps footer intact', () => {
  const footer = 'footer'
  const text = `${'a'.repeat(3500)}\n${'b'.repeat(1000)}\n${footer}`
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  assert.equal(chunks.at(-1).endsWith(footer), true)
  for (const chunk of chunks) assert.ok(chunk.length <= SLACK_TEXT_MAX)
})

test('segment: CRLF is never split', () => {
  const text = 'a'.repeat(SLACK_TEXT_MAX - 1) + '\r\nb'
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) {
    assert.equal(chunk.endsWith('\r'), false)
    assert.equal(chunk.startsWith('\n'), false)
  }
})

test('segment: surrogate pairs are never split', () => {
  const text = 'a'.repeat(SLACK_TEXT_MAX - 1) + '😀b'
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) {
    const last = chunk.charCodeAt(chunk.length - 1)
    assert.equal(last >= 0xd800 && last <= 0xdbff, false)
  }
})

test('segment: single long line makes progress', () => {
  const text = 'z'.repeat(10_000)
  const chunks = segmentText(text, 4000)
  assert.equal(chunks.join(''), text)
  assert.equal(chunks.length, 3)
  assert.equal(chunks[0].length, 4000)
})

test('segment: invalid max throws', () => {
  for (const max of [0, -1, 1.5, '4000']) {
    assert.throws(() => segmentText('x', max), /max must be a positive integer/)
  }
})
