import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BOT,
  botCommandEntity,
  createFakeApi,
  groupUpdate,
  makeFixture,
  mentionEntity,
  privateUpdate,
  startFixture,
  tick,
  waitFor,
} from './helpers.mjs'

function updatesBatch() {
  const mentionText = `@${BOT.username} mention text`
  return [
    privateUpdate({ updateId: 200, messageId: 1, text: 'private hello' }),
    groupUpdate({
      updateId: 201,
      messageId: 2,
      text: mentionText,
      entities: [mentionEntity(mentionText)],
    }),
    groupUpdate({
      updateId: 202,
      messageId: 3,
      text: 'text mention',
      entities: [{ type: 'text_mention', offset: 0, length: 4, user: { id: BOT.id } }],
    }),
    groupUpdate({
      updateId: 203,
      messageId: 4,
      text: `/status@${BOT.username}`,
      entities: [botCommandEntity(`/status@${BOT.username}`)],
    }),
    groupUpdate({
      updateId: 204,
      messageId: 5,
      text: 'reply body',
      entities: [],
      message: { reply_to_message: { from: { id: BOT.id }, text: 'quoted' } },
    }),
    groupUpdate({ updateId: 205, messageId: 6, text: `@${BOT.username} no entities`, entities: [] }),
    privateUpdate({ updateId: 206, messageId: 7, fromId: BOT.id }),
    privateUpdate({ updateId: 207, messageId: 8, text: null, message: { photo: [{ file_id: 'p' }] } }),
    privateUpdate({ updateId: 208, messageId: 9, message: { chat: { id: 1, type: 'channel' } } }),
    privateUpdate({ updateId: 209, messageId: 10, message: { from: { id: 5, is_bot: true } } }),
  ]
}

test('runtime inbound: filters updates and delivers the first pinned-window bubble', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 200 } })
  fixture.api.pushUpdates(updatesBatch())

  await waitFor(() => fixture.core.length === 1)
  // The private update comes first and pins chat 500; every valid group update
  // in the same batch belongs to another window and is silently ignored.
  assert.deepEqual(fixture.core, ['private hello'])
  assert.equal(fixture.state.state.cursor, 210)
  assert.deepEqual(fixture.state.state.seen, [200, 201, 202, 203, 204, 205, 206, 207, 208, 209])
  assert.ok(fixture.state.state.saves.length >= 1)
  assert.ok(fixture.logger.entries.some((entry) => entry.args[0].includes('accepted private')))
  for (const entry of fixture.logger.entries) {
    assert.equal(entry.args.join(' ').includes('private hello'), false)
    assert.equal(entry.args.join(' ').includes('accepted group'), false)
  }
})

test('runtime inbound: group addressing forms are accepted in the pinned window', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 200 } })
  fixture.api.pushUpdates(updatesBatch().slice(1)) // group batch only

  await waitFor(() => fixture.core.length === 4)
  assert.deepEqual(fixture.core, [
    'mention text',
    'text mention',
    '/status',
    '> quoted\nreply body',
  ])
})

test('runtime inbound: duplicate update ids are ignored within and across batches', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 5 } })
  const update = privateUpdate({ updateId: 6, messageId: 60, text: 'only once' })
  fixture.api.pushUpdates([update, update])
  await waitFor(() => fixture.core.length === 1)
  assert.deepEqual(fixture.core, ['only once'])

  fixture.api.pushUpdates([update])
  await tick()
  await tick()
  assert.equal(fixture.core.length, 1)
  assert.equal(fixture.state.state.cursor, 7)
  assert.deepEqual(fixture.state.state.seen, [6])
})

test('runtime inbound: seen state suppresses redelivery after restart', async (t) => {
  const fixture = await startFixture(t, {
    stateOptions: { cursor: 11, seen: [10] },
  })
  fixture.api.pushUpdates([privateUpdate({ updateId: 10, messageId: 100, text: 'old' })])
  await tick()
  await tick()
  assert.deepEqual(fixture.core, [])

  fixture.api.pushUpdates([privateUpdate({ updateId: 11, messageId: 101, text: 'new' })])
  await waitFor(() => fixture.core.length === 1)
  assert.deepEqual(fixture.core, ['new'])
})

test('runtime inbound: allowedUsers filters by Telegram user id', async (t) => {
  const fixture = await startFixture(t, {
    config: { allowedUsers: ['1001'] },
    stateOptions: { cursor: 30 },
  })
  fixture.api.pushUpdates([
    privateUpdate({ updateId: 30, messageId: 1, fromId: 1001, text: 'allowed' }),
    privateUpdate({ updateId: 31, messageId: 2, fromId: 1002, text: 'denied' }),
  ])
  await waitFor(() => fixture.core.length === 1)
  assert.deepEqual(fixture.core, ['allowed'])
  assert.ok(fixture.logger.entries.some((entry) => entry.args[0].includes('allowedUsers')))
})

test('runtime inbound: pinned window exists before core runs', async (t) => {
  let runtime = null
  const replies = []
  const fixture = await startFixture(t, {
    stateOptions: { cursor: 40 },
    sendInput: (text) => {
      fixture.core.push(text)
      replies.push(runtime.send('reply from core'))
    },
  })
  runtime = fixture.runtime

  fixture.api.pushUpdates([privateUpdate({ updateId: 40, messageId: 41, text: 'hello' })])
  await waitFor(() => replies.length === 1)
  assert.equal(await replies[0], true)
  assert.equal(fixture.api.state.sendCalls.length, 1)
  const call = fixture.api.state.sendCalls[0]
  assert.equal(call.chatId, 500)
  assert.equal(call.text, 'reply from core')
  assert.equal(call.messageThreadId, undefined)
  assert.equal(call.replyToMessageId, undefined)
  assert.ok(call.timeoutMs > 0)
})

test('runtime inbound: stop blocks a poll result that arrives afterwards', async (t) => {
  let deliver = null
  const api = {
    async getMe() {
      return BOT
    },
    async getWebhookInfo() {
      return { url: '' }
    },
    async sendMessage() {
      return { message_id: 1 }
    },
    getUpdates({ offset }) {
      if (offset === -1) return Promise.resolve([])
      return new Promise((resolve) => {
        deliver = resolve
      })
    },
  }
  const fixture = makeFixture({ api: { api } })
  const core = fixture.core
  await fixture.runtime.start()
  await waitFor(() => deliver !== null)

  await fixture.runtime.stop()
  deliver([privateUpdate({ updateId: 50, text: 'too late' })])
  await tick()
  await tick()
  assert.deepEqual(core, [])
  assert.equal(await fixture.runtime.send('after stop'), false)
})

test('runtime inbound: pinned topic thread id reaches send routing', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 60 } })
  fixture.api.pushUpdates([
    groupUpdate({
      updateId: 60,
      messageId: 61,
      chatId: -100777,
      text: `@${BOT.username} topic hi`,
      message: { message_thread_id: 12 },
    }),
  ])
  await waitFor(() => fixture.core.length === 1)
  assert.equal(await fixture.runtime.send('topic reply'), true)
  assert.equal(fixture.api.state.sendCalls[0].chatId, -100777)
  assert.equal(fixture.api.state.sendCalls[0].messageThreadId, 12)
})

test('runtime inbound: empty polling batches do not move the cursor', async (t) => {
  const api = createFakeApi()
  const fixture = await startFixture(t, {
    api,
    stateOptions: { cursor: 5 },
  })
  api.pushUpdates([])
  await waitFor(() => api.state.getUpdatesCalls.length >= 2)
  assert.equal(fixture.state.state.cursor, 5)
  assert.equal(fixture.state.state.saves.length, 0)
})
