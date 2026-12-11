import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../src/runtime.mjs'
import { silentLogger } from './helpers.mjs'
import { createFakeClient, emitDm, emitGroup, emitReady } from './helpers.mjs'

async function setup({ allowedUsers = [], outboundQuote = 'none', onSend, sendInput } = {}) {
  const fake = createFakeClient({ onSend })
  const core = []
  const runtime = createRuntime({
    config: { allowedUsers, outboundQuote },
    logger: silentLogger(),
    sendInput: sendInput ?? ((text) => core.push(text)),
    clientFactory: fake.factory,
  })
  await runtime.start()
  emitReady(fake)
  return { runtime, fake, core }
}

test('group: only a real @bot is input; mention stripped before quote', async () => {
  const { runtime, fake, core } = await setup()
  emitGroup(fake, {
    id: 'm1',
    text: '@dshbot /help',
    mentions: ['bot-1'],
    replyTo: { id: 'q1', text: '旧引用' },
  })
  assert.deepEqual(core, ['> 旧引用\n/help'])
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(fake.state.sends[0], {
    kind: 'group',
    groupId: 'g1',
    text: 'out',
    replyTo: undefined,
  })
})

test('group: reply-only, fake @, other users, bot self and empty body are ignored', async () => {
  const { runtime, fake, core } = await setup()
  emitGroup(fake, { id: 'm1', text: '只引用', mentions: [], replyTo: { id: 'q', text: 'x', senderId: 'bot-1' } })
  emitGroup(fake, { id: 'm2', text: '@dshbot hi', mentions: [] })
  emitGroup(fake, { id: 'm3', text: '@bob hi', mentions: ['u-bob'] })
  emitGroup(fake, { id: 'm4', text: '@dshbot hi', mentions: ['bot-1'], senderId: 'bot-1' })
  emitGroup(fake, { id: 'm5', text: '@dshbot   ', mentions: ['bot-1'] })
  assert.deepEqual(core, [])
})

test('group: all bot mentions stripped, other mentions kept', async () => {
  const { fake, core } = await setup()
  emitGroup(fake, {
    id: 'm1',
    text: '@dshbot 你好 @alice，再看下 @dshbot',
    mentions: ['bot-1', 'u-alice'],
  })
  assert.equal(core.length, 1)
  assert.equal(core[0].includes('@dshbot'), false)
  assert.ok(core[0].includes('@alice'))
  assert.ok(core[0].includes('你好'))
})

test('group: token boundaries are respected when stripping', async () => {
  const { fake, core } = await setup()
  emitGroup(fake, {
    id: 'm1',
    text: '@dshbot2 foo@dshbot @dshbot ok',
    mentions: ['bot-1'],
  })
  assert.equal(core.length, 1)
  assert.equal(core[0], '@dshbot2 foo@dshbot  ok')
})

test('group: quote keeps @bot in quoted content', async () => {
  const { fake, core } = await setup()
  emitGroup(fake, {
    id: 'm1',
    text: '@dshbot answer',
    mentions: ['bot-1'],
    replyTo: { id: 'q', text: '@dshbot 原来的问题' },
  })
  assert.deepEqual(core, ['> @dshbot 原来的问题\nanswer'])
})

test('dm: no mention processing and no trim', async () => {
  const { fake, core } = await setup()
  emitDm(fake, { message: { id: 'd1', senderId: 'u2', senderUsername: 'bob', text: '  @dshbot hi  ', mentions: [] } })
  assert.deepEqual(core, ['  @dshbot hi  '])
  emitDm(fake, { message: { id: 'd2', senderId: 'u2', senderUsername: 'bob', text: '   ' } })
  assert.equal(core.length, 1)
  emitDm(fake, { message: { id: 'd3', senderId: 'bot-1', senderUsername: 'dshbot', text: 'self' } })
  assert.equal(core.length, 1)
})

test('allowedUsers filters group and dm by senderUsername', async () => {
  // group (fresh runtime, unpinned): bob rejected, alice accepted
  const group = await setup({ allowedUsers: ['alice'] })
  emitGroup(group.fake, { id: 'm1', senderUsername: 'bob', text: '@dshbot hi', mentions: ['bot-1'] })
  assert.equal(group.core.length, 0)
  emitGroup(group.fake, { id: 'm2', senderUsername: 'alice', text: '@dshbot hi', mentions: ['bot-1'] })
  assert.equal(group.core.length, 1)
  // dm (fresh runtime, unpinned): bob rejected, alice accepted
  const dm = await setup({ allowedUsers: ['alice'] })
  emitDm(dm.fake, { message: { id: 'd1', senderId: 'u2', senderUsername: 'bob', text: 'hi' } })
  assert.equal(dm.core.length, 0)
  emitDm(dm.fake, {
    conversation: { id: 'dm_2', peer: { username: 'alice' } },
    message: { id: 'd2', senderId: 'u3', senderUsername: 'alice', text: 'hi' },
  })
  assert.equal(dm.core.length, 1)
})

test('window stays pinned; only accepted inputs update the quote anchor', async () => {
  const sent = []
  let runtimeRef
  let inCore = false
  const fake = createFakeClient({
    onSend(call) {
      sent.push(call)
      return Promise.resolve({ id: 'x' })
    },
  })
  const core = []
  const runtime = createRuntime({
    config: { allowedUsers: [], outboundQuote: 'last-input' },
    logger: silentLogger(),
    sendInput(text) {
      core.push(text)
      inCore = true
      // The output point must already be the group and the quote id m1.
      void runtimeRef.send('probe').then((ok) => sent.push({ probeOk: ok }))
    },
    clientFactory: fake.factory,
  })
  runtimeRef = runtime
  await runtime.start()
  emitReady(fake)

  emitGroup(fake, { id: 'm1', text: '@dshbot first', mentions: ['bot-1'] })
  assert.equal(inCore, true)
  await new Promise((resolve) => setImmediate(resolve))
  const calls = sent.filter((item) => item.kind)
  assert.deepEqual(calls[0], { kind: 'group', groupId: 'g1', text: 'probe', replyTo: 'm1' })

  emitGroup(fake, { id: 'm2', text: 'only reply', mentions: [], replyTo: { id: 'm1', text: 'first' } })
  assert.equal(core.length, 1)
  assert.equal(await runtime.send('still group'), true)
  const after = sent.filter((item) => item.kind)
  assert.equal(after[1].kind, 'group')
  assert.equal(after[1].replyTo, 'm1')
})

test('one user bubble produces exactly one core input', async () => {
  const { fake, core } = await setup()
  emitGroup(fake, { id: 'm1', text: '@dshbot line1\nline2', mentions: ['bot-1'] })
  assert.equal(core.length, 1)
  assert.ok(core[0].includes('line1\nline2'))
})
