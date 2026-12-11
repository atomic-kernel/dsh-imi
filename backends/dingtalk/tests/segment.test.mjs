import test from 'node:test'
import assert from 'node:assert/strict'

import { DINGTALK_TEXT_MAX, segmentText } from '../src/segment.mjs'

function isHigh(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLow(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

function assertSurrogateSafe(chunks) {
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]
    if (chunk.length > 0 && isLow(chunk.charCodeAt(0))) {
      assert.fail(`chunk ${index} starts with a low surrogate`)
    }
    if (chunk.length > 0 && isHigh(chunk.charCodeAt(chunk.length - 1))) {
      assert.fail(`chunk ${index} ends with a high surrogate`)
    }
  }
}

test('segment: empty string yields no chunks', () => {
  assert.deepEqual(segmentText(''), [])
  assert.deepEqual(segmentText(null), ['null'])
})

test('segment: short text is one chunk and exact max is one chunk', () => {
  assert.deepEqual(segmentText('hello'), ['hello'])
  const exact = 'a'.repeat(DINGTALK_TEXT_MAX)
  const chunks = segmentText(exact)
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0], exact)
})

test('segment: long CJK text is lossless and within the limit', () => {
  const input = '钉'.repeat(9001)
  const chunks = segmentText(input)
  assert.ok(chunks.length >= 3)
  for (const chunk of chunks) assert.ok(chunk.length <= DINGTALK_TEXT_MAX)
  assert.equal(chunks.join(''), input)
})

test('segment: does not split a surrogate pair at the boundary', () => {
  const emoji = '😀'
  const input = `${'a'.repeat(3999)}${emoji}${'b'.repeat(100)}`
  const chunks = segmentText(input)
  assert.equal(chunks.join(''), input)
  assert.ok(chunks.every((chunk) => chunk.length <= DINGTALK_TEXT_MAX))
  assertSurrogateSafe(chunks)
})

test('segment: does not split CRLF', () => {
  const input = `${'a'.repeat(3999)}\r\n${'b'.repeat(100)}`
  const chunks = segmentText(input)
  assert.equal(chunks.join(''), input)
  assertSurrogateSafe(chunks)
  for (let index = 0; index < chunks.length - 1; index += 1) {
    assert.ok(!(chunks[index].endsWith('\r') && chunks[index + 1].startsWith('\n')))
  }
})

test('segment: prefers newlines', () => {
  const input = `${'a'.repeat(3900)}\n${'b'.repeat(5000)}`
  const chunks = segmentText(input)
  assert.equal(chunks.join(''), input)
  assert.ok(chunks[0].endsWith('\n'))
})

test('segment: keeps a short final line (footer) intact', () => {
  const input = `${'x'.repeat(3995)}\nfooter`
  const chunks = segmentText(input)
  assert.equal(chunks.join(''), input)
  assert.equal(chunks.at(-1), 'footer')
  assert.ok(chunks.every((chunk) => chunk.length <= DINGTALK_TEXT_MAX))
})

test('segment: a single line longer than max falls back to a hard cut', () => {
  const input = 'y'.repeat(9001)
  const chunks = segmentText(input)
  assert.equal(chunks.join(''), input)
  assert.deepEqual(chunks.map((chunk) => chunk.length), [4000, 4000, 1001])
})

test('segment: invalid max is rejected', () => {
  assert.throws(() => segmentText('x', 0), /positive integer/)
  assert.throws(() => segmentText('x', 1.5), /positive integer/)
})
