import test from 'node:test'
import assert from 'node:assert/strict'

import { FEISHU_TEXT_MAX, segmentText } from '../src/segment.mjs'

const LIMIT = 9000

test('segment: limit is 9000 and short text is one bubble', () => {
  assert.equal(FEISHU_TEXT_MAX, LIMIT)
  assert.deepEqual(segmentText(''), [])
  assert.deepEqual(segmentText('hello'), ['hello'])
  const exact = 'a'.repeat(LIMIT)
  assert.deepEqual(segmentText(exact), [exact])
})

test('segment: over-limit text is lossless and every chunk is in range', () => {
  const text = 'a'.repeat(LIMIT + 1)
  const chunks = segmentText(text)
  assert.equal(chunks.length, 2)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((chunk) => chunk.length > 0 && chunk.length <= LIMIT))
})

test('segment: prefers newline cuts and keeps the final footer line intact', () => {
  const footer = 'ctx 1k/64k (2%) · idle · 1 tps'
  const text = 'x'.repeat(8980) + '\n' + footer
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((chunk) => chunk.length <= LIMIT))
  assert.equal(chunks.at(-1), footer)

  const longFooter = 'x'.repeat(2000) + '\n' + 'f'.repeat(8000)
  const pieces = segmentText(longFooter)
  assert.equal(pieces.join(''), longFooter)
  assert.equal(pieces.at(-1), 'f'.repeat(8000))
})

test('segment: a very long single line falls back to hard cuts', () => {
  const text = 'z'.repeat(LIMIT * 3 + 17)
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.slice(0, -1).every((chunk) => chunk.length === LIMIT))
  assert.equal(chunks.at(-1).length, 17)
})

test('segment: surrogate pairs are never split', () => {
  const text = 'a'.repeat(LIMIT - 1) + '😀' + 'b'.repeat(10)
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  assert.ok(!chunks.some((chunk) => /[\uD800-\uDBFF]$/.test(chunk)))
  assert.ok(!chunks.some((chunk) => /^[\uDC00-\uDFFF]/.test(chunk)))
})

test('segment: CRLF is never split', () => {
  const text = 'abcd\r\nefgh\r\nijkl'
  const chunks = segmentText(text, 5)
  assert.equal(chunks.join(''), text)
  assert.ok(!chunks.some((chunk) => chunk.endsWith('\r')))
  assert.ok(!chunks.some((chunk) => chunk.startsWith('\n')))
})

test('segment: lossless across representative lengths', () => {
  const samples = ['a', '\n', '\r\n', 'a\n', '\na', 'a'.repeat(LIMIT), 'a'.repeat(LIMIT + 1)]
  for (const text of samples) {
    const chunks = segmentText(text)
    assert.equal(chunks.join(''), text, `sample length ${text.length}`)
    assert.ok(chunks.every((chunk) => chunk.length <= LIMIT))
  }
  for (let length = 0; length < 300; length += 7) {
    const text = `${'x'.repeat(length)}\n${'y'.repeat(length % 17)}`
    assert.equal(segmentText(text).join(''), text)
  }
  assert.throws(() => segmentText('x', 0), /positive integer/)
})
