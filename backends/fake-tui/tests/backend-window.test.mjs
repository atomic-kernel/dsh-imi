import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../src/runtime.mjs'
import { createFakeClient, delay, emitDm, emitGroup, emitReady, silentLogger } from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'

async function setup({
  allowedUsers = [],
  outboundQuote = 'none',
  onSend,
  sendDeadlineMs = 30_000,
  replyDeadlineMs,
} = {}) {
  const fake = createFakeClient({ onSend })
  const core = []
  const runtime = createRuntime({
    config: { allowedUsers, outboundQuote },
    logger: silentLogger(),
    sendInput: (text) => core.push(text),
    clientFactory: fake.factory,
    sendDeadlineMs,
    replyDeadlineMs,
  })
  await runtime.start()
  emitReady(fake)
  return { runtime, fake, core }
}

function calls(fake) {
  return fake.state.sends.map((call) => [call.kind === 'group' ? call.groupId : call.conversationId, call.text])
}

test('window: bootstrap pins on first valid input; filtered messages never pin', async () => {
  const { runtime, fake, core } = await setup()
  // None of these are valid inputs — none pin the window.
  emitGroup(fake, { id: 'a1', senderId: 'bot-1', text: '@dshbot self', mentions: ['bot-1'] })
  emitGroup(fake, { id: 'a2', text: 'plain text', mentions: [] })
  emitGroup(fake, { id: 'a3', text: '@dshbot   ', mentions: ['bot-1'] })
  assert.deepEqual(core, [])
  assert.equal(fake.state.sends.length, 0)
  assert.equal(await runtime.send('x'), false) // still unpinned

  // First valid input pins g2; g1 becomes "another window" and is ignored.
  emitGroup(fake, { id: 'm1', groupId: 'g2', text: '@dshbot first', mentions: ['bot-1'] })
  assert.deepEqual(core, ['first'])
  emitGroup(fake, { id: 'm2', text: '@dshbot from g1', mentions: ['bot-1'] })
  assert.deepEqual(core, ['first'])
  assert.equal(fake.state.sends.length, 0) // silent ignore: no reply, no error bubble
  assert.equal(await runtime.send('out'), true)
  assert.ok(fake.state.sends.every((call) => call.groupId === 'g2'))
})

test('window: command pins, replies, and never reaches input', async () => {
  const { runtime, fake, core } = await setup()
  emitGroup(fake, { id: 'm1', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  await delay(5)
  assert.deepEqual(core, [])
  assert.deepEqual(fake.state.sends, [
    { kind: 'group', groupId: 'g1', text: REPLY, replyTo: undefined },
  ])
  // The pinned window now accepts normal input.
  emitGroup(fake, { id: 'm2', text: '@dshbot hello', mentions: ['bot-1'] })
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('ok'), true)
  assert.equal(fake.state.sends.at(-1).groupId, 'g1')
})

test('window: re-pin from another window; same-window no-op re-pin also replies', async () => {
  const { runtime, fake, core } = await setup()
  emitGroup(fake, { id: 'm1', text: '@dshbot seed', mentions: ['bot-1'] }) // pins g1
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here', mentions: ['bot-1'] }) // re-pin g2
  emitGroup(fake, { id: 'm3', groupId: 'g2', text: '@dshbot /set-window-here', mentions: ['bot-1'] }) // no-op re-pin g2
  await delay(5)
  assert.deepEqual(core, ['seed'])
  assert.deepEqual(calls(fake), [
    ['g2', REPLY],
    ['g2', REPLY],
  ])
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(calls(fake).at(-1), ['g2', 'out'])
})

test('window: quoted command body is the command; DM matches on trimmed body', async () => {
  const { fake, core } = await setup()
  emitGroup(fake, {
    id: 'm1',
    text: '@dshbot /set-window-here',
    mentions: ['bot-1'],
    replyTo: { id: 'q1', text: '旧消息' },
  })
  await delay(5)
  assert.deepEqual(core, []) // the platform quote never turns it into normal input
  assert.deepEqual(calls(fake), [['g1', REPLY]])
  // DM body is untrimmed by the dsh-tui rule; command matching trims.
  emitDm(fake, { message: { id: 'd1', text: '  /set-window-here  ' } })
  await delay(5)
  assert.deepEqual(core, [])
  assert.deepEqual(calls(fake).at(-1), ['dm_1', REPLY])
})

test('window: hand-typed quote lines, args, multiline and case never match', async () => {
  const { runtime, fake, core } = await setup()
  emitGroup(fake, { id: 'm0', text: '@dshbot seed', mentions: ['bot-1'] }) // pins g1
  emitGroup(fake, { id: 'm1', text: '@dshbot > quoted\n/set-window-here', mentions: ['bot-1'] })
  emitGroup(fake, { id: 'm2', text: '@dshbot /set-window-here now', mentions: ['bot-1'] })
  emitGroup(fake, { id: 'm3', text: '@dshbot /set-window-here\nsecond line', mentions: ['bot-1'] })
  emitGroup(fake, { id: 'm4', text: '@dshbot /Set-Window-Here', mentions: ['bot-1'] })
  await delay(5)
  assert.deepEqual(core, [
    'seed',
    '> quoted\n/set-window-here',
    '/set-window-here now',
    '/set-window-here\nsecond line',
    '/Set-Window-Here',
  ])
  assert.equal(fake.state.sends.length, 0) // no replies for non-commands
  assert.equal(await runtime.send('ok'), true)
  assert.deepEqual(calls(fake).at(-1), ['g1', 'ok']) // window unchanged
})

test('window: reply waits for the in-flight send; it is the new window first bubble', async () => {
  const deferred = []
  const { runtime, fake } = await setup({
    onSend(call) {
      return new Promise((resolve, reject) => deferred.push({ call, resolve, reject }))
    },
  })
  emitGroup(fake, { id: 'm1', text: '@dshbot seed', mentions: ['bot-1'] }) // pins g1
  const slow = runtime.send('slow') // in flight to g1
  await delay(5)
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  await delay(5)
  assert.equal(deferred.length, 1) // the reply is queued behind the in-flight send
  deferred[0].resolve({ id: 'x' })
  assert.equal(await slow, true)
  await delay(5)
  assert.equal(deferred.length, 2)
  assert.deepEqual(deferred[1].call, { kind: 'group', groupId: 'g2', text: REPLY, replyTo: undefined })
  deferred[1].resolve({ id: 'x' })
  const after = runtime.send('after')
  await delay(5)
  assert.deepEqual(deferred[2].call.groupId, 'g2')
  deferred[2].resolve({ id: 'x' })
  assert.equal(await after, true)
})

test('window: hung reply gives up at its deadline; the chain is not stalled', async () => {
  const { runtime, fake } = await setup({
    replyDeadlineMs: 20,
    onSend(call) {
      if (call.text === REPLY) return new Promise(() => {}) // never settles
      return Promise.resolve({ id: 'x' })
    },
  })
  emitGroup(fake, { id: 'm1', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  await delay(60) // reply deadline (20ms) passes
  const ok = await runtime.send('still works')
  assert.equal(ok, true)
  assert.deepEqual(calls(fake).at(-1), ['g1', 'still works'])
})

test('window: multiple commands — replies in chain order, final pin is the last command', async () => {
  const { runtime, fake, core } = await setup()
  emitGroup(fake, { id: 'm1', text: '@dshbot seed', mentions: ['bot-1'] }) // pins g1
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  emitDm(fake, { message: { id: 'd1', text: '/set-window-here' } })
  emitGroup(fake, { id: 'm3', groupId: 'g3', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  await delay(10)
  assert.deepEqual(core, ['seed'])
  assert.deepEqual(calls(fake), [
    ['g2', REPLY],
    ['dm_1', REPLY],
    ['g3', REPLY],
  ])
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(calls(fake).at(-1), ['g3', 'out'])
})

test('window: allowedUsers rejects the command — outsiders cannot hijack the pin', async () => {
  const { runtime, fake, core } = await setup({ allowedUsers: ['alice'] })
  emitGroup(fake, { id: 'm1', senderUsername: 'bob', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  emitDm(fake, { message: { id: 'd1', senderId: 'u2', senderUsername: 'bob', text: '/set-window-here' } })
  await delay(5)
  assert.deepEqual(core, [])
  assert.equal(fake.state.sends.length, 0)
  assert.equal(await runtime.send('x'), false) // still unpinned
  emitGroup(fake, { id: 'm2', senderUsername: 'alice', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  await delay(5)
  assert.deepEqual(calls(fake), [['g1', REPLY]])
  assert.equal(await runtime.send('x'), true)
})

test('stop: send queued behind a hung reply settles false and is never delivered', async () => {
  const { runtime, fake } = await setup({
    replyDeadlineMs: 60_000,
    onSend(call) {
      if (call.text === REPLY) return new Promise(() => {}) // hung reply
      return Promise.resolve({ id: 'x' })
    },
  })
  emitGroup(fake, { id: 'm1', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  await delay(5)
  const queued = runtime.send('queued') // queued behind the hung reply
  await runtime.stop() // stop signal unblocks the reply; the queued op skips
  assert.equal(await queued, false)
  assert.equal(fake.state.sends.filter((call) => call.text === 'queued').length, 0)
})

test('stop: reply queued behind an in-flight send is never attempted', async () => {
  const deferred = []
  const { runtime, fake } = await setup({
    onSend(call) {
      return new Promise((resolve, reject) => {
        deferred.push({ call, resolve, reject })
        fake.state.pending.push({ resolve, reject })
      })
    },
  })
  emitGroup(fake, { id: 'm1', text: '@dshbot seed', mentions: ['bot-1'] }) // pins g1
  const slow = runtime.send('slow') // in flight
  await delay(5)
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  await runtime.stop() // settles slow=false, then the queued reply op skips
  assert.equal(await slow, false)
  assert.deepEqual(calls(fake), [['g1', 'slow']]) // the reply was never attempted
})

test('stop: command after stop is ignored — no pin move, no reply', async () => {
  const { runtime, fake, core } = await setup()
  emitGroup(fake, { id: 'm1', text: '@dshbot seed', mentions: ['bot-1'] }) // pins g1
  await runtime.stop()
  emitGroup(fake, { id: 'm2', groupId: 'g2', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  emitDm(fake, { message: { id: 'd1', text: '/set-window-here' } })
  await delay(5)
  assert.deepEqual(core, ['seed'])
  assert.equal(fake.state.sends.length, 0) // no reply, no pin move
})

test('send: deadline fires during queue wait — dispatch is skipped, settles false', async () => {
  const { runtime, fake } = await setup({
    sendDeadlineMs: 50,
    replyDeadlineMs: 5_000,
    onSend(call) {
      if (call.text === REPLY) return delay(80).then(() => ({ id: 'x' })) // slow reply
      return Promise.resolve({ id: 'x' })
    },
  })
  emitGroup(fake, { id: 'm1', text: '@dshbot /set-window-here', mentions: ['bot-1'] })
  const queued = runtime.send('late') // deadline 50ms; its op starts after the 80ms reply
  assert.equal(await queued, false)
  assert.equal(fake.state.sends.filter((call) => call.text === 'late').length, 0)
  // The chain stays healthy.
  const after = await runtime.send('after')
  assert.equal(after, true)
  assert.deepEqual(calls(fake).at(-1), ['g1', 'after'])
})
