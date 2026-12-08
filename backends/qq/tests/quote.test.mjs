import test from 'node:test'
import assert from 'node:assert/strict'

import { assembleInbound, buildQuote } from '../src/quote.mjs'

test('quote: multi-line block uses > on every line and ends before the body', () => {
  const msg = {
    refMsgIdx: 'q-1',
    msgElements: [{ content: '第一行\n第二行' }],
  }
  assert.equal(buildQuote(msg), '> 第一行\n> 第二行\n')
  assert.equal(assembleInbound('正文', msg), '> 第一行\n> 第二行\n正文')
})

test('quote: missing ref, empty text or attachment-only quote is omitted', () => {
  assert.equal(buildQuote({ msgElements: [{ content: 'x' }] }), '')
  assert.equal(buildQuote({ refMsgIdx: 'q', msgElements: [{ content: '   ' }] }), '')
  assert.equal(
    buildQuote({ refMsgIdx: 'q', msgElements: [{ attachments: [{ content_type: 'image/png' }] }] }),
    '',
  )
  assert.equal(buildQuote({ refMsgIdx: 'q', msgElements: [] }), '')
  assert.equal(assembleInbound('only body', { refMsgIdx: 'q' }), 'only body')
})

test('quote: quoted @bot text and tokens are not stripped', () => {
  const msg = {
    refMsgIdx: 'q-1',
    msgElements: [{ content: '@bot 原来的问题 <@!bot-1>' }],
  }
  assert.equal(assembleInbound('answer', msg), '> @bot 原来的问题 <@!bot-1>\nanswer')
})

test('quote: blank lines remain quoted and CRLF is normalised', () => {
  const msg = { refMsgIdx: 'q', msgElements: [{ content: 'a\r\n\r\nb' }] }
  assert.equal(buildQuote(msg), '> a\n> \n> b\n')
})

test('quote: long quotes are truncated per line with > prefixes', () => {
  const msg = { refMsgIdx: 'q', msgElements: [{ content: 'x'.repeat(5000) + '\ntail' }] }
  const quote = buildQuote(msg)
  assert.ok(quote.length <= 2000)
  assert.ok(quote.endsWith('\n'))
  for (const line of quote.split('\n').slice(0, -1)) {
    assert.ok(line.startsWith('> '), `bad quote line: ${line.slice(0, 8)}`)
  }
})
