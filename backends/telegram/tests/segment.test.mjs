import test from 'node:test'
import assert from 'node:assert/strict'

import { TELEGRAM_TEXT_MAX, segmentText } from '../src/segment.mjs'

function assertLossless(text, chunks, max = TELEGRAM_TEXT_MAX) {
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= max, `chunk length ${chunk.length} > ${max}`)
  }
  for (const chunk of chunks) {
    assert.equal(chunk.length > 0, true)
    assert.equal(isHighSurrogate(chunk.charCodeAt(chunk.length - 1)), false)
    assert.equal(isLowSurrogate(chunk.charCodeAt(0)), false)
  }
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

test('segment: empty and short texts', () => {
  assert.deepEqual(segmentText(''), [])
  assert.deepEqual(segmentText('hello'), ['hello'])
  assert.deepEqual(segmentText('x'.repeat(TELEGRAM_TEXT_MAX)), ['x'.repeat(TELEGRAM_TEXT_MAX)])
  assert.deepEqual(segmentText('x'.repeat(TELEGRAM_TEXT_MAX + 1)),
    ['x'.repeat(TELEGRAM_TEXT_MAX), 'x'])
})

test('segment: long unbroken line hard-cuts losslessly', () => {
  const text = 'x'.repeat(9_000)
  const chunks = segmentText(text)
  assert.deepEqual(chunks.map((chunk) => chunk.length), [4000, 4000, 1000])
  assertLossless(text, chunks)
})

test('segment: prefers newline boundaries but never drops characters', () => {
  const line = `${'a'.repeat(3900)}\n`
  const text = line.repeat(3)
  const chunks = segmentText(text)
  assertLossless(text, chunks)
  assert.ok(chunks.length >= 3)
  for (const chunk of chunks.slice(0, -1)) {
    assert.ok(chunk.endsWith('\n'), 'non-final chunk should end on a newline')
  }
})

test('segment: footer line stays whole in the last bubble', () => {
  const text = `${'line content\n'.repeat(500)}[footer]`
  const chunks = segmentText(text)
  assertLossless(text, chunks)
  assert.ok(chunks.at(-1).endsWith('[footer]'))
  assert.equal(chunks.slice(0, -1).some((chunk) => chunk.includes('[footer]')), false)
})

test('segment: never splits a surrogate pair', () => {
  const text = `${'a'.repeat(3999)}😀${'b'.repeat(100)}`
  const chunks = segmentText(text)
  assertLossless(text, chunks)
  assert.equal(chunks[0], 'a'.repeat(3999))
  assert.ok(chunks[1].startsWith('😀'))
})

test('segment: never splits CRLF', () => {
  const text = `${'a'.repeat(3999)}\r\n${'b'.repeat(100)}`
  const chunks = segmentText(text)
  assertLossless(text, chunks)
  assert.equal(chunks[0], 'a'.repeat(3999))
  assert.ok(chunks[1].startsWith('\r\n'))
})

test('segment: mixed text is lossless, ordered and bounded', () => {
  let seed = 42
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return seed / 2_147_483_648
  }
  const pieces = ['a', 'b', ' ', '\n', '\r\n', '😀', '中文', 'x'.repeat(50)]
  let text = ''
  while (text.length < 20_000) {
    text += pieces[Math.floor(random() * pieces.length)]
  }
  const chunks = segmentText(text)
  assertLossless(text, chunks)
  assert.ok(chunks.length >= 5)
})

test('segment: invalid max is rejected', () => {
  assert.throws(() => segmentText('x', 0), /positive integer/)
  assert.throws(() => segmentText('x', -1), /positive integer/)
  assert.throws(() => segmentText('x', 1.5), /positive integer/)
  assert.deepEqual(segmentText('abc', 2), ['ab', 'c'])
})
