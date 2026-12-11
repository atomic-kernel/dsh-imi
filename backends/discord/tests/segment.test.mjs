import test from 'node:test'
import assert from 'node:assert/strict'

import { DISCORD_TEXT_MAX, segmentText } from '../src/segment.mjs'

function assertLossless(chunks, input) {
  assert.equal(chunks.join(''), input)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= DISCORD_TEXT_MAX)
    assert.ok(chunk.length > 0)
  }
}

test('segment: empty and short text', () => {
  assert.deepEqual(segmentText(''), [])
  assert.deepEqual(segmentText('hello'), ['hello'])
})

test('segment: long text is split losslessly and every chunk fits', () => {
  const input = 'x'.repeat(9_000)
  const chunks = segmentText(input)
  assert.equal(chunks.length, Math.ceil(9_000 / DISCORD_TEXT_MAX))
  assertLossless(chunks, input)
  assert.equal(chunks[0].length, DISCORD_TEXT_MAX)
})

test('segment: multiline text prefers newline boundaries and keeps footer', () => {
  const input = `${'a'.repeat(2_000)}\nfooter`
  const chunks = segmentText(input)
  assertLossless(chunks, input)
  assert.ok(chunks.at(-1).endsWith('footer'))
  assert.ok(chunks.at(-1).includes('\nfooter'))
})

test('segment: CRLF is never split across chunks', () => {
  const input = `${'a'.repeat(DISCORD_TEXT_MAX - 1)}\r\nb`
  const chunks = segmentText(input)
  assertLossless(chunks, input)
  for (const chunk of chunks) {
    assert.equal(chunk.endsWith('\r') && !chunk.endsWith('\r\n'), false)
    assert.equal(chunk.startsWith('\n'), false)
  }
})

test('segment: surrogate pairs are never split', () => {
  const input = `${'a'.repeat(DISCORD_TEXT_MAX - 1)}😀b`
  const chunks = segmentText(input)
  assertLossless(chunks, input)
  for (const chunk of chunks) {
    assert.equal(chunk.isWellFormed(), true)
  }
})

test('segment: single overlong line falls back to hard cut and progresses', () => {
  const input = 'z'.repeat(4_000)
  const chunks = segmentText(input)
  assertLossless(chunks, input)
  assert.equal(chunks.length, 3)
})

test('segment: invalid max throws', () => {
  assert.throws(() => segmentText('x', 0), /positive integer/)
  assert.throws(() => segmentText('x', 1.5), /positive integer/)
})
