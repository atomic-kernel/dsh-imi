import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_MAX_QUOTE_CHARS,
  buildQuote,
  extractQuoteContent,
  normalizeInbound,
  stripBotMention,
} from '../src/inbound.mjs'
import {
  BOT,
  CHANNEL,
  GUILD,
  OTHER_USER,
  USER,
  dmMessage,
  guildMessage,
  replyMessage,
} from './helpers.mjs'

const CONTEXT = { botId: BOT.id, allowedUsers: [] }

function normalize(message, context = CONTEXT) {
  return normalizeInbound(message, context)
}

test('inbound: direct messages are accepted and mention text is preserved', () => {
  const result = normalize(dmMessage({ content: 'hello' }))
  assert.equal(result.direct, true)
  assert.equal(result.channelId, CHANNEL)
  assert.equal(result.senderId, USER)
  assert.equal(result.body, 'hello')
  assert.equal(result.text, 'hello')

  const mention = normalize(dmMessage({ content: `hi <@${BOT.id}> there` }))
  assert.equal(mention.body, `hi <@${BOT.id}> there`)
  assert.equal(mention.text, `hi <@${BOT.id}> there`)
})

test('inbound: guild messages require a real bot mention', () => {
  const result = normalize(guildMessage({ content: `<@${BOT.id}> hello` }))
  assert.equal(result.direct, false)
  assert.equal(result.body, 'hello')
  assert.equal(result.text, 'hello')

  assert.equal(normalize(guildMessage({ content: 'hello', mentions: [] })), null)
  assert.equal(normalize(guildMessage({
    content: 'hello',
    mentions: [{ id: OTHER_USER }],
  })), null)
  assert.equal(normalize(guildMessage({
    content: `<@${BOT.id}> hello`,
    mentions: [],
  })), null)
})

test('inbound: replying to the bot without a mention is not addressed', () => {
  const message = replyMessage({
    guildId: GUILD,
    content: 'follow up',
    mentions: [],
  })
  message.referenced_message.author.id = BOT.id
  assert.equal(normalize(message), null)
})

test('inbound: bot/self/webhook/system messages are ignored', () => {
  assert.equal(normalize(dmMessage({ author: { id: USER, bot: true } })), null)
  assert.equal(normalize(dmMessage({ author: { id: BOT.id, bot: false } })), null)
  assert.equal(normalize(dmMessage({ webhook_id: '123456789012345678' })), null)
  assert.equal(normalize(dmMessage({ type: 21 })), null)
  assert.equal(normalize(dmMessage({ type: 1 })), null)
  const missingType = dmMessage()
  delete missingType.type
  assert.equal(normalize(missingType), null)
})

test('inbound: type 0 and 19 are accepted; other types are ignored', () => {
  assert.notEqual(normalize(dmMessage({ type: 0 })), null)
  assert.notEqual(normalize(dmMessage({ type: 19 })), null)
  for (const type of [1, 2, 7, 20, 21, 23, 99, null, '0']) {
    assert.equal(normalize(dmMessage({ type })), null)
  }
})

test('inbound: empty body, whitespace and mention-only messages are ignored', () => {
  assert.equal(normalize(dmMessage({ content: '' })), null)
  assert.equal(normalize(dmMessage({ content: '   \n\t ' })), null)
  assert.equal(normalize(guildMessage({ content: `<@${BOT.id}>` })), null)
  assert.equal(normalize(guildMessage({ content: `<@!${BOT.id}>   ` })), null)
})

test('inbound: attachment-only messages are ignored; text + attachment keeps text', () => {
  assert.equal(normalize(dmMessage({ content: '', attachments: [{ id: 'a' }] })), null)
  const result = normalize(dmMessage({
    content: 'see file',
    attachments: [{ id: 'a' }],
  }))
  assert.equal(result.text, 'see file')
})

test('inbound: guild strips bot mentions, keeps other mentions; DM strips nothing', () => {
  assert.equal(
    stripBotMention(`a <@${BOT.id}> b <@!${BOT.id}> c <@${OTHER_USER}>`, BOT.id),
    `a  b  c <@${OTHER_USER}>`,
  )
  const guild = normalize(guildMessage({
    content: `<@${BOT.id}> hi <@${BOT.id}> <@${OTHER_USER}>`,
  }))
  assert.equal(guild.text, `hi  <@${OTHER_USER}>`)

  const dm = normalize(dmMessage({ content: `<@${BOT.id}> hi` }))
  assert.equal(dm.text, `<@${BOT.id}> hi`)
})

test('inbound: allowedUsers is matched by author id', () => {
  assert.equal(normalize(dmMessage(), { botId: BOT.id, allowedUsers: [USER] }).text, 'hello')
  assert.equal(normalize(dmMessage(), { botId: BOT.id, allowedUsers: [OTHER_USER] }), null)
  assert.equal(normalize(dmMessage({ author: { id: USER, username: 'renamed' } }), {
    botId: BOT.id,
    allowedUsers: [USER],
  }).senderId, USER)
})

test('inbound: DM vs Group DM via channel_type', () => {
  assert.notEqual(normalize(dmMessage({ channel_type: 1 })), null)
  assert.notEqual(normalize(dmMessage()), null)
  assert.equal(normalize(dmMessage({ channel_type: 3 })), null)
  assert.equal(normalize(dmMessage({ channel_type: 0 })), null)
  assert.notEqual(normalize(guildMessage({ channel_type: 3 })), null)
})

test('inbound: quote is assembled with one "> " prefix per line', () => {
  const message = replyMessage({
    id: '900000000000000010',
    referencedContent: 'first\nsecond',
    content: 'answer',
  })
  const normalized = normalize(message)
  // body is the pre-quote text: command matching must never see the quote block.
  assert.equal(normalized.body, 'answer')
  assert.equal(normalized.text, '> first\n> second\nanswer')
})

test('inbound: quote normalizes CRLF, strips trailing empty lines and keeps empty internal lines', () => {
  const message = replyMessage({
    referencedContent: 'a\r\n\r\nb\r\n\r\n',
    content: 'answer',
  })
  assert.equal(normalize(message).text, '> a\n> \n> b\nanswer')
})

test('inbound: missing/null/empty/cross-channel quotes are omitted', () => {
  const base = dmMessage({ content: 'answer' })
  assert.equal(normalize(base).text, 'answer')

  const deleted = { ...base, type: 19, referenced_message: null }
  assert.equal(normalize(deleted).text, 'answer')

  const empty = replyMessage({ referencedContent: '   ', content: 'answer' })
  assert.equal(normalize(empty).text, 'answer')

  const crossChannel = replyMessage({
    referencedContent: 'other channel',
    referencedChannelId: '999999999999999999',
    content: 'answer',
  })
  assert.equal(normalize(crossChannel).text, 'answer')
})

test('inbound: quote truncation is surrogate-safe and capped', () => {
  const long = `${'a'.repeat(DEFAULT_MAX_QUOTE_CHARS + 100)}`
  const truncated = buildQuote(long)
  const firstLine = truncated.split('\n')[0]
  assert.ok(firstLine.length <= DEFAULT_MAX_QUOTE_CHARS + 2)
  assert.ok(firstLine.endsWith('…'))

  const surrogate = replyMessage({
    referencedContent: `${'a'.repeat(998)}😀b`,
    content: 'answer',
  })
  const text = normalize(surrogate).text
  assert.equal(text.isWellFormed(), true)
  assert.ok(text.includes('…'))
})

test('inbound: quote content is not mention-stripped', () => {
  const message = replyMessage({
    guildId: GUILD,
    referencedContent: `<@${BOT.id}> was here`,
    content: `<@${BOT.id}> answer`,
  })
  assert.equal(normalize(message).text, `> <@${BOT.id}> was here\nanswer`)
})

test('inbound: extractQuoteContent and buildQuote edge cases', () => {
  assert.equal(extractQuoteContent({}), '')
  assert.equal(extractQuoteContent({ referenced_message: null }), '')
  assert.equal(extractQuoteContent({ referenced_message: { content: 123 } }), '')
  assert.equal(buildQuote(''), '')
  assert.equal(buildQuote('  \n  '), '')
  assert.equal(buildQuote('one\ntwo\n\n'), '> one\n> two\n')
})
