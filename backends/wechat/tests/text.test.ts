import assert from 'node:assert/strict'
import test from 'node:test'

import {
  escapeAngleBrackets,
  extractBody,
  idString,
  isRecord,
  isWindowCommand,
  quoteBlock,
} from '../src/text.js'

test('text: idString and isRecord normalize platform values', () => {
  assert.equal(idString(' u1 '), 'u1')
  assert.equal(idString('   '), null)
  assert.equal(idString(12345), '12345')
  assert.equal(idString(Number.NaN), null)
  assert.equal(idString(null), null)
  assert.equal(idString(undefined), null)
  assert.equal(isRecord({}), true)
  assert.equal(isRecord([]), false)
  assert.equal(isRecord(null), false)
  assert.equal(isRecord('x'), false)
})

test('text: extractBody takes every text item, then the voice transcript, else nothing', () => {
  assert.equal(extractBody({ item_list: [{ type: 1, text_item: { text: '你好' } }] }), '你好')
  assert.equal(extractBody({ item_list: [
    { type: 1, text_item: { text: '第一段' } },
    { type: 2, image_item: { media: {} } },
    { type: 1, text_item: { text: '第二段' } },
  ] }), '第一段\n第二段')
  assert.equal(extractBody({ item_list: [{ type: 2, image_item: {} }, { type: 1, text_item: { text: '看图' } }] }), '看图')
  assert.equal(extractBody({ item_list: [{ type: 3, voice_item: { text: '语音转写' } }] }), '语音转写')
  assert.equal(extractBody({ item_list: [
    { type: 3, voice_item: { text: '' } },
    { type: 3, voice_item: { text: '第二段语音' } },
  ] }), '第二段语音')
  assert.equal(extractBody({ item_list: [{ type: 2, image_item: {} }] }), '')
  assert.equal(extractBody({ item_list: [{ type: 4, file_item: { file_name: 'a.txt' } }] }), '')
  assert.equal(extractBody({ item_list: [{ type: 3, voice_item: { text: '   ' } }] }), '')
  assert.equal(extractBody({ item_list: [{ type: 1, text_item: { text: '  \n' } }] }), '')
  assert.equal(extractBody({}), '')
  assert.equal(extractBody({ item_list: 'nope' }), '')
  assert.equal(extractBody(null), '')
})

test('text: quoteBlock prefixes every line with "> " and ends with one newline', () => {
  const message = { item_list: [{ type: 1, text_item: { text: '正文' }, ref_msg: { message_item: { text_item: { text: '引用\n第二行' } } } }] }
  assert.equal(quoteBlock(message, new Map()), '> 引用\n> 第二行\n')
  assert.equal(`${quoteBlock(message, new Map())}正文`, '> 引用\n> 第二行\n正文')
})

test('text: quote sources fall back from text to voice to title to the sent-text cache', () => {
  const none = new Map<string, string>()
  assert.equal(quoteBlock({ item_list: [{ ref_msg: { message_item: { voice_item: { text: '语音引用' } } } }] }, none), '> 语音引用\n')
  assert.equal(quoteBlock({ item_list: [{ ref_msg: { title: '标题' } }] }, none), '> 标题\n')
  assert.equal(quoteBlock({ item_list: [{ ref_msg: { message_item: { msg_id: 123 } } }] }, none), '')
  assert.equal(quoteBlock({ item_list: [{ ref_msg: { message_item: { msg_id: 123 } } }] }, new Map([['123', 'bot 说的话']])), '> bot 说的话\n')
  assert.equal(quoteBlock({ item_list: [{ ref_msg: { message_item: { msg_id: 'abc' } } }] }, new Map([['abc', 'x']])), '> x\n')
  assert.equal(quoteBlock({ item_list: [{ ref_msg: {} }] }, none), '')
  assert.equal(quoteBlock({ item_list: [{ type: 1, text_item: { text: 'no ref' } }] }, none), '')
  assert.equal(quoteBlock({}, none), '')
})

test('text: quoteBlock normalizes newlines, drops trailing blank lines and keeps inner @', () => {
  const message = { item_list: [{ ref_msg: { message_item: { text_item: { text: 'a\r\nb\r\n\n @bot \n\n' } } } }] }
  assert.equal(quoteBlock(message, new Map()), '> a\n> b\n> \n>  @bot \n')
  assert.equal(quoteBlock({ item_list: [{ ref_msg: { message_item: { text_item: { text: '\n\n' } } } }] }, new Map()), '')
})

test('text: quoteBlock truncates at 1000 code units without splitting a surrogate pair', () => {
  const text = `${'字'.repeat(999)}😀尾巴`
  const block = quoteBlock({ item_list: [{ ref_msg: { message_item: { text_item: { text } } } }] }, new Map())
  const quoted = block.slice(2, -1)
  assert.equal(quoted.endsWith('…'), true)
  assert.ok(quoted.length <= 1000)
  assert.equal(quoted.includes('尾巴'), false)
  assert.equal(/^[\uD800-\uDBFF]$/.test(quoted[quoted.length - 2]!), false)
  assert.equal(quoteBlock({ item_list: [{ ref_msg: { message_item: { text_item: { text: '字'.repeat(1000) } } } }] }, new Map()).includes('…'), false)
})

test('text: /set-window-here is recognized only when it is the whole body', () => {
  assert.equal(isWindowCommand('/set-window-here'), true)
  assert.equal(isWindowCommand('  /set-window-here \n'), true)
  assert.equal(isWindowCommand('/set-window-here now'), false)
  assert.equal(isWindowCommand('/set-window-here\nmore'), false)
  assert.equal(isWindowCommand('/Set-Window-Here'), false)
  assert.equal(isWindowCommand('> /set-window-here'), false)
  assert.equal(isWindowCommand(''), false)
})

test('text: escapeAngleBrackets rewrites only the half-width "<"', () => {
  assert.equal(escapeAngleBrackets('a < b > c &lt; ＜'), 'a ＜ b > c &lt; ＜')
  assert.equal(escapeAngleBrackets('#include <stdio.h>'), '#include ＜stdio.h>')
  assert.equal(escapeAngleBrackets(''), '')
})
