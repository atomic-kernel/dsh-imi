import test from 'node:test'
import assert from 'node:assert/strict'
import { WHATSAPP_TEXT_MAX, segmentText } from '../src/segment.mjs'

test('empty and short text', () => {
  assert.deepEqual(segmentText(''), [])
  assert.deepEqual(segmentText('hello'), ['hello'])
  assert.equal(WHATSAPP_TEXT_MAX, 4000)
})

test('boundary and long multi-line text is lossless', () => {
  const exact = 'a'.repeat(4000)
  assert.deepEqual(segmentText(exact), [exact])
  const text = `${'line\n'.repeat(1200)}tail`
  const chunks = segmentText(text)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((chunk) => chunk.length <= 4000))
  assert.equal(chunks.at(-1).endsWith('tail'), true)
})

test('does not split surrogate pairs or CRLF', () => {
  const text = `${'a'.repeat(3999)}😀${'\r\nb'.repeat(10)}`
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) {
    const last = chunk.charCodeAt(chunk.length - 1)
    const first = chunk.charCodeAt(0)
    assert.equal(last >= 0xd800 && last <= 0xdbff, false)
    assert.equal(first >= 0xdc00 && first <= 0xdfff, false)
    assert.equal(chunk.endsWith('\r'), false)
  }
})

test('prefers newlines and keeps footer line intact when it fits', () => {
  const footer = '[footer]'
  const text = `${'x'.repeat(3999)}\n${footer}`
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  assert.equal(chunks.at(-1), footer)
})

test('hard cut always progresses', () => {
  const text = 'z'.repeat(9001)
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((chunk) => chunk.length <= 4000))
})

test('max=1 is rejected; max=2 keeps surrogate pairs and CRLF intact', () => {
  assert.throws(() => segmentText('x', 1), /integer >= 2/)
  assert.throws(() => segmentText('x', 0), /integer >= 2/)
  assert.throws(() => segmentText('x', 1.5), /integer >= 2/)
  assert.deepEqual(segmentText('😀a', 2), ['😀', 'a'])
  assert.deepEqual(segmentText('a😀', 2), ['a', '😀'])
  assert.deepEqual(segmentText('a\r\nb', 2), ['a', '\r\n', 'b'])
})
