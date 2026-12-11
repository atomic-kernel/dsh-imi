import test from 'node:test'
import assert from 'node:assert/strict'

import { c2c, emitMessage, group, startRuntime } from './helpers.mjs'

test('inbound: c2c message goes straight to core', async (t) => {
  const { core, fake } = await startRuntime(t)
  emitMessage(fake, c2c({ content: 'hello\nworld' }))
  assert.deepEqual(core, ['hello\nworld'])
})

test('inbound: c2c preserves leading/trailing whitespace and mention-like text', async (t) => {
  const { core, fake } = await startRuntime(t)
  emitMessage(fake, c2c({ content: '  @bot-1 hi  ' }))
  assert.deepEqual(core, ['  @bot-1 hi  '])
})

test('inbound: group without a real @bot is ignored (literal @bot is not a mention)', async (t) => {
  const { core, fake } = await startRuntime(t)
  emitMessage(
    fake,
    group({
      messageId: 'g-literal',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '@bot-1 hi',
      mentions: [],
    }),
  )
  emitMessage(
    fake,
    group({
      messageId: 'g-reply',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '只有引用',
      mentions: [],
      refMsgIdx: 'old',
      msgElements: [{ content: 'old text' }],
    }),
  )
  assert.deepEqual(core, [])
})

test('inbound: group addressed via raw event type, is_you or <@!id>', async (t) => {
  const { core, fake, logger } = await startRuntime(t)

  emitMessage(
    fake,
    group({
      messageId: 'g-raw',
      rawEventType: 'GROUP_AT_MESSAGE_CREATE',
      content: 'raw event',
      mentions: [],
    }),
  )
  emitMessage(
    fake,
    group({
      messageId: 'g-is-you',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: 'is you',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  emitMessage(
    fake,
    group({
      messageId: 'g-token',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '<@!bot-1> token',
      mentions: [],
    }),
  )

  assert.deepEqual(core, ['raw event', 'is you', 'token'])
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('accepted group message')))
})

test('inbound: ready/resumed bot id and appId can address <@!id> tokens', async (t) => {
  const { core, fake } = await startRuntime(t, {
    readyData: { user: { id: 'bot-ready' } },
  })
  emitMessage(
    fake,
    group({
      messageId: 'g-ready',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '<@!bot-ready> hello',
      mentions: [],
    }),
  )
  emitMessage(
    fake,
    group({
      messageId: 'g-appid',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '<@!app-1> app',
      mentions: [],
    }),
  )
  assert.deepEqual(core, ['hello', 'app'])

  const resumed = await startRuntime(t, { autoReady: false })
  emitMessage(
    resumed.fake,
    group({
      messageId: 'g-before',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '<@!bot-resumed> x',
      mentions: [],
    }),
  )
  assert.deepEqual(resumed.core, [])
  resumed.fake.handlers.get('resumed')({ user: { id: 'bot-resumed' } })
  emitMessage(
    resumed.fake,
    group({
      messageId: 'g-after',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '<@!bot-resumed> x',
      mentions: [],
    }),
  )
  assert.deepEqual(resumed.core, ['x'])
})

test('inbound: all bot mentions are stripped, other mentions and @text kept', async (t) => {
  const { core, fake } = await startRuntime(t)
  emitMessage(
    fake,
    group({
      messageId: 'g-multi',
      content: '<@!bot-1> 你好 <@!bot-2> @alice <@!user-9>',
      mentions: [
        { id: 'bot-1', is_you: true },
        { id: 'bot-2', bot: true },
        { id: 'user-9' },
      ],
    }),
  )
  assert.equal(core.length, 1)
  const text = core[0]
  assert.equal(text.includes('<@!bot-1>'), false)
  assert.equal(text.includes('<@!bot-2>'), false)
  assert.ok(text.includes('@alice'))
  assert.ok(text.includes('<@!user-9>'))
  assert.ok(text.includes('你好'))
})

test('inbound: quote is assembled after stripping live-body bot mentions', async (t) => {
  const { core, fake } = await startRuntime(t)
  emitMessage(
    fake,
    group({
      messageId: 'g-quote',
      content: '<@!bot-1> answer',
      mentions: [{ id: 'bot-1', is_you: true }],
      refMsgIdx: 'q-1',
      msgElements: [{ content: '@bot 原来的问题\n第二行' }],
    }),
  )
  assert.deepEqual(core, ['> @bot 原来的问题\n> 第二行\nanswer'])
})

test('inbound: attachment-only quote is omitted and bot self/empty bodies are ignored', async (t) => {
  const { core, fake } = await startRuntime(t)
  emitMessage(
    fake,
    group({
      messageId: 'g-attach',
      content: '<@!bot-1> 看这个',
      mentions: [{ id: 'bot-1', is_you: true }],
      refMsgIdx: 'q-attach',
      msgElements: [{ attachments: [{ content_type: 'image/png', url: 'https://x' }] }],
    }),
  )
  emitMessage(fake, c2c({ messageId: 'self', senderId: 'bot-1', content: 'self' }))
  emitMessage(fake, c2c({ messageId: 'empty', content: '   ' }))
  emitMessage(
    fake,
    group({
      messageId: 'only-mention',
      content: '<@!bot-1>   ',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.deepEqual(core, ['看这个'])
})

test('inbound: allowedUsers filters both c2c and group by openid', async (t) => {
  // One runtime per chat: the window pin is chat-level.
  const dm = await startRuntime(t, { config: { allowedUsers: ['user-ok'] } })
  emitMessage(dm.fake, c2c({ messageId: 'c-bad', senderId: 'user-bad', content: 'bad' }))
  emitMessage(dm.fake, c2c({ messageId: 'c-ok', senderId: 'user-ok', content: 'ok' }))
  assert.deepEqual(dm.core, ['ok'])

  const grp = await startRuntime(t, { config: { allowedUsers: ['user-ok'] } })
  emitMessage(
    grp.fake,
    group({
      messageId: 'g-bad',
      senderId: 'user-bad',
      content: '<@!bot-1> bad',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  emitMessage(
    grp.fake,
    group({
      messageId: 'g-ok',
      senderId: 'user-ok',
      content: '<@!bot-1> ok group',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.deepEqual(grp.core, ['ok group'])
})

test('inbound: duplicate messageId is dropped by LRU dedupe', async (t) => {
  const { core, fake } = await startRuntime(t)
  emitMessage(fake, c2c({ messageId: 'dup', content: 'first' }))
  emitMessage(fake, c2c({ messageId: 'dup', content: 'second' }))
  emitMessage(fake, c2c({ messageId: 'next', content: 'next' }))
  assert.deepEqual(core, ['first', 'next'])
})

test('inbound: non c2c/group kinds and missing senders are ignored', async (t) => {
  const { core, fake } = await startRuntime(t)
  emitMessage(fake, c2c({ kind: 'guild', messageId: 'kind' }))
  emitMessage(fake, c2c({ kind: 'dm', messageId: 'kind2' }))
  emitMessage(fake, c2c({ messageId: 'nosender', senderId: '', author: undefined }))
  assert.deepEqual(core, [])
})

test('inbound: sendInput failures are logged and never thrown to the SDK', async (t) => {
  const { fake, logger } = await startRuntime(t, {
    sendInput(text) {
      if (text === 'sync throw') throw new Error('boom')
      return Promise.reject(new Error('async boom'))
    },
  })
  emitMessage(fake, c2c({ messageId: 'throw', content: 'sync throw' }))
  emitMessage(fake, c2c({ messageId: 'reject', content: 'reject' }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('core input threw')))
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('core input failed')))
})
