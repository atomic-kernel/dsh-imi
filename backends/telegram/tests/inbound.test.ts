import assert from 'node:assert/strict'
import test from 'node:test'

import type { TelegramEntity, TelegramMessage, TelegramUpdate } from '../src/api.js'
import { buildQuote, isAddressed, normalizeInbound, stripBotMentions, threadIdOf } from '../src/inbound.js'
import { BOT, BOT_NAME, commandEntity, groupUpdate, mentionEntity, privateUpdate, textMentionEntity } from './helpers.js'

const USER_ID = '1001'
const PRIVATE_CHAT = { id: 500, type: 'private' }

function privateMessage(message: Partial<TelegramMessage>): TelegramMessage {
  return privateUpdate({ message }).message as TelegramMessage
}

function groupMessage(message: Partial<TelegramMessage>): TelegramMessage {
  return groupUpdate({ message }).message as TelegramMessage
}

function mention(text: string, username = BOT.username): TelegramEntity {
  return mentionEntity(text, username)
}

function repliedWith(message: Partial<TelegramMessage>): TelegramMessage {
  return privateMessage({ reply_to_message: { message_id: 9, chat: PRIVATE_CHAT, ...message } })
}

// ---------------------------------------------------------------- 入站过滤

test('inbound: a private text message is one bubble with its target and sender', () => {
  const inbound = normalizeInbound(privateUpdate({ text: '  hello\nworld  ' }), BOT)
  assert.deepEqual(inbound, {
    body: 'hello\nworld',
    quote: '',
    target: { chatId: 500, chatType: 'private', threadId: null },
    senderId: USER_ID,
    senderIsChat: false,
    messageId: 1,
  })
})

test('inbound: private text is never treated as a mention', () => {
  const text = `@${BOT.username} do it`
  const inbound = normalizeInbound(privateUpdate({ text, entities: [mention(text)] }), BOT)
  assert.equal(inbound?.body, text)
})

test('inbound: a group message is addressed by a mention of the bot', () => {
  const body = `hey @${BOT.username} please`
  const inbound = normalizeInbound(groupUpdate({ text: body, entities: [mention(body)] }), BOT)
  assert.equal(inbound?.body, 'hey  please')
  assert.equal(inbound?.target.chatType, 'supergroup')
})

test('inbound: the mention comparison ignores case', () => {
  const body = `HI @${BOT_NAME.toUpperCase()}`
  const inbound = normalizeInbound(groupUpdate({ text: body, entities: [mention(body)] }), BOT)
  assert.equal(inbound?.body, 'HI')
})

test('inbound: a text_mention of the bot addresses the message', () => {
  const body = 'Dsh Bot, run it'
  const entity = textMentionEntity(body, 'Dsh Bot', { id: BOT.id, is_bot: true })
  const inbound = normalizeInbound(groupUpdate({ text: body, entities: [entity] }), BOT)
  assert.equal(inbound?.body, ', run it')
})

test('inbound: a text_mention of someone else does not address the message', () => {
  const body = 'Alice, run it'
  const entity = textMentionEntity(body, 'Alice', { id: 42, is_bot: false })
  assert.equal(normalizeInbound(groupUpdate({ text: body, entities: [entity] }), BOT), null)
})

test('inbound: /command@bot addresses the message and keeps the command name', () => {
  const body = `/status@${BOT.username}`
  const inbound = normalizeInbound(groupUpdate({ text: body, entities: [commandEntity(body)] }), BOT)
  assert.equal(inbound?.body, '/status')
})

test('inbound: /command@otherbot does not address the message', () => {
  const body = '/status@other_bot'
  assert.equal(normalizeInbound(groupUpdate({ text: body, entities: [commandEntity(body)] }), BOT), null)
})

test('inbound: replying to a message the bot sent addresses the message', () => {
  const inbound = normalizeInbound(groupUpdate({
    text: 'and now?',
    entities: [],
    message: { reply_to_message: { message_id: 9, chat: { id: -100500, type: 'supergroup' }, from: { id: BOT.id, is_bot: true } } },
  }), BOT)
  assert.equal(inbound?.body, 'and now?')
})

test('inbound: replying to another user does not address the message', () => {
  const update = groupUpdate({
    text: 'and now?',
    entities: [],
    message: { reply_to_message: { message_id: 9, chat: { id: -100500, type: 'supergroup' }, from: { id: 42, is_bot: false } } },
  })
  assert.equal(normalizeInbound(update, BOT), null)
})

test('inbound: a literal "@bot" without a mention entity is not an address', () => {
  const update = groupUpdate({ text: `hey @${BOT.username} please`, entities: [] })
  assert.equal(normalizeInbound(update, BOT), null)
})

test('inbound: the bot mention can appear several times and all are removed', () => {
  const body = `@${BOT.username} a @${BOT.username} b`
  const first = mention(body)
  const second = { type: 'mention', offset: body.lastIndexOf('@'), length: `@${BOT.username}`.length }
  assert.equal(normalizeInbound(groupUpdate({ text: body, entities: [first, second] }), BOT)?.body, 'a  b')
})

test('inbound: other users\' mentions stay in the body', () => {
  const body = `@${BOT.username} ask @alice`
  const entities = [mention(body), { type: 'mention', offset: body.indexOf('@alice'), length: 6 }]
  assert.equal(normalizeInbound(groupUpdate({ text: body, entities }), BOT)?.body, 'ask @alice')
})

test('inbound: a caption with a mention addresses a media message and becomes the body', () => {
  const caption = `look @${BOT.username}`
  const update = groupUpdate({ text: null, message: { caption, caption_entities: [mention(caption)] } })
  assert.equal(normalizeInbound(update, BOT)?.body, 'look')
})

test('inbound: a media message without a caption is dropped', () => {
  assert.equal(normalizeInbound(privateUpdate({ text: null }), BOT), null)
})

test('inbound: a message that is only the bot mention is dropped', () => {
  const body = `@${BOT.username}`
  assert.equal(normalizeInbound(groupUpdate({ text: body, entities: [mention(body)] }), BOT), null)
  const padded = `  @${BOT.username}  `
  assert.equal(normalizeInbound(groupUpdate({ text: padded, entities: [mention(padded)] }), BOT), null)
})

test('inbound: bots never produce input: other bots, the bot itself, a missing sender', () => {
  const otherBot = groupUpdate({ message: { from: { id: 999, is_bot: true, first_name: 'B' } } })
  assert.equal(normalizeInbound(otherBot, BOT), null)
  const itself = privateUpdate({ message: { from: { id: BOT.id, is_bot: false, first_name: 'B' } } })
  assert.equal(normalizeInbound(itself, BOT), null)
  const anonymous = { update_id: 1, message: { message_id: 1, chat: PRIVATE_CHAT, text: 'x' } }
  assert.equal(normalizeInbound(anonymous, BOT), null)
})

test('inbound: non-message updates and unsupported chats are dropped', () => {
  assert.equal(normalizeInbound({ update_id: 1, edited_message: privateUpdate().message } as unknown as TelegramUpdate, BOT), null)
  assert.equal(normalizeInbound({ update_id: 1 }, BOT), null)
  const channel = { message_id: 1, chat: { id: -1, type: 'channel' }, from: { id: 1, is_bot: false }, text: 'x' }
  assert.equal(normalizeInbound({ update_id: 1, channel_post: channel } as unknown as TelegramUpdate, BOT), null)
  assert.equal(normalizeInbound({ update_id: 1, message: channel }, BOT), null)
})

test('inbound: a message sent on behalf of a chat is flagged', () => {
  const update = groupUpdate({
    text: 'thanks',
    entities: [],
    message: {
      sender_chat: { id: -100500, type: 'supergroup' },
      from: { id: 1087968824, is_bot: false, first_name: 'Group' },
      reply_to_message: { message_id: 1, chat: { id: -100500, type: 'supergroup' }, from: { id: BOT.id, is_bot: true } },
    },
  })
  assert.equal(normalizeInbound(update, BOT)?.senderIsChat, true)
})

test('inbound: plain groups are supported like supergroups', () => {
  const body = `@${BOT.username} hi`
  const inbound = normalizeInbound(groupUpdate({ chatType: 'group', text: body, entities: [mention(body)] }), BOT)
  assert.equal(inbound?.target.chatType, 'group')
})

test('inbound: entities with unusable offsets are ignored', () => {
  const body = `@${BOT.username} hi`
  const entities = [{ type: 'mention', offset: -1, length: 14 }, { type: 'mention', offset: 0, length: 999 }]
  assert.equal(normalizeInbound(groupUpdate({ text: body, entities }), BOT), null)
})

// ---------------------------------------------------------------- 话题

test('inbound: a forum topic is part of the target', () => {
  const message = privateMessage({ is_topic_message: true, message_thread_id: 42 })
  assert.equal(threadIdOf(message), 42)
  const body = `@${BOT.username} hi`
  const inbound = normalizeInbound(groupUpdate({ text: body, entities: [mention(body)], message: { is_topic_message: true, message_thread_id: 42 } }), BOT)
  assert.deepEqual(inbound?.target, { chatId: -100500, chatType: 'supergroup', threadId: 42 })
})

test('inbound: a thread id outside a topic is not a window of its own', () => {
  assert.equal(threadIdOf(privateMessage({ message_thread_id: 42 })), null)
  assert.equal(threadIdOf(privateMessage({ is_topic_message: true, message_thread_id: 1.5 })), null)
  assert.equal(threadIdOf(privateMessage({ is_topic_message: true })), null)
})

// ---------------------------------------------------------------- 引用拼装

test('inbound: a reply to a text message is quoted line by line before the body', () => {
  const inbound = normalizeInbound(privateUpdate({ text: 'why?', message: { reply_to_message: { message_id: 9, chat: PRIVATE_CHAT, text: 'first\r\nsecond\n' } } }), BOT)
  assert.equal(inbound?.quote, '> first\n> second\n')
  assert.equal(`${inbound?.quote}${inbound?.body}`, '> first\n> second\nwhy?')
})

test('inbound: quote sources are tried in order: reply text, reply caption, external reply, selected quote', () => {
  assert.equal(buildQuote(repliedWith({ text: 'a', caption: 'b' })), '> a\n')
  assert.equal(buildQuote(repliedWith({ caption: 'b' })), '> b\n')
  assert.equal(buildQuote(privateMessage({ external_reply: { text: 'c', caption: 'd' } })), '> c\n')
  assert.equal(buildQuote(privateMessage({ external_reply: { caption: 'd' } })), '> d\n')
  assert.equal(buildQuote(privateMessage({ reply_to_message: { message_id: 9, chat: PRIVATE_CHAT }, quote: { text: 'e' } })), '> e\n')
})

test('inbound: a reply without any quoted text has no quote block', () => {
  const inbound = normalizeInbound(privateUpdate({ message: { reply_to_message: { message_id: 9, chat: PRIVATE_CHAT } } }), BOT)
  assert.equal(inbound?.quote, '')
  assert.equal(inbound?.body, 'hello')
  assert.equal(buildQuote(repliedWith({ text: '  \n \n' })), '')
})

test('inbound: a long quote is truncated at 2000 code units without splitting a surrogate pair', () => {
  const long = `@${BOT.username} ${'ab'.repeat(1200)}`
  const quote = buildQuote(repliedWith({ text: long }))
  assert.ok(quote.startsWith(`> @${BOT.username} ab`))
  assert.equal(quote.length, '> '.length + 1999 + '…'.length + 1)
  assert.equal(quote.endsWith('…\n'), true)

  const emoji = buildQuote(repliedWith({ text: '😀'.repeat(1500) }))
  assert.match(emoji, /^> (😀)+…\n$/u)
  assert.equal(emoji.length, '> '.length + 999 * 2 + '…'.length + 1)
})

test('inbound: the quoted text keeps the bot mention', () => {
  const body = `@${BOT.username} right?`
  const update = groupUpdate({ text: body, entities: [mention(body)], message: { reply_to_message: { message_id: 9, chat: { id: -100500, type: 'supergroup' }, text: `@${BOT.username} earlier` } } })
  const inbound = normalizeInbound(update, BOT)
  assert.equal(inbound?.quote, `> @${BOT.username} earlier\n`)
  assert.equal(inbound?.body, 'right?')
})

// ---------------------------------------------------------------- 纯函数

test('inbound: isAddressed and stripBotMentions are usable on their own', () => {
  const body = `@${BOT.username} /cmd@${BOT.username}`
  const entities = [mention(body), { type: 'bot_command', offset: body.indexOf('/cmd'), length: `/cmd@${BOT.username}`.length }]
  const message = groupMessage({ text: body, entities })
  assert.equal(isAddressed(message, BOT), true)
  assert.equal(stripBotMentions(body, entities, BOT), ' /cmd')
})
