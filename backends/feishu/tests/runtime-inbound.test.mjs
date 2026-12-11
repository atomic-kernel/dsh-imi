import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createMemoryState,
  delay,
  emit,
  groupEvent,
  receiveEvent,
  silentLogger,
  startHarness,
  waitFor,
} from './helpers.mjs'

test('inbound: p2p text goes to core once with internal newlines preserved', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ text: 'hello\nworld' }))
  assert.deepEqual(core, ['hello\nworld'])
})

test('inbound: group message must really mention the bot', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ chatType: 'group', messageId: 'g-literal', text: '@bot hello' }))
  emit(fake, groupEvent({ messageId: 'g-mention', mentions: [] }))
  emit(fake, groupEvent({ messageId: 'g-ok', text: '@_user_1 hello' }))
  assert.deepEqual(core, ['hello'])
})

test('inbound: app senders and the bot itself are ignored', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'app', senderType: 'app', senderId: 'cli_other' }))
  emit(fake, receiveEvent({ messageId: 'self', senderId: 'bot-open' }))
  emit(fake, groupEvent({
    messageId: 'other-bot',
    senderType: 'app',
    mentions: [{ key: '@_user_1', id: { open_id: 'bot-other' } }],
  }))
  assert.deepEqual(core, [])
})

test('inbound: allowedUsers filters both p2p and group by open_id', async (t) => {
  // Separate runtimes: the first accepted message pins the window, so a group
  // message would be "another window" if it shared a runtime with the p2p one.
  const dm = await startHarness(t, { config: { allowedUsers: ['ou-ok'] } })
  emit(dm.fake, receiveEvent({ messageId: 'p2p-bad', senderId: 'ou-bad', text: 'bad' }))
  emit(dm.fake, receiveEvent({ messageId: 'p2p-ok', senderId: 'ou-ok', text: 'ok' }))
  assert.deepEqual(dm.core, ['ok'])

  const group = await startHarness(t, { config: { allowedUsers: ['ou-ok'] } })
  emit(group.fake, groupEvent({ messageId: 'group-bad', senderId: 'ou-bad', text: '@_user_1 bad' }))
  emit(group.fake, groupEvent({ messageId: 'group-ok', senderId: 'ou-ok', text: '@_user_1 ok group' }))
  assert.deepEqual(group.core, ['ok group'])
  assert.ok(group.logger.entries.some((entry) => entry.args[0].includes('(allowedUsers)')))
})

test('inbound: bot mention removed, other mentions preserved, only-mention messages dropped', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, groupEvent({
    messageId: 'multi',
    content: JSON.stringify({ text: '@_user_1 hello @_user_2' }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'bot-open' } },
      { key: '@_user_2', id: { open_id: 'ou-other' }, name: 'other' },
    ],
  }))
  emit(fake, groupEvent({
    messageId: 'only-mention',
    content: JSON.stringify({ text: '@_user_1   ' }),
  }))
  assert.deepEqual(core, ['hello @other'])
})

test('inbound: longest mention key is stripped before its shorter prefix', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, groupEvent({
    messageId: 'keys',
    content: JSON.stringify({ text: '@_user_10 hello' }),
    mentions: [
      { key: '@_user_1', id: { open_id: 'bot-open' } },
      { key: '@_user_10', id: { open_id: 'ou-other' }, name: 'ten' },
    ],
  }))
  assert.deepEqual(core, ['@ten hello'])
})

test('inbound: a group mention of another user never addresses the bot', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, groupEvent({
    messageId: 'other-user',
    content: JSON.stringify({ text: '@_user_1 hello' }),
    mentions: [{ key: '@_user_1', id: { open_id: 'ou-someone' } }],
  }))
  assert.deepEqual(core, [])
})

test('inbound: invalid/empty content and non-text messages are ignored', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'bad-json', content: '{not json' }))
  emit(fake, receiveEvent({ messageId: 'no-text', content: '{"image_key":"img"}' }))
  emit(fake, receiveEvent({ messageId: 'empty', content: '{"text":"   "}' }))
  emit(fake, receiveEvent({ messageId: 'post', messageType: 'post' }))
  emit(fake, receiveEvent({ messageId: 'rich', content: '{"text":123}' }))
  assert.deepEqual(core, [])
})

test('inbound: duplicate message_id is delivered once', async (t) => {
  const { fake, core, state } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'dup', text: 'first' }))
  emit(fake, receiveEvent({ messageId: 'dup', text: 'second' }))
  emit(fake, receiveEvent({ messageId: 'next', text: 'next' }))
  assert.deepEqual(core, ['first', 'next'])
  await delay(0)
  assert.ok(state.saves.some((ids) => ids.includes('dup')))
})

test('inbound: previously seen ids loaded from state are dropped', async (t) => {
  const { fake, core } = await startHarness(t, {
    state: createMemoryState(['om-seen']),
  })
  emit(fake, receiveEvent({ messageId: 'om-seen', text: 'again' }))
  emit(fake, receiveEvent({ messageId: 'om-new', text: 'new' }))
  assert.deepEqual(core, ['new'])
})

test('inbound: events are ignored once stopped, including in-flight quote reads', async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const { runtime, fake, core } = await startHarness(t, {
    fakeOptions: { onGet: () => gate },
  })
  emit(fake, receiveEvent({ messageId: 'om-quote', parentId: 'om-parent', text: 'hello' }))
  await waitFor(() => fake.state.gets.length === 1)

  await runtime.stop()
  release({
    code: 0,
    data: { items: [{ body: { content: JSON.stringify({ text: 'late quote' }) } }] },
  })
  await delay(0)
  assert.deepEqual(core, [])
})

test('inbound: core input failures are logged, never thrown to the dispatcher', async (t) => {
  const logger = silentLogger()
  const { fake } = await startHarness(t, {
    logger,
    sendInput(text) {
      if (text === 'sync throw') throw new Error('boom')
      return Promise.reject(new Error('async boom'))
    },
  })
  emit(fake, receiveEvent({ messageId: 'throw', text: 'sync throw' }))
  emit(fake, receiveEvent({ messageId: 'reject', text: 'reject' }))
  await delay(0)
  assert.ok(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args[0].includes('core input threw: boom')))
  assert.ok(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args[0].includes('core input failed: async boom')))
})
