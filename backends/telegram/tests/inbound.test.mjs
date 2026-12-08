import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildQuote,
  extractQuoteText,
  isAddressed,
  normalizeInbound,
  stripBotMention,
  updateIdOf,
} from '../src/inbound.mjs'
import {
  BOT,
  botCommandEntity,
  groupUpdate,
  mentionEntity,
  privateUpdate,
} from './helpers.mjs'

const BOT_OPTS = { botId: BOT.id, username: BOT.username }

test('inbound: private text is always addressed and keeps @bot text', () => {
  const update = privateUpdate({
    updateId: 10,
    messageId: 20,
    chatId: 500,
    fromId: 1001,
    text: `hello @${BOT.username}`,
  })
  const result = normalizeInbound(update, BOT_OPTS)
  assert.deepEqual(result, {
    updateId: 10,
    text: `hello @${BOT.username}`,
    chatId: 500,
    chatType: 'private',
    messageThreadId: null,
    lastMessageId: 20,
    senderId: '1001',
  })
})

test('inbound: group messages need platform evidence of addressing', () => {
  const notAddressed = groupUpdate({
    text: `hey @${BOT.username}`,
    entities: [],
  })
  assert.equal(normalizeInbound(notAddressed, BOT_OPTS), null)
  assert.equal(isAddressed(notAddressed.message, BOT_OPTS), false)

  const addressed = groupUpdate({ text: `@${BOT.username} hi` })
  assert.equal(isAddressed(addressed.message, BOT_OPTS), true)
  assert.equal(normalizeInbound(addressed, BOT_OPTS).text, 'hi')
})

test('inbound: mention, text_mention and bot_command are accepted', () => {
  const mention = groupUpdate({
    updateId: 21,
    text: `@${BOT.username} hello`,
  })
  assert.equal(normalizeInbound(mention, BOT_OPTS).text, 'hello')

  const textMention = groupUpdate({
    updateId: 22,
    text: 'hello',
    entities: [{ type: 'text_mention', offset: 0, length: 5, user: { id: BOT.id } }],
  })
  assert.equal(normalizeInbound(textMention, BOT_OPTS).text, 'hello')

  const otherMention = groupUpdate({
    updateId: 23,
    text: 'hello',
    entities: [{ type: 'text_mention', offset: 0, length: 5, user: { id: 42 } }],
  })
  assert.equal(normalizeInbound(otherMention, BOT_OPTS), null)

  const commandText = `/status@${BOT.username}`
  const command = groupUpdate({
    updateId: 24,
    text: commandText,
    entities: [botCommandEntity(commandText)],
  })
  assert.equal(normalizeInbound(command, BOT_OPTS).text, '/status')

  const bareCommandText = '/status'
  const bareCommand = groupUpdate({
    updateId: 25,
    text: bareCommandText,
    entities: [botCommandEntity(bareCommandText)],
  })
  assert.equal(normalizeInbound(bareCommand, BOT_OPTS), null)
})

test('inbound: mention in caption is accepted and stripped', () => {
  const caption = `@${BOT.username} caption text`
  const update = groupUpdate({
    text: null,
    message: {
      caption,
      caption_entities: [mentionEntity(caption)],
    },
  })
  assert.equal(normalizeInbound(update, BOT_OPTS).text, 'caption text')
})

test('inbound: reply to bot is addressed, reply to someone else is not', () => {
  const replyToBot = groupUpdate({
    text: 'follow up',
    entities: [],
    message: { reply_to_message: { message_id: 1, from: { id: BOT.id }, text: 'old' } },
  })
  assert.equal(normalizeInbound(replyToBot, BOT_OPTS).text, '> old\nfollow up')

  const replyToOther = groupUpdate({
    text: 'follow up',
    entities: [],
    message: { reply_to_message: { message_id: 1, from: { id: 999 }, text: 'old' } },
  })
  assert.equal(normalizeInbound(replyToOther, BOT_OPTS), null)
})

test('inbound: bot senders, bad chats and empty bodies are ignored', () => {
  assert.equal(normalizeInbound(privateUpdate({ message: { from: { id: BOT.id } } }), BOT_OPTS), null)
  assert.equal(
    normalizeInbound(privateUpdate({ message: { from: { id: 5, is_bot: true } } }), BOT_OPTS),
    null,
  )
  assert.equal(
    normalizeInbound(privateUpdate({ message: { chat: { id: 1, type: 'channel' } } }), BOT_OPTS),
    null,
  )
  assert.equal(normalizeInbound(privateUpdate({ text: null }), BOT_OPTS), null)
  assert.equal(normalizeInbound(privateUpdate({ text: '   ' }), BOT_OPTS), null)
  assert.equal(
    normalizeInbound(privateUpdate({ text: null, message: { photo: [{ file_id: 'x' }] } }), BOT_OPTS),
    null,
  )
  assert.equal(
    normalizeInbound(groupUpdate({ text: `@${BOT.username}` }), BOT_OPTS),
    null,
  )
  assert.equal(normalizeInbound({ update_id: 'x', message: {} }, BOT_OPTS), null)
})

test('inbound: mentions are stripped case-insensitively with boundaries', () => {
  assert.equal(stripBotMention(`@${BOT.username} hi @${BOT.username}`, BOT.username), ' hi ')
  assert.equal(stripBotMention('@DSH_TEST_BOT hi', BOT.username), ' hi')
  assert.equal(stripBotMention('x@dsh_test_bot', BOT.username), 'x@dsh_test_bot')
  assert.equal(stripBotMention('@dsh_test_botX', BOT.username), '@dsh_test_botX')

  const direct = privateUpdate({ text: `@${BOT.username} hi` })
  assert.equal(normalizeInbound(direct, BOT_OPTS).text, `@${BOT.username} hi`)
})

test('inbound: quote block comes from reply/caption/external reply/quote', () => {
  const fromReply = privateUpdate({
    text: 'body',
    message: {
      reply_to_message: {
        message_id: 3,
        from: { id: 1 },
        text: 'line1\nline2',
      },
    },
  })
  assert.equal(normalizeInbound(fromReply, BOT_OPTS).text, '> line1\n> line2\nbody')

  const fromCaption = privateUpdate({
    text: 'body',
    message: { reply_to_message: { caption: 'caption quote' } },
  })
  assert.equal(normalizeInbound(fromCaption, BOT_OPTS).text, '> caption quote\nbody')

  const fromExternal = privateUpdate({
    text: 'body',
    message: { external_reply: { text: 'external quote' } },
  })
  assert.equal(normalizeInbound(fromExternal, BOT_OPTS).text, '> external quote\nbody')

  const fromQuote = privateUpdate({
    text: 'body',
    message: { quote: { text: 'partial quote' } },
  })
  assert.equal(normalizeInbound(fromQuote, BOT_OPTS).text, '> partial quote\nbody')

  const missing = privateUpdate({
    text: 'body',
    message: { reply_to_message: { message_id: 4, photo: [{ file_id: 'x' }] } },
  })
  assert.equal(normalizeInbound(missing, BOT_OPTS).text, 'body')
  assert.equal(extractQuoteText(missing.message), '')
})

test('inbound: quote lines keep the "> " prefix and quoted @bot is untouched', () => {
  const update = privateUpdate({
    text: 'body',
    message: {
      reply_to_message: { text: `a\n\n@${BOT.username} kept\r\nlast` },
    },
  })
  assert.equal(
    normalizeInbound(update, BOT_OPTS).text,
    `> a\n> \n> @${BOT.username} kept\n> last\nbody`,
  )
})

test('inbound: quote truncation keeps every line prefixed', () => {
  const message = {
    reply_to_message: { text: 'x'.repeat(5000) },
  }
  const quote = buildQuote(message, { maxChars: 20 })
  assert.ok(quote.endsWith('…\n'))
  for (const line of quote.trimEnd().split('\n')) assert.ok(line.startsWith('> '))
  assert.ok(quote.length <= 25)

  const manyLines = buildQuote({ reply_to_message: { text: 'a\nb\nc\nd' } }, { maxChars: 6 })
  assert.ok(manyLines.split('\n').filter(Boolean).every((line) => line.startsWith('> ')))
  assert.ok(manyLines.endsWith('\n'))
})

test('inbound: forum topic id, message id, chat id and sender id are captured', () => {
  const update = groupUpdate({
    messageId: 88,
    chatId: -100123,
    fromId: 4321,
    message: { message_thread_id: 9 },
  })
  const result = normalizeInbound(update, BOT_OPTS)
  assert.equal(result.messageThreadId, 9)
  assert.equal(result.lastMessageId, 88)
  assert.equal(result.chatId, -100123)
  assert.equal(result.senderId, '4321')

  const noTopic = normalizeInbound(privateUpdate({ messageId: 5 }), BOT_OPTS)
  assert.equal(noTopic.messageThreadId, null)
})

test('inbound: updateIdOf only accepts safe integer update ids', () => {
  assert.equal(updateIdOf({ update_id: 7 }), 7)
  assert.equal(updateIdOf({ update_id: 0 }), 0)
  assert.equal(updateIdOf({ update_id: '7' }), null)
  assert.equal(updateIdOf({}), null)
  assert.equal(updateIdOf(null), null)
})
