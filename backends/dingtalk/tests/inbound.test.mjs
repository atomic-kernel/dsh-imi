import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildQuote,
  normalizeExpiry,
  normalizeInbound,
  normalizeRepliedContent,
  stripLeadingMention,
} from '../src/inbound.mjs'

const WEBHOOK = 'https://oapi.dingtalk.com/robot/send?session=ticket-1'

function message(overrides = {}) {
  return {
    msgId: 'msg-1',
    conversationType: '1',
    conversationId: 'conv-1',
    msgtype: 'text',
    senderStaffId: 'staff-1',
    senderId: 'user-1',
    chatbotUserId: 'bot-1',
    sessionWebhook: WEBHOOK,
    sessionWebhookExpiredTime: 2_000_000,
    text: { content: 'hello' },
    ...overrides,
  }
}

function replyMessage(content, extra = {}) {
  return message({
    text: {
      content: 'current body',
      isReplyMsg: true,
      repliedMsg: { msgType: 'text', content, ...extra },
    },
  })
}

test('inbound: private text is accepted and normalized', () => {
  const inbound = normalizeInbound(message())
  assert.ok(inbound)
  assert.equal(inbound.msgId, 'msg-1')
  assert.equal(inbound.conversationType, 'direct')
  assert.equal(inbound.conversationId, 'conv-1')
  assert.equal(inbound.senderId, 'staff-1')
  assert.equal(inbound.body, 'hello')
  assert.equal(inbound.text, 'hello')
  assert.equal(inbound.sessionWebhook, WEBHOOK)
  assert.equal(inbound.webhookExpiresAt, 2_000_000)
})

test('inbound: conversationType may be a number', () => {
  assert.equal(normalizeInbound(message({ conversationType: 1 })).conversationType, 'direct')
  assert.equal(normalizeInbound(message({ conversationType: 2, isInAtList: true }))
    ?.conversationType, 'group')
})

test('inbound: groups require isInAtList === true', () => {
  assert.equal(normalizeInbound(message({ conversationType: '2' })), null)
  assert.equal(normalizeInbound(message({ conversationType: '2', isInAtList: false })), null)
  const inbound = normalizeInbound(message({ conversationType: '2', isInAtList: true }))
  assert.equal(inbound.conversationType, 'group')
})

test('inbound: non-text, empty body, self and missing identifiers are rejected', () => {
  assert.equal(normalizeInbound(message({ msgtype: 'picture' })), null)
  assert.equal(normalizeInbound(message({ msgtype: 'richText' })), null)
  assert.equal(normalizeInbound(message({ text: { content: '   ' } })), null)
  assert.equal(normalizeInbound(message({ text: {} })), null)
  assert.equal(normalizeInbound(message({ chatbotUserId: 'staff-1' })), null)
  assert.equal(normalizeInbound(message({ msgId: '' })), null)
  assert.equal(normalizeInbound(message({ senderStaffId: '', senderId: '' })), null)
  assert.equal(normalizeInbound(null), null)
  assert.deepEqual(normalizeInbound([message()]), null)
})

test('inbound: senderStaffId wins and senderId is the fallback', () => {
  assert.equal(normalizeInbound(message()).senderId, 'staff-1')
  assert.equal(normalizeInbound(message({ senderStaffId: undefined })).senderId, 'user-1')
  assert.equal(normalizeInbound(message({ senderStaffId: '   ' })).senderId, 'user-1')
})

test('inbound: only one leading group mention is stripped; middle mentions stay', () => {
  assert.equal(stripLeadingMention('@机器人 你好'), '你好')
  assert.equal(stripLeadingMention('@a @b hi'), '@b hi')
  assert.equal(stripLeadingMention('hi @bot'), 'hi @bot')
  assert.equal(stripLeadingMention('@bot'), '')
  assert.equal(stripLeadingMention(''), '')

  const inbound = normalizeInbound(message({
    conversationType: '2',
    isInAtList: true,
    text: { content: '@机器人 你好' },
  }))
  assert.equal(inbound.text, '你好')

  const middle = normalizeInbound(message({
    conversationType: '2',
    isInAtList: true,
    text: { content: '你好 @机器人' },
  }))
  assert.equal(middle.text, '你好 @机器人')
})

test('inbound: DM does not strip literal @ mentions', () => {
  const inbound = normalizeInbound(message({ text: { content: '@someone hi' } }))
  assert.equal(inbound.text, '@someone hi')
})

test('inbound: body is trimmed/mention-stripped before quote assembly; conversationId is normalized', () => {
  const direct = normalizeInbound(message({ text: { content: '  /set-window-here  ' } }))
  assert.equal(direct.body, '/set-window-here')

  const group = normalizeInbound(message({
    conversationType: '2',
    isInAtList: true,
    text: { content: '@机器人   /set-window-here  ' },
  }))
  assert.equal(group.body, '/set-window-here')
  assert.equal(group.text, '/set-window-here')

  const quoted = normalizeInbound(replyMessage({ text: 'quoted body' }))
  assert.equal(quoted.body, 'current body')
  assert.equal(quoted.text, '> quoted body\ncurrent body')

  assert.equal(normalizeInbound(message({ conversationId: '  ' })).conversationId, null)
})

test('inbound: expiry accepts numbers and numeric strings, invalid is unknown', () => {
  assert.equal(normalizeExpiry(1234), 1234)
  assert.equal(normalizeExpiry('1234'), 1234)
  assert.equal(normalizeExpiry(' 1234 '), 1234)
  assert.equal(normalizeExpiry(undefined), null)
  assert.equal(normalizeExpiry(''), null)
  assert.equal(normalizeExpiry('soon'), null)
  assert.equal(normalizeExpiry(Number.NaN), null)
  assert.equal(normalizeInbound(message({ sessionWebhookExpiredTime: '2000000' })).webhookExpiresAt, 2_000_000)
})

test('inbound: object repliedMsg content is rendered as a quote block', () => {
  const inbound = normalizeInbound(replyMessage({ text: 'quoted body' }))
  assert.equal(inbound.text, '> quoted body\ncurrent body')
})

test('inbound: JSON-string repliedMsg content is parsed, not echoed as JSON', () => {
  const inbound = normalizeInbound(replyMessage(JSON.stringify({ text: 'quoted body' })))
  assert.equal(inbound.text, '> quoted body\ncurrent body')
  assert.ok(!inbound.text.includes('{'))
})

test('inbound: JSON-string richText is parsed and its text entries extracted', () => {
  const content = JSON.stringify({
    richText: [
      { text: 'first' },
      { type: 'text', content: 'second' },
      { type: 'picture', content: 'ignored' },
    ],
  })
  const inbound = normalizeInbound(replyMessage(content, { msgType: 'richText' }))
  assert.equal(inbound.text, '> first\n> second\ncurrent body')
})

test('inbound: object richText entries are extracted', () => {
  const inbound = normalizeInbound(replyMessage({
    richText: [{ text: { content: 'nested' } }, { text: 'plain' }],
  }, { msgType: 'richText' }))
  assert.equal(inbound.text, '> nested\n> plain\ncurrent body')
})

test('inbound: plain string and summary/title fallbacks', () => {
  assert.equal(normalizeInbound(replyMessage('plain quote')).text, '> plain quote\ncurrent body')
  assert.equal(normalizeInbound(replyMessage({ summary: 'card summary' })).text, '> card summary\ncurrent body')
  assert.equal(normalizeInbound(replyMessage({ title: 'card title' })).text, '> card title\ncurrent body')
})

test('inbound: invalid JSON string falls back to plain text', () => {
  const inbound = normalizeInbound(replyMessage('{bad json'))
  assert.equal(inbound.text, '> {bad json\ncurrent body')
})

test('inbound: attachment-only quote is omitted; body is still delivered', () => {
  const inbound = normalizeInbound(replyMessage({ downloadCode: 'code-1' }))
  assert.equal(inbound.text, 'current body')
})

test('inbound: isReplyMsg must be strictly true', () => {
  const missing = message({
    text: { content: 'current body', repliedMsg: { content: { text: 'quoted' } } },
  })
  assert.equal(normalizeInbound(missing).text, 'current body')

  const falseFlag = message({
    text: {
      content: 'current body',
      isReplyMsg: false,
      repliedMsg: { content: { text: 'quoted' } },
    },
  })
  assert.equal(normalizeInbound(falseFlag).text, 'current body')
})

test('inbound: quote CRLF is normalized and every line gets the > prefix', () => {
  const inbound = normalizeInbound(replyMessage({ text: 'line 1\r\nline 2\n' }))
  assert.equal(inbound.text, '> line 1\n> line 2\ncurrent body')
})

test('inbound: quote is truncated without splitting surrogate pairs', () => {
  const content = `${'a'.repeat(8)}😀${'b'.repeat(20)}`
  const quote = buildQuote(replyMessage(content), { maxChars: 10 })
  assert.ok(quote.endsWith('…\n'))
  const firstLine = quote.split('\n')[0]
  const last = firstLine.charCodeAt(firstLine.length - 2)
  assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'quote must not end with a high surrogate')
})

test('inbound: normalizeRepliedContent handles object/string/JSON/other', () => {
  const object = { text: 'x' }
  assert.deepEqual(normalizeRepliedContent(object), object)
  assert.deepEqual(normalizeRepliedContent(JSON.stringify({ text: 'x' })), { text: 'x' })
  assert.deepEqual(normalizeRepliedContent('plain'), { text: 'plain' })
  assert.equal(normalizeRepliedContent(null), null)
  assert.equal(normalizeRepliedContent(42), null)
})
