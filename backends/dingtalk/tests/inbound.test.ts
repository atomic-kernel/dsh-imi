import assert from 'node:assert/strict'
import test from 'node:test'

import { parseInbound } from '../src/inbound.js'
import { QUOTE_MAX, stripBotMention } from '../src/inbound.js'
import { groupPayload, OTHER_WEBHOOK, payload, WEBHOOK } from './helpers.js'

test('a private text message becomes one inbound with the raw webhook and expiry', () => {
  const inbound = parseInbound(payload({ content: '  你好  ', sessionWebhook: OTHER_WEBHOOK, expiresAt: 1_700_000_000_000 }))
  assert.ok(inbound !== null)
  assert.equal(inbound.conversationId, 'cid_dm')
  assert.equal(inbound.senderId, 'staff_1')
  assert.equal(inbound.body, '你好')
  assert.equal(inbound.quote, '')
  assert.equal(inbound.webhook, OTHER_WEBHOOK)
  assert.equal(inbound.expiresAt, 1_700_000_000_000)
})

test('group messages need isInAtList === true; conversationType may be a string or a number', () => {
  assert.ok(parseInbound(payload({ conversationType: '2', isInAtList: true })) !== null)
  assert.ok(parseInbound(payload({ conversationType: 2, isInAtList: true })) !== null)
  assert.equal(parseInbound(payload({ conversationType: '2', isInAtList: false })), null)
  assert.equal(parseInbound(payload({ conversationType: '2', isInAtList: undefined })), null)
  assert.equal(parseInbound(payload({ conversationType: '2', isInAtList: 'true' as unknown as boolean })), null)
  assert.ok(parseInbound(payload({ conversationType: 1 })) !== null)
  assert.equal(parseInbound(payload({ conversationType: '3' })), null)
  const missing = payload()
  delete missing.conversationType
  assert.equal(parseInbound(missing), null)
})

test('only text messages with a string body are accepted; without a bot name, @ text is kept as delivered', () => {
  for (const msgtype of ['picture', 'richText', 'audio', 'video', 'file']) {
    assert.equal(parseInbound(payload({ msgtype, content: undefined, content_downloadCode: 'x' })), null, msgtype)
  }
  assert.equal(parseInbound(payload({ text: {} })), null)
  assert.equal(parseInbound(payload({ content: '   \n\t ' })), null)
  const group = parseInbound(payload({ conversationType: '2', isInAtList: true, content: ' @机器人 你好 @张三 ' }))
  assert.equal(group?.body, '@机器人 你好 @张三')
})

test('the bot\'s own messages are dropped; senderStaffId is preferred, senderId is the fallback', () => {
  assert.equal(parseInbound(payload({ senderId: 'bot_1' })), null)
  assert.equal(parseInbound(payload({ senderStaffId: '', senderId: 'u_9' }))?.senderId, 'u_9')
  assert.equal(parseInbound(payload({ senderStaffId: undefined, senderId: undefined }))?.senderId, null)
})

test('a message without conversationId is dropped; a missing webhook is an empty string', () => {
  assert.equal(parseInbound(payload({ conversationId: '' })), null)
  const inbound = parseInbound(payload({ sessionWebhook: undefined }))
  assert.equal(inbound?.webhook, '')
  assert.equal(parseInbound(payload({ sessionWebhook: 'https://evil.example/x' }))?.webhook, 'https://evil.example/x')
})

test('expiry is read from numbers and numeric strings, otherwise unknown', () => {
  assert.equal(parseInbound(payload({ expiresAt: '1700000000000' }))?.expiresAt, 1_700_000_000_000)
  assert.equal(parseInbound(payload({ expiresAt: 'soon' }))?.expiresAt, null)
  assert.equal(parseInbound(payload({ expiresAt: null }))?.expiresAt, null)
})

test('non-objects are dropped', () => {
  for (const message of [null, undefined, 'x', [], 42]) assert.equal(parseInbound(message), null)
})

test('quote block: repliedMsg.content as an object, a JSON string, a plain string and richText', () => {
  const cases: Record<string, unknown>[] = [
    { text: '被引用的说明' },
    { richText: ['第一段', { text: '第二段' }, { text: { content: '第三段' } }, { type: 'text', content: '第四段' }, { type: 'picture', downloadCode: 'x' }] },
    { summary: '卡片摘要' },
    { foo: 'bar' },
  ]
  const expected = ['> 被引用的说明\n', '> 第一段\n> 第二段\n> 第三段\n> 第四段\n', '', '']
  for (const [index, content] of cases.entries()) {
    for (const form of [content, JSON.stringify(content)]) {
      const inbound = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { msgType: 'text', content: form } } }))
      assert.equal(inbound?.quote, expected[index], JSON.stringify(form))
      assert.equal(inbound?.body, '正文')
    }
  }
  const plain = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: '普通字符串' } } }))
  assert.equal(plain?.quote, '> 普通字符串\n')
})

test('quote block: no quote without isReplyMsg === true or without usable text', () => {
  assert.equal(parseInbound(payload({ text: { content: '正文', repliedMsg: { content: { text: 'x' } } } }))?.quote, '')
  assert.equal(parseInbound(payload({ text: { content: '正文', isReplyMsg: false, repliedMsg: { content: { text: 'x' } } } }))?.quote, '')
  assert.equal(parseInbound(payload({ text: { content: '正文', isReplyMsg: true } }))?.quote, '')
  assert.equal(parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: { downloadCode: 'x' } } } }))?.quote, '')
})

test('quote block: CRLF is normalised, trailing blank lines go, bad JSON is plain text', () => {
  const inbound = parseInbound(payload({
    text: { content: '正文', isReplyMsg: true, repliedMsg: { content: { text: 'a\r\nb\n\n\n' } } },
  }))
  assert.equal(inbound?.quote, '> a\n> b\n')
  const bad = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: '{bad json' } } }))
  assert.equal(bad?.quote, '> {bad json\n')
  // 合法 JSON 但没有已知字段（例如卡片摘要）：没有引用块，不猜测。
  const literal = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: '{"foo":"bar"}' } } }))
  assert.equal(literal?.quote, '')
})

test('quote block: long quotes are truncated to QUOTE_MAX units without splitting a surrogate pair', () => {
  const inbound = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: { text: '😀'.repeat(1500) } } } }))
  assert.ok(inbound !== null)
  const quoted = inbound.quote.slice('> '.length, -2) // 去掉前缀与末尾的 "…\n"
  assert.ok(inbound.quote.length <= '> '.length + QUOTE_MAX + 1)
  assert.ok(quoted.length <= QUOTE_MAX - 1)
  assert.ok(quoted.length % 2 === 0, '代理对不能被拆开')
  assert.ok(inbound.quote.endsWith('…\n'))
})

// ---- 群聊里剔除 @机器人（设置了机器人显示名时；设计 dingtalk-env-credentials.md §3）----

const BOT = 'bot'

/** 群聊正文在剔除 @名字 并去掉首尾空白后的结果；消息被丢弃时为 null。 */
function groupBody(content: string, botName: string | null = BOT): string | null {
  const inbound = parseInbound(groupPayload({ content }), botName)
  return inbound === null ? null : inbound.body
}

test('with a bot name, every hit in a group message is removed and the body is trimmed', () => {
  assert.equal(groupBody(' @bot 你好 @张三 '), '你好 @张三')
  assert.equal(groupBody('@bot a @bot'), 'a')
  assert.equal(groupBody('@bot 你好 @bot @张三'), '你好  @张三')
  assert.equal(groupBody('foo@bot @bot'), 'foo@bot')
  assert.equal(groupBody('看 @bot 这个'), '看  这个')
  assert.equal(groupBody('@bot'), null)
})

test('a hit must be followed by the end of the text or whitespace, including Unicode whitespace', () => {
  for (const content of ['@bot\u3000你好', '@bot\u00a0你好', '@bot\u202f你好', '@bot\n你好', '@bot\r\n你好']) {
    assert.equal(groupBody(content), '你好', JSON.stringify(content))
  }
  for (const content of ['@bot2 你好', '@botX 你好', '@bot_x 你好', '@bot你好', '@bot，你好']) {
    assert.equal(groupBody(content), content, content)
  }
})

test('stripBotMention only deletes hits: it does not trim, keeps other mentions, and returns the text unchanged without a name', () => {
  assert.equal(stripBotMention(' @bot 你好 @张三 ', null), ' @bot 你好 @张三 ')
  assert.equal(stripBotMention(' @bot 你好 @张三 ', BOT), '  你好 @张三 ')
  assert.equal(stripBotMention('@bot\u3000你好', BOT), '\u3000你好')
  assert.equal(stripBotMention('foo@bot a@bot.com', BOT), 'foo@bot a@bot.com')
})

test('a hit must not be preceded by a letter, digit, CJK character or underscore', () => {
  for (const content of ['foo@bot', 'a@bot.com', '请@bot 看这个', '1@bot 你好', '_@bot 你好']) {
    assert.equal(groupBody(content), content, JSON.stringify(content))
  }
  assert.equal(groupBody('(@bot 你好'), '( 你好') // 命中片段后面的空白留在正文里，中间的空白不折叠
  assert.equal(groupBody('\u3000@bot\u3000你好'), '你好')
})

test('the bot name is matched literally and case-sensitively', () => {
  assert.equal(groupBody('@Bot 你好'), '@Bot 你好')
  assert.equal(groupBody('@a.b+c 你好', 'a.b+c'), '你好')
  assert.equal(groupBody('@axb+c 你好', 'a.b+c'), '@axb+c 你好')
  assert.equal(groupBody('x@a.b+c 你好', 'a.b+c'), 'x@a.b+c 你好')
})

test('the bot name is only stripped in group messages', () => {
  assert.equal(parseInbound(payload({ content: '@bot 你好' }), BOT)?.body, '@bot 你好')
})

test('without a bot name nothing is stripped, not even a message that says nothing but @bot', () => {
  assert.equal(groupBody('@bot 你好 @张三', null), '@bot 你好 @张三')
  assert.equal(groupBody('@bot', null), '@bot')
  assert.equal(parseInbound(groupPayload({ content: '@bot 你好' }))?.body, '@bot 你好')
})

test('quote assembly: the bot name is stripped from the body but not from the quoted text', () => {
  const inbound = parseInbound(
    groupPayload({ text: { content: '@bot 继续', isReplyMsg: true, repliedMsg: { content: { text: '@bot 被引用的话' } } } }),
    BOT,
  )
  assert.equal(inbound?.quote, '> @bot 被引用的话\n')
  assert.equal(inbound?.body, '继续')
})
