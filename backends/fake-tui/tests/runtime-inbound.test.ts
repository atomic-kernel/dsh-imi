import assert from 'node:assert/strict'
import test from 'node:test'
import type { Bubble } from '../../../src/backends.js'
import { directEvent, emitDirect, emitGroup, groupMessage, sentTo, setupRuntime } from './helpers.js'

test('group: only a real @bot is input; the mention is stripped and the quote rides as its own bubble', async () => {
  const { runtime, fake, core, quotes } = await setupRuntime()
  emitGroup(fake, { text: '@dshbot /help', replyTo: { id: 'q1', text: '旧引用' } })
  assert.deepEqual(core, ['/help'])
  assert.deepEqual(quotes, ['旧引用']) // 引用是独立气泡，不加 > 
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(sentTo(fake), [['g1', 'out']])
  // The backend never quotes on the way out.
  assert.deepEqual(fake.state.requests[0]?.data, { groupId: 'g1', text: 'out' })
})

test('group: reply-only, text that merely looks like a mention, other users, the bot itself and an empty body are ignored', async () => {
  const { runtime, fake, core } = await setupRuntime()
  emitGroup(fake, { id: 'm1', text: '只引用', mentions: [], replyTo: { id: 'q', text: 'x' } })
  emitGroup(fake, { id: 'm2', text: '@dshbot hi', mentions: [] }) // the server did not resolve a mention
  emitGroup(fake, { id: 'm3', text: '@bob hi', mentions: ['u-bob'] })
  emitGroup(fake, { id: 'm4', text: '@dshbot hi', mentions: ['bot-1'], senderId: 'bot-1', senderUsername: 'dshbot' })
  emitGroup(fake, { id: 'm5', text: '@dshbot   ', mentions: ['bot-1'] })
  assert.deepEqual(core, [])
  assert.equal(await runtime.send('unpinned'), false) // none of them pinned the window
})

test('group: all bot mentions are stripped, other mentions are kept', async () => {
  const { fake, core } = await setupRuntime()
  emitGroup(fake, { text: '@dshbot 你好 @alice，再看下 @dshbot', mentions: ['bot-1', 'u-alice'] })
  assert.equal(core.length, 1)
  assert.equal(core[0], '你好 @alice，再看下')
})

test('group: token boundaries are respected when stripping', async () => {
  const { fake, core } = await setupRuntime()
  emitGroup(fake, { text: '@dshbot2 foo@dshbot @dshbot ok' })
  assert.deepEqual(core, ['@dshbot2 foo@dshbot  ok'])
})

test('group: a quote keeps @bot inside the quoted content', async () => {
  const { fake, core, quotes } = await setupRuntime()
  emitGroup(fake, { text: '@dshbot answer', replyTo: { id: 'q', text: '@dshbot 原来的问题' } })
  assert.deepEqual(core, ['answer'])
  assert.deepEqual(quotes, ['@dshbot 原来的问题'])
})

test('quote-only: only @bot with a quote is input as an empty bubble plus the quote, and pins; a blank quote is still ignored', async () => {
  const bubbles: Bubble[] = []
  const quotes: Bubble[] = []
  const { runtime, fake } = await setupRuntime({ input: (bubble, quote) => { bubbles.push(bubble); quotes.push(quote) } })
  emitGroup(fake, { id: 'm1', text: '@dshbot', replyTo: { id: 'q', text: 'x' } })
  emitGroup(fake, { id: 'm2', text: '@dshbot', replyTo: { id: 'q', text: '  ' } })
  assert.deepEqual(bubbles, [[]])
  assert.deepEqual(quotes, [[{ type: 'text', text: 'x' }]])
  assert.equal(await runtime.send('out'), true, 'the quoted message alone pins the window')
})

test('quote-only: a blank DM with a quote is input as an empty bubble plus the quote; a blank quote is still ignored', async () => {
  const bubbles: Bubble[] = []
  const quotes: Bubble[] = []
  const { fake } = await setupRuntime({ input: (bubble, quote) => { bubbles.push(bubble); quotes.push(quote) } })
  emitDirect(fake, { message: { id: 'd1', text: '   ', replyTo: { id: 'q', text: 'y' } } })
  emitDirect(fake, { message: { id: 'd2', text: '   ', replyTo: { id: 'q', text: '  ' } } })
  assert.deepEqual(bubbles, [[]])
  assert.deepEqual(quotes, [[{ type: 'text', text: 'y' }]])
})

test('quote: a multi-line quoted message is one quote bubble with its line breaks kept', async () => {
  const { fake, core, quotes } = await setupRuntime()
  emitGroup(fake, { text: '@dshbot 看这里', replyTo: { id: 'q', text: '第一行\n第二行' } })
  assert.deepEqual(core, ['看这里'])
  assert.deepEqual(quotes, ['第一行\n第二行'])
})

test('dm: no mention processing and no trimming; blank DMs and the bot itself are ignored', async () => {
  const { fake, core } = await setupRuntime()
  emitDirect(fake, { message: { id: 'd1', text: '  @dshbot hi  ' } })
  assert.deepEqual(core, ['  @dshbot hi  '])
  emitDirect(fake, { message: { id: 'd2', text: '   ' } })
  emitDirect(fake, { message: { id: 'd3', senderId: 'bot-1', senderUsername: 'dshbot', text: 'self' } })
  assert.deepEqual(core, ['  @dshbot hi  '])
})

test('allowedUsers filters group and direct messages by senderUsername', async () => {
  const group = await setupRuntime({ config: { allowedUsers: ['alice'] } })
  emitGroup(group.fake, { id: 'm1', senderUsername: 'bob', text: '@dshbot hi' })
  assert.deepEqual(group.core, [])
  assert.ok(group.logger.entries.some((entry) => entry.level === 'info' && entry.message.includes('bob')))
  emitGroup(group.fake, { id: 'm2', senderUsername: 'alice', text: '@dshbot hi' })
  assert.deepEqual(group.core, ['hi'])

  const dm = await setupRuntime({ config: { allowedUsers: ['alice'] } })
  emitDirect(dm.fake, { message: { id: 'd1', senderId: 'u2', senderUsername: 'bob', text: 'hi' } })
  assert.deepEqual(dm.core, [])
  emitDirect(dm.fake, {
    conversation: { id: 'dm_bot-1_u3', peer: { id: 'u3', username: 'alice', displayName: 'A' } },
    message: { id: 'd2', senderId: 'u3', senderUsername: 'alice', text: 'hi' },
  })
  assert.deepEqual(dm.core, ['hi'])
})

test('malformed events are dropped without breaking the ones after them', async () => {
  const { fake, core } = await setupRuntime()
  fake.emit('message.new', null)
  fake.emit('message.new', {})
  fake.emit('message.new', { message: { text: 'no ids' } })
  fake.emit('dm.message', { conversation: { id: 'dm_1' }, message: { text: 42 } })
  fake.emit('presence.changed', { username: 'bob', state: 'online' })
  assert.deepEqual(core, [])
  emitGroup(fake, { text: '@dshbot still works' })
  assert.deepEqual(core, ['still works'])
})

test('events that arrive before the bot is logged in are ignored', async () => {
  const { fake, core } = await setupRuntime({ login: false })
  emitGroup(fake, { text: '@dshbot too early' })
  assert.deepEqual(core, [])
  fake.login()
  emitGroup(fake, { text: '@dshbot in time' })
  assert.deepEqual(core, ['in time'])
})

test('one user bubble produces exactly one input, however many lines it has', async () => {
  const { fake, core } = await setupRuntime()
  emitGroup(fake, { text: '@dshbot line1\nline2\n\nline4' })
  assert.equal(core.length, 1)
  assert.equal(core[0], 'line1\nline2\n\nline4')
})

test('builders produce the documented message shapes', () => {
  assert.equal(groupMessage().mentions[0], 'bot-1')
  assert.equal(directEvent().message.conversationId, 'dm_bot-1_u2')
})
