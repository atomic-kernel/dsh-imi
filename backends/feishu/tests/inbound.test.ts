import assert from 'node:assert/strict'
import test from 'node:test'

import { parseInbound, quoteBlock, stripMentions } from '../src/inbound.js'
import type { Inbound } from '../src/inbound.js'
import { groupEvent, mention, receiveEvent } from './helpers.js'

const BOT = 'ou_bot'

test('parseInbound: a private text message is accepted with its routing fields', () => {
  const result = parseInbound(receiveEvent({ text: '  hello  ' }), BOT, [])
  assert.ok(result.ok)
  const inbound: Inbound = result.inbound
  assert.deepEqual(inbound, {
    chatId: 'oc_chat',
    threadId: null,
    messageId: 'om_1',
    rootId: null,
    text: 'hello',
    quoteId: null,
  })
})

test('parseInbound: thread, root and quote ids are read from the event', () => {
  const inTopic = parseInbound(
    receiveEvent({ chatType: 'group', mentions: [mention()], text: '@_user_1 hi', threadId: 'omt_1', rootId: 'om_root', parentId: 'om_root' }),
    BOT,
    [],
  )
  assert.ok(inTopic.ok)
  assert.equal(inTopic.inbound.threadId, 'omt_1')
  assert.equal(inTopic.inbound.rootId, 'om_root')
  assert.equal(inTopic.inbound.quoteId, 'om_root')

  const reply = parseInbound(receiveEvent({ parentId: 'om_parent' }), BOT, [])
  assert.ok(reply.ok)
  assert.equal(reply.inbound.quoteId, 'om_parent')

  const rootOnly = parseInbound(receiveEvent({ rootId: 'om_1' }), BOT, [])
  assert.ok(rootOnly.ok)
  assert.equal(rootOnly.inbound.quoteId, null, 'root_id equal to the message itself is not a quote')
})

test('parseInbound: group messages need a mention of the bot', () => {
  assert.equal(parseInbound(groupEvent(), BOT, []).ok, true)
  assert.deepEqual(parseInbound(groupEvent({ mentions: [] }), BOT, []), { ok: false, reason: 'not-addressed', senderId: 'ou_user' })
  assert.equal(parseInbound(groupEvent({ mentions: [mention('ou_other', '@_user_1', 'Other')] }), BOT, []).ok, false)
  const all = { key: '@_all', name: '', id: {} }
  assert.equal(parseInbound(groupEvent({ text: '@_all hi', mentions: [all] }), BOT, []).ok, false)
})

test('parseInbound: unknown chat_type values are treated like a group (mention required)', () => {
  const topic = (mentions: unknown[]): ReturnType<typeof parseInbound> =>
    parseInbound(receiveEvent({ chatType: 'topic', mentions, text: 'hi' }), BOT, [])
  assert.equal(topic([]).ok, false)
  assert.equal(topic([mention()]).ok, true)
})

test('parseInbound: bots, non-text messages and malformed events are rejected', () => {
  assert.deepEqual(parseInbound(groupEvent({ senderType: 'bot' }), BOT, []), { ok: false, reason: 'not-user', senderId: null })
  for (const messageType of ['post', 'image', 'file', 'interactive']) {
    assert.deepEqual(parseInbound(groupEvent({ messageType }), BOT, []), { ok: false, reason: 'not-text', senderId: null })
  }
  assert.deepEqual(parseInbound(null, BOT, []), { ok: false, reason: 'malformed', senderId: null })
  assert.deepEqual(parseInbound({ sender: { sender_type: 'user' } }, BOT, []), { ok: false, reason: 'malformed', senderId: null })
  const noChat = receiveEvent()
  delete (noChat.message as Record<string, unknown>).chat_id
  assert.deepEqual(parseInbound(noChat, BOT, []), { ok: false, reason: 'missing-ids', senderId: 'ou_user' })
})

test('parseInbound: allowedUsers filters by sender open_id and reports it', () => {
  const allowed = parseInbound(receiveEvent(), BOT, ['ou_user'])
  assert.ok(allowed.ok)
  const rejected = parseInbound(receiveEvent({ text: '/set-window-here' }), BOT, ['ou_admin'])
  assert.deepEqual(rejected, { ok: false, reason: 'not-allowed', senderId: 'ou_user' })
})

test('parseInbound: empty or unparseable bodies are rejected', () => {
  for (const text of ['', '   ', '\n']) {
    assert.deepEqual(parseInbound(receiveEvent({ text }), BOT, []), { ok: false, reason: 'empty-text', senderId: 'ou_user' })
  }
  assert.deepEqual(parseInbound(groupEvent({ text: '@_user_1' }), BOT, []), { ok: false, reason: 'empty-text', senderId: 'ou_user' })
  assert.deepEqual(parseInbound(groupEvent({ text: '@_user_1   ' }), BOT, []), { ok: false, reason: 'empty-text', senderId: 'ou_user' })
  const broken = receiveEvent()
  ;(broken.message as Record<string, unknown>).content = '{not json'
  assert.deepEqual(parseInbound(broken, BOT, []), { ok: false, reason: 'empty-text', senderId: 'ou_user' })
})

test('stripMentions: the bot is removed, others keep a readable @', () => {
  const bot = mention()
  const other = mention('ou_other', '@_user_2', 'Other')
  assert.equal(stripMentions('@_user_1 hello', [bot], BOT), ' hello')
  assert.equal(stripMentions('@_user_1 hello @_user_2', [bot, other], BOT), ' hello @Other')
  assert.equal(stripMentions('@_user_2 hi', [mention('ou_other', '@_user_2', '')], BOT), '@_user_2 hi', 'no name keeps the key')
  assert.equal(stripMentions('plain text', [], BOT), 'plain text')
})

test('stripMentions: @所有人 is restored and longer keys are replaced first', () => {
  assert.equal(stripMentions('@_all look', [{ key: '@_all', name: '', id: {} }], BOT), '@所有人 look')
  assert.equal(
    stripMentions('@_user_9 look', [{ key: '@_user_9', mentioned_type: 'all', name: '', id: {} }], BOT),
    '@所有人 look',
  )
  const one = mention('ou_bot', '@_user_1', 'Bot')
  const ten = mention('ou_other', '@_user_10', 'Ten')
  assert.equal(stripMentions('@_user_1 @_user_10', [one, ten], BOT), ' @Ten')
})

test('quoteBlock: every line starts with "> " and the block ends with a newline', () => {
  const item = { body: { content: JSON.stringify({ text: 'first\r\nsecond\n\n' }) } }
  assert.equal(quoteBlock(item), '> first\n> second\n')
})

test('quoteBlock: non-text or empty items give no block', () => {
  assert.equal(quoteBlock(undefined), '')
  assert.equal(quoteBlock({ body: { content: JSON.stringify({ image_key: 'img_1' }) } }), '')
  assert.equal(quoteBlock({ body: { content: JSON.stringify({ text: '  \n ' }) } }), '')
  assert.equal(quoteBlock({ body: { content: '{bad' } }), '')
})

test('quoteBlock: long quotes are cut at 2000 characters and end with an ellipsis', () => {
  const block = quoteBlock({ body: { content: JSON.stringify({ text: 'ab'.repeat(3000) }) } })
  assert.ok(block.length <= 2000, `length ${block.length}`)
  assert.ok(block.endsWith('…\n'))
  assert.equal(block.split('\n').length, 2)
})

test('quoteBlock: content may already be an object', () => {
  assert.equal(quoteBlock({ body: { content: { text: 'object' } } }), '> object\n')
})
