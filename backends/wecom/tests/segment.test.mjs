import test from 'node:test'
import assert from 'node:assert/strict'

import { MAX_REPLY_BYTES, segmentText } from '../src/segment.mjs'

function bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

function assertLossless(text, maxBytes) {
  const chunks = segmentText(text, maxBytes)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0, 'chunk must not be empty')
    assert.ok(bytes(chunk) <= maxBytes, `chunk has ${bytes(chunk)} bytes > ${maxBytes}`)
  }
  return chunks
}

test('segment: empty input and short text produce no empty chunk', () => {
  assert.deepEqual(segmentText(''), [])
  assert.deepEqual(segmentText('hello', 18_000), ['hello'])
  assert.deepEqual(segmentText('a', 4), ['a'])
})

test('segment: multi-line text prefers newlines and stays lossless', () => {
  const text = 'aaaaa\nbbbbb\nccccc\n'
  const chunks = assertLossless(text, 12)
  assert.ok(chunks.length > 1)
  assert.equal(chunks[0], 'aaaaa\nbbbbb\n')
})

test('segment: UTF-8 multibyte and surrogate pairs are never split', () => {
  const text = `${'中文'.repeat(20)}${'😀'.repeat(20)}`
  const chunks = assertLossless(text, 7)
  for (const chunk of chunks) {
    assert.equal(chunk.includes('\uFFFD'), false)
    const first = chunk.charCodeAt(0)
    assert.equal(first >= 0xDC00 && first <= 0xDFFF, false, 'chunk starts with a low surrogate')
    const last = chunk.charCodeAt(chunk.length - 1)
    assert.equal(last >= 0xD800 && last <= 0xDBFF, false, 'chunk ends with a high surrogate')
  }
})

test('segment: CRLF is not split', () => {
  const text = 'line-one\r\nline-two\r\nline-three\r\n'
  const chunks = assertLossless(text, 10)
  for (let index = 0; index < chunks.length - 1; index += 1) {
    assert.equal(chunks[index].endsWith('\r') && chunks[index + 1].startsWith('\n'), false)
  }
})

test('segment: long single line hard-cuts and always advances', () => {
  const text = 'x'.repeat(101)
  const chunks = assertLossless(text, 20)
  assert.deepEqual(chunks.map((chunk) => chunk.length), [20, 20, 20, 20, 20, 1])
})

test('segment: protects the final line when it fits', () => {
  const text = `${'x'.repeat(50)}\nfooter`
  const chunks = assertLossless(text, 20)
  assert.equal(chunks.at(-1), 'footer')
  for (const chunk of chunks.slice(0, -1)) assert.equal(chunk.includes('footer'), false)
})

test('segment: exact boundary, trailing newline and CRLF produce one chunk', () => {
  assert.deepEqual(segmentText('x'.repeat(20), 20), ['x'.repeat(20)])
  assert.deepEqual(segmentText(`${'x'.repeat(19)}\n`, 20), [`${'x'.repeat(19)}\n`])
  assert.deepEqual(segmentText(`${'x'.repeat(18)}\r\n`, 20), [`${'x'.repeat(18)}\r\n`])
})

test('segment: does not trim whitespace', () => {
  const text = '  leading and trailing  \n\n'
  const chunks = assertLossless(text, 8)
  assert.equal(chunks.join(''), text)
})

test('segment: invalid maxBytes', () => {
  for (const value of [0, -1, 3, 1.5, '10']) {
    assert.throws(() => segmentText('abc', value), TypeError)
  }
})

test('segment: large 18000-byte budget smoke', () => {
  const text = 'abc中文😀'.repeat(2_000)
  const chunks = assertLossless(text, MAX_REPLY_BYTES)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.every((chunk) => chunk.length > 0), true)
})
