import assert from 'node:assert/strict'
import test from 'node:test'

import type { TelegramEntity, TelegramMessage, TelegramUpdate } from '../src/api.js'
import { isAddressed, mediaOf, normalizeInbound, quotedText, stripBotMentions, threadIdOf } from '../src/inbound.js'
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
    media: [],
    quote: '',
    quoteMedia: [],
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

test('inbound: a message with neither text nor supported media is dropped', () => {
  assert.equal(normalizeInbound(privateUpdate({ text: null }), BOT), null)
})

// ---------------------------------------------------------------- 媒体（§11.3）

const PRIVATE_MESSAGE = privateUpdate({ text: null }).message as TelegramMessage

test('inbound: a photo becomes one image of the largest size, by file_size rather than array order', () => {
  const message = {
    ...PRIVATE_MESSAGE,
    photo: [
      { file_id: 'mid', file_size: 500 },
      { file_id: 'big', file_size: 900 },
      { file_id: 'small', file_size: 100 },
    ],
  }
  assert.deepEqual(mediaOf(message), [{ kind: 'image', fileId: 'big', mediaType: 'image/jpeg', size: 900 }])
  const inbound = normalizeInbound({ update_id: 1, message }, BOT)
  assert.equal(inbound?.body, '')
  assert.deepEqual(inbound?.media, [{ kind: 'image', fileId: 'big', mediaType: 'image/jpeg', size: 900 }])
})

test('inbound: photo sizes without file_size are compared by pixel count', () => {
  const message = {
    ...PRIVATE_MESSAGE,
    photo: [{ file_id: 'a', width: 320, height: 240 }, { file_id: 'b', width: 1280, height: 720 }, { file_id: 'c' }],
  }
  assert.deepEqual(mediaOf(message), [{ kind: 'image', fileId: 'b', mediaType: 'image/jpeg' }])
})

test('inbound: an empty or malformed photo list is no media', () => {
  assert.deepEqual(mediaOf({ ...PRIVATE_MESSAGE, photo: [] }), [])
  assert.deepEqual(mediaOf({ ...PRIVATE_MESSAGE, photo: [{ file_id: 42 }] as unknown as TelegramMessage['photo'] }), [])
  assert.deepEqual(mediaOf({ ...PRIVATE_MESSAGE, photo: 'x' as unknown as TelegramMessage['photo'] }), [])
})

test('inbound: a document with an image MIME type is an image carrying its name', () => {
  const message = { ...PRIVATE_MESSAGE, document: { file_id: 'd1', file_unique_id: 'u1', file_name: 'diagram.png', mime_type: 'image/png', file_size: 2048 } }
  assert.deepEqual(mediaOf(message), [{ kind: 'image', fileId: 'd1', name: 'diagram.png', mediaType: 'image/png', size: 2048 }])
  assert.deepEqual(mediaOf({ ...message, document: { ...message.document, mime_type: 'IMAGE/GIF' } }), [
    { kind: 'image', fileId: 'd1', name: 'diagram.png', mediaType: 'IMAGE/GIF', size: 2048 },
  ])
})

test('inbound: any other document is a file; its name falls back to file_unique_id', () => {
  const message = { ...PRIVATE_MESSAGE, document: { file_id: 'd2', file_unique_id: 'u2', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 30_000 } }
  assert.deepEqual(mediaOf(message), [{ kind: 'file', fileId: 'd2', name: 'report.pdf', size: 30_000 }])
  assert.deepEqual(mediaOf({ ...PRIVATE_MESSAGE, document: { file_id: 'd3', file_unique_id: 'u3' } }), [{ kind: 'file', fileId: 'd3', name: 'u3' }])
  assert.deepEqual(mediaOf({ ...PRIVATE_MESSAGE, document: { file_unique_id: 'u4' } as unknown as TelegramMessage['document'] }), [])
})

test('inbound: an animation is never a file even though it also sets document', () => {
  const message = { ...PRIVATE_MESSAGE, animation: { file_id: 'a', width: 1, height: 1 }, document: { file_id: 'a', mime_type: 'image/gif' } }
  assert.deepEqual(mediaOf(message), [])
  assert.equal(normalizeInbound({ update_id: 1, message }, BOT), null)
})

test('inbound: voice, video, stickers and the rest are no media; a caption alone is the body', () => {
  const shapes = [{ voice: { file_id: 'v', duration: 1 } }, { video: { file_id: 'v' } }, { sticker: { file_id: 's' } }, { audio: { file_id: 'a' } }, { video_note: { file_id: 'n' } }]
  for (const shape of shapes) {
    assert.deepEqual(mediaOf(shape as unknown as TelegramMessage), [])
    assert.equal(normalizeInbound(privateUpdate({ text: null, message: shape as unknown as Partial<TelegramMessage> }), BOT), null)
  }
  const captioned = normalizeInbound(privateUpdate({ text: null, message: { voice: { file_id: 'v' }, caption: 'listen' } as unknown as Partial<TelegramMessage> }), BOT)
  assert.equal(captioned?.body, 'listen')
  assert.deepEqual(captioned?.media, [])
})

test('inbound: a caption with a photo is the body, text first', () => {
  const inbound = normalizeInbound(privateUpdate({ text: null, message: { photo: [{ file_id: 'p', file_size: 10 }], caption: ' look \n' } }), BOT)
  assert.equal(inbound?.body, 'look')
  assert.deepEqual(inbound?.media, [{ kind: 'image', fileId: 'p', mediaType: 'image/jpeg', size: 10 }])
})

test('inbound: the quoted media comes from the replied message, else from an external reply', () => {
  const photo = [{ file_id: 'q', file_size: 10 }]
  const replied = normalizeInbound(privateUpdate({ text: 'what is this', message: { reply_to_message: { message_id: 9, chat: PRIVATE_CHAT, photo } } }), BOT)
  assert.deepEqual(replied?.quoteMedia, [{ kind: 'image', fileId: 'q', mediaType: 'image/jpeg', size: 10 }])
  assert.equal(replied?.quote, '')

  const external = normalizeInbound(privateUpdate({
    text: 'and this',
    message: { external_reply: { photo, caption: 'elsewhere' } },
  }), BOT)
  assert.equal(external?.quote, 'elsewhere')
  assert.deepEqual(external?.quoteMedia, [{ kind: 'image', fileId: 'q', mediaType: 'image/jpeg', size: 10 }])

  const plain = normalizeInbound(privateUpdate({ message: { reply_to_message: { message_id: 9, chat: PRIVATE_CHAT, text: 'x' } } }), BOT)
  assert.deepEqual(plain?.quoteMedia, [])
})

test('inbound: a message that is only the bot mention is dropped', () => {
  const body = `@${BOT.username}`
  assert.equal(normalizeInbound(groupUpdate({ text: body, entities: [mention(body)] }), BOT), null)
  const padded = `  @${BOT.username}  `
  assert.equal(normalizeInbound(groupUpdate({ text: padded, entities: [mention(padded)] }), BOT), null)
})

test('inbound: a bare @bot replying to a message is input with an empty body and the reply as quote; a blank quote does not count, quoted media does', () => {
  const body = `@${BOT.username}`
  const group = { id: -100500, type: 'supergroup' }
  const replied = normalizeInbound(groupUpdate({ text: body, entities: [mention(body)], message: { reply_to_message: { message_id: 9, chat: group, text: 'q' } } }), BOT)
  assert.equal(replied?.body, '')
  assert.equal(replied?.quote, 'q')
  assert.equal(normalizeInbound(groupUpdate({ text: body, entities: [mention(body)], message: { reply_to_message: { message_id: 9, chat: group, text: '\u2005' } } }), BOT), null)
  const media = normalizeInbound(groupUpdate({ text: body, entities: [mention(body)], message: { reply_to_message: { message_id: 9, chat: group, photo: [{ file_id: 'q', file_size: 10 }] } } }), BOT)
  assert.equal(media?.body, '')
  assert.equal(media?.quote, '')
  assert.deepEqual(media?.quoteMedia, [{ kind: 'image', fileId: 'q', mediaType: 'image/jpeg', size: 10 }])
  // Replying to the bot's own message with nothing else is addressed by the reply; the bot's text becomes the quote.
  const toBot = normalizeInbound(groupUpdate({ text: null, message: { reply_to_message: { message_id: 9, chat: group, from: { id: BOT.id, is_bot: true }, text: 'earlier' } } }), BOT)
  assert.equal(toBot?.body, '')
  assert.equal(toBot?.quote, 'earlier')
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

// ---------------------------------------------------------------- 引用（合同 §6：quote 是独立气泡的文本，不加 >）

test('inbound: a reply carries the quoted text (raw) alongside the body', () => {
  const inbound = normalizeInbound(privateUpdate({ text: 'why?', message: { reply_to_message: { message_id: 9, chat: PRIVATE_CHAT, text: 'first\r\nsecond\n' } } }), BOT)
  assert.equal(inbound?.quote, 'first\nsecond')
  assert.equal(inbound?.body, 'why?')
})

test('inbound: quote sources are tried in order: reply text, reply caption, external reply, selected quote', () => {
  assert.equal(quotedText(repliedWith({ text: 'a', caption: 'b' })), 'a')
  assert.equal(quotedText(repliedWith({ caption: 'b' })), 'b')
  assert.equal(quotedText(privateMessage({ external_reply: { text: 'c', caption: 'd' } })), 'c')
  assert.equal(quotedText(privateMessage({ external_reply: { caption: 'd' } })), 'd')
  assert.equal(quotedText(privateMessage({ reply_to_message: { message_id: 9, chat: PRIVATE_CHAT }, quote: { text: 'e' } })), 'e')
})

test('inbound: a reply without any quoted text has no quote', () => {
  const inbound = normalizeInbound(privateUpdate({ message: { reply_to_message: { message_id: 9, chat: PRIVATE_CHAT } } }), BOT)
  assert.equal(inbound?.quote, '')
  assert.equal(inbound?.body, 'hello')
  assert.equal(quotedText(repliedWith({ text: '  \n \n' })), '')
})

test('inbound: a long quote is truncated at 2000 code units without splitting a surrogate pair', () => {
  const long = `@${BOT.username} ${'ab'.repeat(1200)}`
  const quote = quotedText(repliedWith({ text: long }))
  assert.ok(quote.startsWith(`@${BOT.username} ab`))
  assert.equal(quote.length, 1999 + '…'.length)
  assert.equal(quote.endsWith('…'), true)

  const emoji = quotedText(repliedWith({ text: '😀'.repeat(1500) }))
  assert.match(emoji, /^(😀)+…$/u)
  assert.equal(emoji.length, 999 * 2 + '…'.length)
})

test('inbound: the quoted text keeps the bot mention', () => {
  const body = `@${BOT.username} right?`
  const update = groupUpdate({ text: body, entities: [mention(body)], message: { reply_to_message: { message_id: 9, chat: { id: -100500, type: 'supergroup' }, text: `@${BOT.username} earlier` } } })
  const inbound = normalizeInbound(update, BOT)
  assert.equal(inbound?.quote, `@${BOT.username} earlier`)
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
