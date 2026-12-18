import assert from 'node:assert/strict'
import test from 'node:test'

import type { TelegramUpdate } from '../src/api.js'
import { BOT, commandEntity, fail, groupUpdate, ok, mentionEntity, privateUpdate, settle, startFixture, textMentionEntity, type TestHooks } from './helpers.js'

const RECEIPT = '[窗口] 已固定在此处。'

/** A started fixture whose window is pinned to private chat 500 by "hello". */
async function pinned(t: TestHooks, options: Parameters<typeof startFixture>[1] = {}) {
  const fx = await startFixture(t, options)
  fx.api.push(privateUpdate({ text: 'hello' }))
  await settle()
  return fx
}

// ---------------------------------------------------------------- 入站过滤

test('runtime: a private message reaches input once and is logged with the sender id', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ text: 'hello\nthere' }))
  await settle()
  assert.deepEqual(fx.inputs, ['hello\nthere'])
  assert.ok(fx.logger.infos().some((message) => /accepted private message from user 1001$/.test(message)))
})

test('runtime: group messages need a real address: mention, text_mention, command, or a reply to the bot', async (t) => {
  const fx = await startFixture(t)
  const mentioned = `@${BOT.username} one`
  const named = 'Dsh Bot two'
  fx.api.push(groupUpdate({ updateId: 10, text: mentioned, entities: [mentionEntity(mentioned)] }))
  fx.api.push(groupUpdate({ updateId: 11, text: named, entities: [textMentionEntity(named, 'Dsh Bot', { id: BOT.id, is_bot: true })] }))
  fx.api.push(groupUpdate({ updateId: 12, text: `/three@${BOT.username}`, entities: [commandEntity(`/three@${BOT.username}`)] }))
  fx.api.push(groupUpdate({ updateId: 13, text: 'four', entities: [], message: { reply_to_message: { message_id: 1, chat: { id: -100500, type: 'supergroup' }, from: { id: BOT.id, is_bot: true } } } }))
  await settle()
  assert.deepEqual(fx.inputs, ['one', 'two', '/three', 'four'])
})

test('runtime: a group message without an address never reaches input', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(groupUpdate({ updateId: 10, text: `hey @${BOT.username}`, entities: [] }))
  fx.api.push(groupUpdate({ updateId: 11, text: 'plain text', entities: [] }))
  fx.api.push(groupUpdate({ updateId: 12, text: `@${BOT.username}`, entities: [mentionEntity(`@${BOT.username}`)] }))
  fx.api.push(groupUpdate({ updateId: 13, text: null }))
  await settle()
  assert.deepEqual(fx.inputs, [])
})

test('runtime: bots, edited messages and service messages never reach input', async (t) => {
  const fx = await startFixture(t)
  fx.api.push({ update_id: 10, message: { ...privateUpdate({ text: 'x' }).message!, from: { id: 999, is_bot: true, first_name: 'B' } } })
  fx.api.push({ update_id: 11, edited_message: privateUpdate({ text: 'edited' }).message } as unknown as TelegramUpdate)
  fx.api.push(privateUpdate({ updateId: 12, text: null, message: { new_chat_members: [] } as unknown as TelegramUpdate['message'] }))
  await settle()
  assert.deepEqual(fx.inputs, [])
})

test('runtime: a batch of updates is delivered in order, one call per bubble', async (t) => {
  const fx = await startFixture(t)
  fx.api.push([privateUpdate({ updateId: 10, text: 'a' }), privateUpdate({ updateId: 11, text: 'b\nc' }), privateUpdate({ updateId: 12, text: 'd' })])
  await settle()
  assert.deepEqual(fx.inputs, ['a', 'b\nc', 'd'])
})

test('runtime: a reply carries a quote block before the body, in one call', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({
    text: 'why?',
    message: { reply_to_message: { message_id: 9, chat: { id: 500, type: 'private' }, text: 'because' } },
  }))
  await settle()
  assert.deepEqual(fx.inputs, ['> because\nwhy?'])
})

test('runtime: users outside allowedUsers are ignored and their id is logged', async (t) => {
  const fx = await startFixture(t, { config: { allowedUsers: ['1001'] } })
  fx.api.push(privateUpdate({ updateId: 10, fromId: 2002, text: 'let me in' }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.ok(fx.logger.warns().some((message) => /ignored message from user 2002: not in allowedUsers/.test(message)))
})

test('runtime: a message sent on behalf of a chat is rejected when allowedUsers is set', async (t) => {
  const fx = await startFixture(t, { config: { allowedUsers: ['1087968824'] } })
  fx.api.push(groupUpdate({
    updateId: 10,
    text: 'thanks',
    entities: [],
    message: {
      sender_chat: { id: -100500, type: 'supergroup' },
      from: { id: 1087968824, is_bot: false, first_name: 'Group' },
      reply_to_message: { message_id: 1, chat: { id: -100500, type: 'supergroup' }, from: { id: BOT.id, is_bot: true } },
    },
  }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.ok(fx.logger.warns().some((message) => /ignored message from a chat/.test(message)))
})

// ---------------------------------------------------------------- 窗口固定

test('runtime: the first valid message pins the output point to its chat', async (t) => {
  const fx = await startFixture(t)
  assert.equal(await fx.runtime.send('too early'), false)
  fx.api.push(privateUpdate({ text: 'hello' }))
  await settle()
  assert.equal(await fx.runtime.send('reply'), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 500)
  assert.equal(fx.api.state.sendCalls.at(-1)?.messageThreadId, null)
})

test('runtime: once pinned, messages from other chats are ignored silently', async (t) => {
  const fx = await pinned(t)
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, fromId: 2002, text: 'elsewhere' }))
  await settle()
  assert.deepEqual(fx.inputs, ['hello'])
  assert.equal(fx.logger.warns().length, 0)
  assert.equal(await fx.runtime.send('reply'), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 500)
})

test('runtime: /set-window-here re-pins from any chat and the receipt goes to that chat', async (t) => {
  const fx = await pinned(t)
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, fromId: 2002, messageId: 77, text: '/set-window-here' }))
  await settle()
  assert.deepEqual(fx.inputs, ['hello'])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text]), [[600, RECEIPT]])
  assert.equal(await fx.runtime.send('reply'), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 600)
})

test('runtime: /set-window-here in a group is the command when addressed to the bot', async (t) => {
  const fx = await startFixture(t)
  const command = `/set-window-here@${BOT.username}`
  fx.api.push(groupUpdate({ updateId: 10, messageId: 77, text: command, entities: [commandEntity(command)], message: { is_topic_message: true, message_thread_id: 42 } }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text, call.messageThreadId]), [[-100500, RECEIPT, 42]])
  // A bare command in a group is not addressed to the bot and changes nothing.
  fx.api.push(groupUpdate({ updateId: 11, text: '/set-window-here', entities: [commandEntity('/set-window-here')] }))
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 1)
})

test('runtime: /set-window-here with arguments, extra text or another case is ordinary input', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: '/set-window-here now' }))
  fx.api.push(privateUpdate({ updateId: 11, text: 'please /set-window-here' }))
  fx.api.push(privateUpdate({ updateId: 12, text: '/Set-Window-Here' }))
  await settle()
  assert.deepEqual(fx.inputs, ['/set-window-here now', 'please /set-window-here', '/Set-Window-Here'])
  assert.equal(fx.api.state.sendCalls.length, 0)
})

test('runtime: /set-window-here as a reply to another message is still the command', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({
    updateId: 10,
    messageId: 77,
    text: '/set-window-here',
    message: { reply_to_message: { message_id: 9, chat: { id: 500, type: 'private' }, text: 'do it here' } },
  }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), [RECEIPT])
})

test('runtime: a user-typed quote line stays part of the body and is not a command', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: '> /set-window-here' }))
  await settle()
  assert.deepEqual(fx.inputs, ['> /set-window-here'])
  assert.equal(fx.api.state.sendCalls.length, 0)
})

test('runtime: two topics of one group are two windows', async (t) => {
  const fx = await startFixture(t)
  const body = `@${BOT.username} hi`
  const topic = (updateId: number, threadId: number) => groupUpdate({
    updateId,
    text: body,
    entities: [mentionEntity(body)],
    message: { is_topic_message: true, message_thread_id: threadId },
  })
  fx.api.push(topic(10, 1))
  await settle()
  assert.deepEqual(fx.inputs, ['hi'])
  fx.api.push(topic(11, 2))
  await settle()
  assert.deepEqual(fx.inputs, ['hi'])
  assert.equal(await fx.runtime.send('reply'), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.messageThreadId, 1)
})

test('runtime: a command from a user outside allowedUsers neither pins nor gets a receipt', async (t) => {
  const fx = await startFixture(t, { config: { allowedUsers: ['1001'] } })
  fx.api.push(privateUpdate({ updateId: 10, fromId: 2002, text: '/set-window-here' }))
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 0)
  assert.equal(await fx.runtime.send('reply'), false)
  fx.api.push(privateUpdate({ updateId: 11, fromId: 1001, text: 'mine' }))
  await settle()
  assert.deepEqual(fx.inputs, ['mine'])
})

test('runtime: a message that is empty after stripping the bot mention does not pin', async (t) => {
  const fx = await startFixture(t)
  const only = `@${BOT.username}`
  fx.api.push(groupUpdate({ updateId: 10, text: only, entities: [mentionEntity(only)] }))
  await settle()
  assert.equal(await fx.runtime.send('reply'), false)
})

test('runtime: repeating the command in the pinned window pins again and still replies', async (t) => {
  const fx = await pinned(t)
  fx.api.push(privateUpdate({ updateId: 10, text: '/set-window-here' }))
  await settle()
  assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), [RECEIPT])
  assert.equal(await fx.runtime.send('reply'), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 500)
})

// ---------------------------------------------------------------- 回执

test('runtime: the receipt quotes the command message only with outboundQuote last-input', async (t) => {
  const fx = await pinned(t, { config: { outboundQuote: 'last-input' } })
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, messageId: 77, text: '/set-window-here' }))
  await settle()
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text, call.replyToMessageId]), [[600, RECEIPT, 77]])
})

test('runtime: a receipt that cannot be sent only logs; the pin stays', async (t) => {
  const fx = await startFixture(t, { apiOptions: { send: (_call, index) => (index === 0 ? fail(403) : ok(_call, index)) } })
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, messageId: 77, text: '/set-window-here' }))
  await settle()
  assert.ok(fx.logger.warns().some((message) => /window receipt was not delivered/.test(message)))
  assert.equal(await fx.runtime.send('reply'), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 600)
})

test('runtime: the receipt never reaches input and has no quote of its own', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({
    updateId: 10,
    messageId: 77,
    text: '/set-window-here',
    message: { reply_to_message: { message_id: 9, chat: { id: 500, type: 'private' }, text: 'quoted' } },
  }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.text, call.replyToMessageId]), [[RECEIPT, null]])
})
