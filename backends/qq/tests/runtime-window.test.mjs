// Window pinning (/set-window-here) for the QQ backend: command interception,
// pinned-window filtering, the backend-originated receipt on the shared serial
// chain, passive msg_id accounting and stop draining. Contract §15 + impl §2-§4.

import test from 'node:test'
import assert from 'node:assert/strict'

import { c2c, emitMessage, group, startRuntime, waitFor } from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sent(fake) {
  return fake.state.sends.map((entry) => ({
    scope: entry.target.scope,
    targetId: entry.target.targetId,
    msgId: entry.target.msgId,
    content: entry.content,
  }))
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async (t) => {
  const { runtime, fake, core } = await startRuntime(t)

  // None of these are valid inputs, so none pins the window.
  emitMessage(fake, c2c({ messageId: 'w-self', senderId: 'bot-1', content: 'self' }))
  emitMessage(
    fake,
    group({
      messageId: 'w-noat',
      rawEventType: 'GROUP_MESSAGE_CREATE',
      content: '@bot-1 literal',
      mentions: [],
    }),
  )
  emitMessage(
    fake,
    group({
      messageId: 'w-empty',
      content: '<@!bot-1>   ',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.deepEqual(core, [])
  assert.equal(await runtime.send('unpinned'), false) // still unpinned: no output point

  // First valid input pins group-2; the later DM becomes "another window".
  emitMessage(
    fake,
    group({
      messageId: 'w-first',
      groupOpenid: 'group-2',
      content: '<@!bot-1> first',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.deepEqual(core, ['first'])
  emitMessage(fake, c2c({ messageId: 'w-dm', content: 'from dm' }))
  assert.deepEqual(core, ['first'])
  assert.equal(fake.state.sends.length, 0) // silent ignore: no reply, no error bubble

  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(sent(fake), [
    { scope: 'group', targetId: 'group-2', msgId: 'w-first', content: 'out' },
  ])
})

test('window: command pins and replies without input; same-window no-op and DM whitespace', async (t) => {
  const { fake, core } = await startRuntime(t)

  emitMessage(
    fake,
    group({
      messageId: 'cmd-g',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await waitFor(() => fake.state.sends.length === 1)
  assert.deepEqual(core, []) // the command never reaches input()
  assert.deepEqual(sent(fake), [
    { scope: 'group', targetId: 'group-2', msgId: 'cmd-g', content: REPLY },
  ])

  // Same-window (no-op) re-pin still replies.
  emitMessage(
    fake,
    group({
      messageId: 'cmd-g2',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await waitFor(() => fake.state.sends.length === 2)
  assert.deepEqual(sent(fake).at(-1), {
    scope: 'group',
    targetId: 'group-2',
    msgId: 'cmd-g2',
    content: REPLY,
  })

  // DM body is deliberately not trimmed, so matching must use body.trim().
  emitMessage(fake, c2c({ messageId: 'cmd-d', senderId: 'user-9', content: '  /set-window-here  ' }))
  await waitFor(() => fake.state.sends.length === 3)
  assert.deepEqual(core, [])
  assert.deepEqual(sent(fake).at(-1), {
    scope: 'c2c',
    targetId: 'user-9',
    msgId: 'cmd-d',
    content: REPLY,
  })

  // The DM is the pinned window now.
  emitMessage(fake, c2c({ messageId: 'dm-1', senderId: 'user-9', content: 'hello' }))
  assert.deepEqual(core, ['hello'])
})

test('window: other-window input is silently ignored and never refreshes the anchor', async (t) => {
  const { runtime, fake, core } = await startRuntime(t)

  emitMessage(fake, c2c({ messageId: 'dm-seed', senderId: 'user-1', content: 'seed' }))
  assert.deepEqual(core, ['seed'])

  emitMessage(
    fake,
    group({
      messageId: 'g-other',
      groupOpenid: 'group-9',
      content: '<@!bot-1> hijack',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.deepEqual(core, ['seed']) // no input()
  assert.equal(fake.state.sends.length, 0) // no reply, no notice

  // The ignored message must not become the passive msg_id anchor.
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(sent(fake), [
    { scope: 'c2c', targetId: 'user-1', msgId: 'dm-seed', content: 'out' },
  ])
})

test('window: a quoted body that is the command matches; hand-typed "> " lines do not', async (t) => {
  const { fake, core } = await startRuntime(t)

  emitMessage(
    fake,
    group({
      messageId: 'q-cmd',
      groupOpenid: 'group-3',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
      refMsgIdx: 'old-id',
      msgElements: [{ content: '旧消息' }],
    }),
  )
  await waitFor(() => fake.state.sends.length === 1)
  assert.deepEqual(core, []) // the platform quote never turns it into normal input
  assert.deepEqual(sent(fake), [
    { scope: 'group', targetId: 'group-3', msgId: 'q-cmd', content: REPLY },
  ])

  // A user-typed "> " line is part of the body: not a command, normal input.
  emitMessage(
    fake,
    group({
      messageId: 'q-hand',
      groupOpenid: 'group-3',
      content: '<@!bot-1> > quoted\n/set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.deepEqual(core, ['> quoted\n/set-window-here'])
})

test('window: args/multiline/case variants are ordinary input in the pinned window', async (t) => {
  const { runtime, fake, core } = await startRuntime(t)

  emitMessage(fake, c2c({ messageId: 'v-seed', content: 'seed' }))
  const variants = [
    '  /set-window-here now  ',
    '/set-window-here\nsecond line',
    '/Set-Window-Here',
  ]
  emitMessage(fake, c2c({ messageId: 'v-1', content: variants[0] }))
  emitMessage(fake, c2c({ messageId: 'v-2', content: variants[1] }))
  emitMessage(fake, c2c({ messageId: 'v-3', content: variants[2] }))

  assert.deepEqual(core, ['seed', ...variants]) // originals reach input unchanged
  assert.equal(fake.state.sends.length, 0) // no receipt for non-commands
  assert.equal(await runtime.send('ok'), true)
  assert.deepEqual(fake.state.sends[0].target, {
    scope: 'c2c',
    targetId: 'user-1',
    msgId: 'v-3',
  })
})

test('window: the receipt waits for the in-flight send — new window first bubble', async (t) => {
  const deferred = []
  const { runtime, fake } = await startRuntime(t, {
    config: { sendTimeoutMs: 500 },
    onSend(target, content) {
      return new Promise((resolve, reject) => deferred.push({ target, content, resolve, reject }))
    },
  })

  emitMessage(fake, c2c({ messageId: 'seed', content: 'seed' }))
  const slow = runtime.send('slow')
  await waitFor(() => deferred.length === 1)
  assert.deepEqual(deferred[0].target, { scope: 'c2c', targetId: 'user-1', msgId: 'seed' })

  emitMessage(
    fake,
    group({
      messageId: 'cmd',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await delay(5)
  assert.equal(deferred.length, 1) // the receipt is queued behind the in-flight send

  deferred[0].resolve({ id: 'ok' })
  assert.equal(await slow, true)
  await waitFor(() => deferred.length === 2)
  assert.deepEqual(deferred[1].target, { scope: 'group', targetId: 'group-2', msgId: 'cmd' })
  assert.equal(deferred[1].content, REPLY)
  deferred[1].resolve({ id: 'ok' })

  // The receipt consumed the command msg_id slot; the next send continues on it.
  await waitFor(() => fake.state.sends.length >= 2)
  const after = runtime.send('after')
  await waitFor(() => deferred.length === 3)
  assert.deepEqual(deferred[2].target, { scope: 'group', targetId: 'group-2', msgId: 'cmd' })
  deferred[2].resolve({ id: 'ok' })
  assert.equal(await after, true)
})

test('window: a hung receipt is abandoned at its deadline; the chain keeps working', async (t) => {
  const { runtime, fake } = await startRuntime(t, {
    replyTimeoutMs: 20,
    onSend(target, content) {
      if (content === REPLY) return new Promise(() => {}) // never settles
      return Promise.resolve({ id: 'ok' })
    },
  })

  emitMessage(fake, c2c({ messageId: 'cmd', content: '/set-window-here' }))
  await delay(60) // receipt deadline (20ms) passes
  assert.equal(await runtime.send('still works'), true)
  assert.deepEqual(fake.state.sends.at(-1).target, {
    scope: 'c2c',
    targetId: 'user-1',
    msgId: 'cmd',
  })
})

test('window: a failed receipt only logs — the pin is not rolled back', async (t) => {
  const { runtime, fake, logger } = await startRuntime(t, {
    onSend(target, content) {
      if (content === REPLY) return Promise.reject(new Error('proactive denied'))
      return Promise.resolve({ id: 'ok' })
    },
  })

  emitMessage(
    fake,
    group({
      messageId: 'cmd',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await waitFor(() => fake.state.sends.length === 1)
  await waitFor(() => logger.entries.some((entry) => entry.args[0].includes('window reply abandoned')))
  assert.equal(await runtime.send('after'), true)
  assert.deepEqual(fake.state.sends.at(-1).target, {
    scope: 'group',
    targetId: 'group-2',
    msgId: 'cmd',
  })
})

test('window: receipt + sends share the command msg_id passive budget (no double count)', async (t) => {
  const { runtime, fake } = await startRuntime(t)
  emitMessage(
    fake,
    group({
      messageId: 'cmd',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await waitFor(() => fake.state.sends.length === 1)
  assert.equal(fake.state.sends[0].target.msgId, 'cmd') // receipt slot 1

  for (let index = 0; index < 5; index += 1) {
    assert.equal(await runtime.send(`bubble-${index}`), true)
  }
  // Slots 2-5 stay passive; the 6th physical bubble falls back to proactive.
  assert.deepEqual(
    fake.state.sends.map((entry) => entry.target.msgId),
    ['cmd', 'cmd', 'cmd', 'cmd', 'cmd', undefined],
  )
})

test('window: after a cross-window re-pin the old window anchor is not reused', async (t) => {
  const { runtime, fake } = await startRuntime(t)

  emitMessage(fake, c2c({ messageId: 'old-anchor', content: 'seed' }))
  assert.equal(await runtime.send('first'), true)
  assert.deepEqual(fake.state.sends[0].target, {
    scope: 'c2c',
    targetId: 'user-1',
    msgId: 'old-anchor',
  })

  emitMessage(
    fake,
    group({
      messageId: 'cmd',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await waitFor(() => fake.state.sends.length === 2)
  assert.equal(fake.state.sends[1].target.msgId, 'cmd')

  assert.equal(await runtime.send('second'), true)
  assert.deepEqual(fake.state.sends[2].target, {
    scope: 'group',
    targetId: 'group-2',
    msgId: 'cmd',
  })
})

test('window: normal input refreshes only the passive anchor, never the window', async (t) => {
  const { runtime, fake, core } = await startRuntime(t)

  emitMessage(fake, c2c({ messageId: 'm1', content: 'one' }))
  emitMessage(fake, c2c({ messageId: 'm2', content: 'two' }))
  assert.deepEqual(core, ['one', 'two'])

  assert.equal(await runtime.send('a'), true)
  assert.equal(fake.state.sends[0].target.msgId, 'm2') // newest pinned-window input

  emitMessage(
    fake,
    group({
      messageId: 'g1',
      groupOpenid: 'group-9',
      content: '<@!bot-1> nope',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.equal(await runtime.send('b'), true)
  assert.deepEqual(fake.state.sends[1].target, {
    scope: 'c2c',
    targetId: 'user-1',
    msgId: 'm2',
  })
})

test('window: multiple commands — receipts in chain order; final pin is the last command', async (t) => {
  const { runtime, fake, core } = await startRuntime(t)

  emitMessage(fake, c2c({ messageId: 'seed', content: 'seed' }))
  emitMessage(
    fake,
    group({
      messageId: 'c1',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  emitMessage(fake, c2c({ messageId: 'c2', senderId: 'user-7', content: '/set-window-here' }))
  emitMessage(
    fake,
    group({
      messageId: 'c3',
      groupOpenid: 'group-3',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await waitFor(() => fake.state.sends.length === 3)

  assert.deepEqual(core, ['seed'])
  assert.deepEqual(
    fake.state.sends.map((entry) => [entry.target.scope, entry.target.targetId, entry.target.msgId]),
    [
      ['group', 'group-2', 'c1'],
      ['c2c', 'user-7', 'c2'],
      ['group', 'group-3', 'c3'],
    ],
  )

  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(fake.state.sends.at(-1).target, {
    scope: 'group',
    targetId: 'group-3',
    msgId: 'c3',
  })
})

test('window: a deadline that fires while queued skips dispatch and settles false', async (t) => {
  let releaseReply
  const { runtime, fake } = await startRuntime(t, {
    config: { sendTimeoutMs: 50 },
    replyTimeoutMs: 5_000,
    onSend(target, content) {
      if (content === REPLY) {
        return new Promise((resolve) => {
          releaseReply = () => resolve({ id: 'ok' })
        })
      }
      return Promise.resolve({ id: 'ok' })
    },
  })

  emitMessage(fake, c2c({ messageId: 'cmd', content: '/set-window-here' }))
  await waitFor(() => typeof releaseReply === 'function')
  const queued = runtime.send('late') // deadline 50ms, its op waits behind the receipt
  assert.equal(await queued, false)
  assert.equal(fake.state.sends.filter((entry) => entry.content === 'late').length, 0)

  releaseReply()
  const after = await runtime.send('after')
  assert.equal(after, true)
  assert.equal(fake.state.sends.at(-1).content, 'after')
})

test('window: allowedUsers rejects the command — outsiders cannot hijack the pin', async (t) => {
  const { runtime, fake, core } = await startRuntime(t, {
    config: { allowedUsers: ['user-ok'] },
  })

  emitMessage(fake, c2c({ messageId: 'bad-dm', senderId: 'user-bad', content: '/set-window-here' }))
  emitMessage(
    fake,
    group({
      messageId: 'bad-group',
      senderId: 'user-bad',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await delay(5)
  assert.deepEqual(core, [])
  assert.equal(fake.state.sends.length, 0)
  assert.equal(await runtime.send('x'), false) // still unpinned

  emitMessage(fake, c2c({ messageId: 'ok-dm', senderId: 'user-ok', content: '/set-window-here' }))
  await waitFor(() => fake.state.sends.length === 1)
  assert.equal(await runtime.send('x'), true)
})

test('stop: a send queued behind a hung receipt settles false and is never delivered', async (t) => {
  const { runtime, fake } = await startRuntime(t, {
    config: { sendTimeoutMs: 60_000 },
    replyTimeoutMs: 60_000,
    onSend(target, content) {
      if (content === REPLY) return new Promise(() => {}) // hung receipt
      return Promise.resolve({ id: 'ok' })
    },
  })

  emitMessage(fake, c2c({ messageId: 'cmd', content: '/set-window-here' }))
  await waitFor(() => fake.state.sends.length === 1)
  const queued = runtime.send('queued') // queued behind the hung receipt
  await runtime.stop()
  assert.equal(await queued, false)
  assert.equal(fake.state.sends.filter((entry) => entry.content === 'queued').length, 0)
})

test('stop: a receipt queued behind a hung send is never attempted', async (t) => {
  const deferred = []
  const { runtime, fake } = await startRuntime(t, {
    config: { sendTimeoutMs: 60_000 },
    onSend(target, content) {
      return new Promise((resolve, reject) => deferred.push({ target, content, resolve, reject }))
    },
  })

  emitMessage(fake, c2c({ messageId: 'seed', content: 'seed' }))
  const slow = runtime.send('slow')
  await waitFor(() => deferred.length === 1)
  emitMessage(
    fake,
    group({
      messageId: 'cmd',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.equal(deferred.length, 1) // receipt is queued behind the in-flight send

  await runtime.stop()
  assert.equal(await slow, false)
  assert.equal(deferred.length, 1) // the receipt was never attempted
  assert.equal(fake.state.sends.length, 1)
})

test('stop: commands after stop are ignored — no pin move, no receipt', async (t) => {
  const { runtime, fake, core } = await startRuntime(t)

  emitMessage(fake, c2c({ messageId: 'seed', content: 'seed' }))
  const handler = fake.handlers.get('message')
  await runtime.stop()

  handler({}, c2c({ messageId: 'cmd-dm', content: '/set-window-here' }))
  handler(
    {},
    group({
      messageId: 'cmd-group',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await delay(5)
  assert.deepEqual(core, ['seed'])
  assert.equal(fake.state.sends.length, 0)
})
