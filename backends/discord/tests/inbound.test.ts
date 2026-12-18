import assert from 'node:assert/strict'
import test from 'node:test'

import { buildQuote, MAX_QUOTE_LENGTH, normalizeInbound, stripBotMention } from '../src/inbound.js'
import { BOT_ID, OTHER_USER_ID, USER_ID, dmMessage, guildMessage, replyMessage } from './helpers.js'

const MENTION = `<@${BOT_ID}>`
const isHighSurrogate = (char: string): boolean => {
  const code = char.charCodeAt(0)
  return code >= 0xd800 && code <= 0xdbff
}

test('a DM is addressed by default: its content is the body, untouched', () => {
  const inbound = normalizeInbound(dmMessage({ content: `  hi ${MENTION} there  ` }), BOT_ID)
  assert.deepEqual(inbound, {
    messageId: 'm1',
    channelId: 'dm-100000000000000002',
    senderId: USER_ID,
    direct: true,
    body: `hi ${MENTION} there`,
    quote: '',
  })
})

test('a guild message counts only when the mentions array contains the bot', () => {
  assert.equal(normalizeInbound(guildMessage(), BOT_ID)?.body, 'hello')
  // The mention text without the metadata is not a mention.
  const textOnly = guildMessage({ mentions: [{ id: OTHER_USER_ID }] })
  assert.equal(normalizeInbound(textOnly, BOT_ID), null)
  // Replying to the bot without @-ing it is not addressing it.
  const reply = guildMessage({ content: 'again', mentions: [], message: { type: 19, message_reference: { message_id: 'x' } } })
  assert.equal(normalizeInbound(reply, BOT_ID), null)
  // @everyone and role mentions do not count either.
  const everyone = guildMessage({ content: '@everyone hi', mentions: [], message: { mention_everyone: true, mention_roles: ['1'] } })
  assert.equal(normalizeInbound(everyone, BOT_ID), null)
  // A mention of the bot among others is enough.
  const mixed = guildMessage({ mentions: [{ id: OTHER_USER_ID }, { id: BOT_ID }] })
  assert.equal(normalizeInbound(mixed, BOT_ID)?.body, 'hello')
})

test('messages that are not user text are dropped', () => {
  assert.equal(normalizeInbound(null, BOT_ID), null)
  assert.equal(normalizeInbound('text', BOT_ID), null)
  assert.equal(normalizeInbound({ id: '1', channel_id: '2' }, BOT_ID), null) // no author
  // System messages, slash-command responses and context-menu responses.
  for (const type of [1, 7, 8, 20, 23, undefined]) {
    assert.equal(normalizeInbound(dmMessage({ message: { type } }), BOT_ID), null, `type ${String(type)}`)
  }
  // The bot itself, other bots (ephemeral interaction responses included: their
  // author is the bot) and webhooks are not user input.
  assert.equal(normalizeInbound(dmMessage({ userId: BOT_ID }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ message: { author: { id: '5', bot: true } } }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ message: { webhook_id: '9' } }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ message: { webhook_id: null } }), BOT_ID)?.body, 'hello')
  // Nothing to say: attachments or stickers only, a bare @bot, or no content field.
  assert.equal(normalizeInbound(dmMessage({ content: '', message: { attachments: [{ url: 'x' }] } }), BOT_ID), null)
  assert.equal(normalizeInbound(guildMessage({ content: MENTION }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ message: { content: undefined } }), BOT_ID), null)
})

test('thread starter messages (type 21) and replies (type 19) are accepted', () => {
  assert.equal(normalizeInbound(guildMessage({ message: { type: 21 } }), BOT_ID)?.body, 'hello')
  assert.equal(normalizeInbound(replyMessage(), BOT_ID)?.body, 'answer')
})

test('stripBotMention removes every bot mention and keeps other users and spacing', () => {
  assert.equal(stripBotMention(`${MENTION} hi`, BOT_ID), ' hi')
  assert.equal(stripBotMention(`hey ${MENTION} please`, BOT_ID), 'hey  please')
  assert.equal(stripBotMention(`<@!${BOT_ID}> hi`, BOT_ID), ' hi') // deprecated form
  assert.equal(stripBotMention(`${MENTION}a<@!${BOT_ID}>b${MENTION}`, BOT_ID), 'ab')
  assert.equal(stripBotMention(`hi ${MENTION} <@${OTHER_USER_ID}>`, BOT_ID), `hi  <@${OTHER_USER_ID}>`)
  assert.equal(stripBotMention(`<@${BOT_ID}0>`, BOT_ID), `<@${BOT_ID}0>`) // a different id sharing the prefix
})

test('buildQuote prefixes every line with "> " and ends with a newline', () => {
  assert.equal(buildQuote({ content: 'one\n two\r\nthree\r\n' }), '> one\n>  two\n> three\n')
  assert.equal(buildQuote({ content: 'a\n\n\nb\n\n' }), '> a\n> \n> \n> b\n') // inner blank lines keep the prefix, trailing ones go
  assert.equal(buildQuote({ content: ' \n ' }), '')
  assert.equal(buildQuote({ content: '' }), '')
  assert.equal(buildQuote(null), '')
  assert.equal(buildQuote({ content: 5 }), '')
  assert.equal(buildQuote({}), '')
})

test('buildQuote truncates long quotes without splitting a surrogate pair', () => {
  assert.equal(buildQuote({ content: 'x'.repeat(MAX_QUOTE_LENGTH) }), `> ${'x'.repeat(MAX_QUOTE_LENGTH)}\n`)

  const text = buildQuote({ content: '😀'.repeat(700) }).slice(2, -1) // 1400 code units
  assert.ok(text.endsWith('…'))
  assert.ok(text.length <= MAX_QUOTE_LENGTH)
  assert.equal(isHighSurrogate(text.at(-2)!), false, 'no lone surrogate before the ellipsis')

  const ascii = buildQuote({ content: 'x'.repeat(MAX_QUOTE_LENGTH + 1) }).slice(2, -1)
  assert.equal(ascii, `${'x'.repeat(MAX_QUOTE_LENGTH - 1)}…`)

  const exact = buildQuote({ content: 'ab'.repeat(499) + '😀' }) // 1000 code units exactly
  assert.equal(exact, `> ${'ab'.repeat(499)}😀\n`)
})

test('a reply gets a "> " quote block before the body; the quote keeps its own mentions', () => {
  const inbound = normalizeInbound(replyMessage({ quoted: `${MENTION} earlier\nsecond line`, content: 'now' }), BOT_ID)
  assert.equal(inbound?.quote, `> ${MENTION} earlier\n> second line\n`)
  assert.equal(inbound?.body, 'now')
  // In a guild the body loses the bot mention, the quote does not.
  const guild = normalizeInbound(
    replyMessage({
      content: `${MENTION} now`,
      quoted: `${MENTION} earlier`,
      message: { guild_id: '600', mentions: [{ id: BOT_ID }] },
    }),
    BOT_ID,
  )
  assert.equal(guild?.body, 'now')
  assert.equal(guild?.quote, `> ${MENTION} earlier\n`)
  assert.equal(guild?.direct, false)
})

test('a reply without usable quoted text has no quote block', () => {
  assert.equal(normalizeInbound(replyMessage({ referenced: null }), BOT_ID)?.quote, '') // deleted
  assert.equal(normalizeInbound(replyMessage({ message: { referenced_message: undefined } }), BOT_ID)?.quote, '') // not fetched
  assert.equal(normalizeInbound(replyMessage({ referenced: { content: '', attachments: [{}] } }), BOT_ID)?.quote, '')
  assert.equal(normalizeInbound(replyMessage({ referenced: 'garbage' }), BOT_ID)?.quote, '')
})

test('snowflake ids may arrive as safe integers', () => {
  const inbound = normalizeInbound({ id: 1, channel_id: 2, author: { id: 3 }, content: 'hi', type: 0 }, BOT_ID)
  assert.deepEqual(
    inbound && { messageId: inbound.messageId, channelId: inbound.channelId, senderId: inbound.senderId },
    { messageId: '1', channelId: '2', senderId: '3' },
  )
})
