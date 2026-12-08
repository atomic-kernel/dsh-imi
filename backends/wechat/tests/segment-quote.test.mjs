import test from 'node:test'
import assert from 'node:assert/strict'
import { segmentText, WECHAT_TEXT_MAX } from '../src/segment.mjs'
import {
  assembleInbound,
  buildQuote,
  extractQuoteText,
  findRefMsg,
} from '../src/quote.mjs'

test('segment: empty and <=1800 are one lossless bubble', () => {
  assert.deepEqual(segmentText(''), [])
  assert.deepEqual(segmentText('a'.repeat(WECHAT_TEXT_MAX)), ['a'.repeat(WECHAT_TEXT_MAX)])
  assert.deepEqual(segmentText('hello\nworld'), ['hello\nworld'])
})

test('segment: >1800 is lossless, bounded and newline-preferred', () => {
  const text = `${'a'.repeat(1700)}\n${'b'.repeat(500)}`
  const chunks = segmentText(text)
  assert.ok(chunks.length >= 2)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((chunk) => chunk.length > 0 && chunk.length <= WECHAT_TEXT_MAX))
  assert.equal(chunks[0], `${'a'.repeat(1700)}\n`)
})

test('segment: final footer line stays intact when it fits', () => {
  const footer = 'ctx 1k/64k (2%) · idle · 1 tps · ttft 0.1s'
  const text = `${'x'.repeat(1790)}\n${footer}`
  const chunks = segmentText(text)
  assert.equal(chunks.join(''), text)
  assert.equal(chunks.at(-1), footer)
  assert.ok(chunks.every((chunk) => chunk.length <= WECHAT_TEXT_MAX))
})

test('segment: surrogate pairs and CRLF are never split', () => {
  const surrogate = `${'x'.repeat(1799)}😀${'y'.repeat(10)}`
  const surrogateChunks = segmentText(surrogate)
  assert.equal(surrogateChunks.join(''), surrogate)
  assert.ok(!surrogateChunks.some((chunk) => /[\uD800-\uDBFF]$/.test(chunk)))

  const crlf = `${'a'.repeat(1799)}\r\n${'b'.repeat(10)}`
  const crlfChunks = segmentText(crlf)
  assert.equal(crlfChunks.join(''), crlf)
  for (let i = 0; i < crlfChunks.length - 1; i += 1) {
    assert.equal(crlfChunks[i].endsWith('\r') && crlfChunks[i + 1].startsWith('\n'), false)
  }
})

test('quote: text item, voice transcript, then title', () => {
  assert.equal(
    extractQuoteText({ message_item: { text_item: { text: '@bot 原问题' } } }),
    '@bot 原问题',
  )
  assert.equal(
    extractQuoteText({
      message_item: { text_item: { text: '   ' }, voice_item: { text: '语音转写' } },
      title: '标题',
    }),
    '语音转写',
  )
  assert.equal(extractQuoteText({ title: '只有标题' }), '只有标题')
  assert.equal(extractQuoteText({ message_item: { type: 8 } }), '')
  assert.equal(extractQuoteText(null), '')
})

test('quote: every line is prefixed, blank lines included, @ preserved', () => {
  const ref = { message_item: { text_item: { text: '一行\n\n@bot 三行' } } }
  assert.equal(buildQuote(ref), '> 一行\n> \n> @bot 三行\n')
  assert.equal(
    assembleInbound('正文', ref),
    '> 一行\n> \n> @bot 三行\n正文',
  )
  assert.equal(assembleInbound('正文', null), '正文')
  assert.equal(assembleInbound('正文', { message_item: { type: 8 } }), '正文')
})

test('quote: truncation keeps the block shape', () => {
  const ref = { message_item: { text_item: { text: 'x'.repeat(600) } } }
  const quote = buildQuote(ref, { maxChars: 100 })
  assert.ok(quote.length <= 104)
  assert.ok(quote.split('\n').filter(Boolean).every((line) => line.startsWith('> ')))
  assert.ok(quote.endsWith('…\n'))
})

test('quote: ref_msg is found in item_list, top-level also tolerated', () => {
  const ref = { message_item: { text_item: { text: '引用' } } }
  assert.equal(findRefMsg({ item_list: [{ type: 2 }, { type: 1, ref_msg: ref }] }), ref)
  assert.equal(findRefMsg({ ref_msg: ref }), ref)
  assert.equal(findRefMsg({ item_list: [{ type: 1 }] }), null)
  assert.equal(findRefMsg(null), null)
})
