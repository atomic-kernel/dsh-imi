// Window pinning (/set-window-here) for the WhatsApp backend: command
// interception, pinned-window filtering, the backend-originated receipt on the
// shared serial chain and stop draining. Contract §15 + impl §2-§4.

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFakeSessionFactory,
  dmMessage,
  groupMessage,
  makeRuntimeFixture,
  quoteMessage,
  rawMessage,
  selfMessage,
  silentLogger,
  tick,
  waitFor,
} from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const SELF_JID = '1234567890@s.whatsapp.net'
const DM_JID = '5550001111@s.whatsapp.net'
const OUTSIDER_JID = '5550009999@s.whatsapp.net'
const GROUP_JID = '120363000000000000@g.us'

async function opened(options = {}) {
  const fixture = makeRuntimeFixture(options)
  await fixture.runtime.start()
  const session = fixture.sessions[0]
  session.open()
  await tick()
  return { ...fixture, session }
}

function sent(session) {
  return session.sent.map((entry) => ({ jid: entry.jid, text: entry.text }))
}

function deferredSend() {
  const calls = []
  return {
    calls,
    sendImpl(_session, entry) {
      return new Promise((resolve, reject) => {
        calls.push({ ...entry, resolve, reject })
      })
    },
  }
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async () => {
  const fx = await opened({ config: { accessMode: 'open' } })
  const { session } = fx

  // None of these are valid inputs, so none pins the window.
  session.emitMessage(groupMessage('plain text', { id: 'f-1', mentioned: false }))
  session.emitMessage(groupMessage('@1234567890', { id: 'f-2' })) // body empty after strip
  session.emitMessage(rawMessage({
    remoteJid: DM_JID,
    fromMe: true,
    id: 'f-3',
    message: { conversation: 'not a self-chat' },
  }))
  session.emitMessage(rawMessage({
    remoteJid: 'status@broadcast',
    fromMe: true,
    id: 'f-4',
    message: { conversation: 'status' },
  }))
  await tick()
  assert.deepEqual(fx.core, [])
  assert.equal(await fx.runtime.send('unpinned'), false) // still unpinned

  // First valid input pins the self-chat with no receipt.
  session.emitMessage(selfMessage('first', { id: 'm-1' }))
  await tick()
  assert.deepEqual(fx.core, ['first'])
  assert.equal(session.sent.length, 0)

  // Other windows are silently ignored: no input(), no reply, no notice.
  session.emitMessage(dmMessage('from dm', { id: 'm-2' }))
  session.emitMessage(groupMessage('@1234567890 from group', { id: 'm-3' }))
  await tick()
  assert.deepEqual(fx.core, ['first'])
  assert.equal(session.sent.length, 0)

  assert.equal(await fx.runtime.send('out'), true)
  assert.deepEqual(sent(session), [{ jid: SELF_JID, text: 'out' }])
  await fx.runtime.stop()
})

test('window: command pins, replies, and never reaches input', async () => {
  const fx = await opened()
  fx.session.emitMessage(selfMessage('/set-window-here', { id: 'cmd-1' }))
  await waitFor(() => fx.session.sent.length === 1)
  assert.deepEqual(fx.core, [])
  assert.deepEqual(sent(fx.session), [{ jid: SELF_JID, text: REPLY }])
  assert.match(fx.session.sent[0].messageId, /^[0-9A-F]{20}$/)

  // The pinned window now accepts normal input.
  fx.session.emitMessage(selfMessage('hello', { id: 'm-1' }))
  await tick()
  assert.deepEqual(fx.core, ['hello'])
  assert.equal(await fx.runtime.send('out'), true)
  assert.equal(fx.session.sent.at(-1).jid, SELF_JID)
  await fx.runtime.stop()
})

test('window: re-pin from another window; same-window no-op re-pin also replies', async () => {
  const fx = await opened({ config: { accessMode: 'open' } })

  fx.session.emitMessage(selfMessage('seed', { id: 'seed' })) // pins self
  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'cmd-dm-1' })) // re-pin dm
  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'cmd-dm-2' })) // no-op re-pin dm
  await waitFor(() => fx.session.sent.length === 2)

  assert.deepEqual(fx.core, ['seed'])
  assert.deepEqual(sent(fx.session), [
    { jid: DM_JID, text: REPLY },
    { jid: DM_JID, text: REPLY },
  ])
  assert.equal(await fx.runtime.send('out'), true)
  assert.deepEqual(sent(fx.session).at(-1), { jid: DM_JID, text: 'out' })
  await fx.runtime.stop()
})

test('window: quoted command body matches; a hand-typed "> " line does not', async () => {
  const fx = await opened()

  // The platform quote never hides the command: matching uses the live body.
  fx.session.emitMessage(quoteMessage({
    id: 'cmd-q',
    text: '/set-window-here',
    quoted: '旧消息',
  }))
  await waitFor(() => fx.session.sent.length === 1)
  assert.deepEqual(fx.core, [])
  assert.deepEqual(sent(fx.session), [{ jid: SELF_JID, text: REPLY }])

  // A user-typed "> " line is part of the body, so this is ordinary input.
  fx.session.emitMessage(selfMessage('> quoted\n/set-window-here', { id: 'm-hand' }))
  await tick()
  assert.deepEqual(fx.core, ['> quoted\n/set-window-here'])
  assert.equal(fx.session.sent.length, 1) // no second receipt
  await fx.runtime.stop()
})

test('window: args/multiline/case variants are ordinary input in the pinned window', async () => {
  const fx = await opened()
  fx.session.emitMessage(selfMessage('seed', { id: 'seed' }))
  const variants = [
    '/set-window-here now',
    '/set-window-here\nsecond line',
    '/Set-Window-Here',
  ]
  variants.forEach((text, index) => {
    fx.session.emitMessage(selfMessage(text, { id: `v-${index}` }))
  })
  await tick()
  assert.deepEqual(fx.core, ['seed', ...variants]) // originals reach input
  assert.equal(fx.session.sent.length, 0) // no receipt for non-commands
  assert.equal(await fx.runtime.send('ok'), true)
  assert.equal(fx.session.sent.at(-1).jid, SELF_JID)
  await fx.runtime.stop()
})

test('window: the receipt waits for the in-flight send — new window first bubble', async () => {
  const deferred = deferredSend()
  const fake = createFakeSessionFactory({ sendImpl: deferred.sendImpl })
  const fx = await opened({ fakeFactory: fake, config: { accessMode: 'open' } })

  fx.session.emitMessage(selfMessage('seed', { id: 'seed' }))
  const slow = fx.runtime.send('slow') // in flight to the old window
  await waitFor(() => deferred.calls.length === 1)
  assert.deepEqual(
    [deferred.calls[0].jid, deferred.calls[0].text],
    [SELF_JID, 'slow'],
  )

  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'cmd-dm' }))
  await tick()
  assert.equal(deferred.calls.length, 1) // the receipt is queued behind the send

  deferred.calls[0].resolve({ key: { id: 'slow-id' } })
  assert.equal(await slow, true)
  await waitFor(() => deferred.calls.length === 2)
  assert.deepEqual(
    [deferred.calls[1].jid, deferred.calls[1].text],
    [DM_JID, REPLY],
  )
  deferred.calls[1].resolve({ key: { id: 'reply-id' } })

  const after = fx.runtime.send('after')
  await waitFor(() => deferred.calls.length === 3)
  assert.deepEqual(
    [deferred.calls[2].jid, deferred.calls[2].text],
    [DM_JID, 'after'],
  )
  deferred.calls[2].resolve({ key: { id: 'after-id' } })
  assert.equal(await after, true)
  await fx.runtime.stop()
})

test('window: a hung receipt is abandoned at its deadline; the chain keeps working', async () => {
  const fake = createFakeSessionFactory({
    sendImpl: (_session, { text }) => (text === REPLY
      ? new Promise(() => {})
      : Promise.resolve({ key: { id: 'ok' } })),
  })
  const fx = await opened({
    fakeFactory: fake,
    config: { sendTimeoutMs: 200 },
    runtimeOptions: { replyTimeoutMs: 20 },
  })

  fx.session.emitMessage(selfMessage('/set-window-here', { id: 'cmd' }))
  await waitFor(() => fx.session.sent.length === 1) // receipt attempted and hung
  const timer = fx.scheduler.timers.find((entry) => entry.ms === 20)
  assert.ok(timer)
  fx.scheduler.run(timer)
  await tick()

  assert.equal(await fx.runtime.send('still works'), true)
  assert.deepEqual(sent(fx.session).at(-1), { jid: SELF_JID, text: 'still works' })
  await fx.runtime.stop()
})

test('window: stop skips a send queued behind a hung receipt (settles false)', async () => {
  const fake = createFakeSessionFactory({
    sendImpl: (_session, { text }) => (text === REPLY
      ? new Promise(() => {})
      : Promise.resolve({ key: { id: 'ok' } })),
  })
  const fx = await opened({
    fakeFactory: fake,
    config: { sendTimeoutMs: 60_000 },
    runtimeOptions: { replyTimeoutMs: 60_000 },
  })

  fx.session.emitMessage(selfMessage('/set-window-here', { id: 'cmd' }))
  await waitFor(() => fx.session.sent.length === 1)
  const queued = fx.runtime.send('queued')
  await fx.runtime.stop()

  assert.equal(await queued, false)
  assert.equal(fx.session.sent.filter((entry) => entry.text === 'queued').length, 0)
})

test('window: stop drops a receipt queued behind an in-flight send', async () => {
  const deferred = deferredSend()
  const fake = createFakeSessionFactory({ sendImpl: deferred.sendImpl })
  const fx = await opened({ fakeFactory: fake, config: { accessMode: 'open' } })

  fx.session.emitMessage(selfMessage('seed', { id: 'seed' }))
  const slow = fx.runtime.send('slow')
  await waitFor(() => deferred.calls.length === 1)
  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'cmd-dm' }))
  await tick()
  assert.equal(deferred.calls.length, 1) // receipt queued, not attempted

  await fx.runtime.stop()
  assert.equal(await slow, false)
  assert.equal(deferred.calls.length, 1)
  assert.deepEqual(fx.session.sent.map((entry) => entry.text), ['slow'])
})

test('window: multiple commands — receipts in chain order; final pin is the last', async () => {
  const fx = await opened({ config: { accessMode: 'open' } })

  fx.session.emitMessage(selfMessage('seed', { id: 'seed' }))
  fx.session.emitMessage(selfMessage('/set-window-here', { id: 'cmd-self' }))
  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'cmd-dm' }))
  fx.session.emitMessage(groupMessage('/set-window-here', { id: 'cmd-group' }))
  await waitFor(() => fx.session.sent.length === 3)

  assert.deepEqual(fx.core, ['seed'])
  assert.deepEqual(sent(fx.session), [
    { jid: SELF_JID, text: REPLY },
    { jid: DM_JID, text: REPLY },
    { jid: GROUP_JID, text: REPLY },
  ])
  assert.equal(await fx.runtime.send('out'), true)
  assert.deepEqual(sent(fx.session).at(-1), { jid: GROUP_JID, text: 'out' })
  await fx.runtime.stop()
})

test('window: a deadline that fires while queued skips dispatch (D8, no damage)', async () => {
  let releaseReply
  const fake = createFakeSessionFactory({
    sendImpl: (_session, { text }) => {
      if (text === REPLY) {
        return new Promise((resolve) => {
          releaseReply = () => resolve({ key: { id: 'reply-id' } })
        })
      }
      return Promise.resolve({ key: { id: 'ok' } })
    },
  })
  const fx = await opened({
    fakeFactory: fake,
    config: { accessMode: 'open', sendTimeoutMs: 50 },
    runtimeOptions: { replyTimeoutMs: 5_000 },
  })

  fx.session.emitMessage(selfMessage('seed', { id: 'seed' }))
  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'cmd-dm' }))
  await waitFor(() => typeof releaseReply === 'function') // hung receipt
  const generationBefore = fx.runtime.debugState().generation

  const queued = fx.runtime.send('late') // queued behind the receipt
  const timer = fx.scheduler.timers.find((entry) => entry.ms === 50)
  assert.ok(timer)
  fx.scheduler.run(timer)
  assert.equal(await queued, false)
  assert.equal(fx.session.sent.filter((entry) => entry.text === 'late').length, 0)
  assert.equal(fx.runtime.debugState().generation, generationBefore)
  assert.equal(fx.runtime.debugState().ready, true)

  releaseReply()
  assert.equal(await fx.runtime.send('after'), true)
  assert.equal(fx.session.sent.at(-1).text, 'after')
  await fx.runtime.stop()
})

test('window: allowedUsers rejects the command — outsiders cannot hijack the pin', async () => {
  const fx = await opened({
    config: { accessMode: 'allowlist', allowedUsers: [DM_JID] },
  })

  fx.session.emitMessage(rawMessage({
    remoteJid: OUTSIDER_JID,
    id: 'bad-cmd',
    message: { conversation: '/set-window-here' },
  }))
  await tick()
  assert.deepEqual(fx.core, [])
  assert.equal(fx.session.sent.length, 0)
  assert.equal(await fx.runtime.send('x'), false) // still unpinned

  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'ok-cmd' }))
  await waitFor(() => fx.session.sent.length === 1)
  assert.deepEqual(sent(fx.session), [{ jid: DM_JID, text: REPLY }])
  assert.equal(await fx.runtime.send('x'), true)
  await fx.runtime.stop()
})

test('window: send still returns false before any pin', async () => {
  const fx = await opened()
  assert.equal(await fx.runtime.send('x'), false)
  await fx.runtime.stop()
})

test('window: other-window input is silently ignored and never moves the pin', async () => {
  const fx = await opened({ config: { accessMode: 'open' } })

  fx.session.emitMessage(selfMessage('seed', { id: 'seed' }))
  fx.session.emitMessage(dmMessage('hijack', { id: 'dm-1' }))
  fx.session.emitMessage(groupMessage('@1234567890 hijack', { id: 'g-1' }))
  await tick()
  assert.deepEqual(fx.core, ['seed'])
  assert.equal(fx.session.sent.length, 0) // no reply, no notice

  assert.equal(await fx.runtime.send('out'), true)
  assert.deepEqual(sent(fx.session), [{ jid: SELF_JID, text: 'out' }])
  await fx.runtime.stop()
})

test('window: commands after stop are ignored — no pin move, no receipt', async () => {
  const fx = await opened({ config: { accessMode: 'open' } })
  fx.session.emitMessage(selfMessage('seed', { id: 'seed' }))
  await fx.runtime.stop()

  fx.session.emitMessage(selfMessage('/set-window-here', { id: 'late-self' }))
  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'late-dm' }))
  await tick()
  assert.deepEqual(fx.core, ['seed'])
  assert.equal(fx.session.sent.length, 0)
})

test('window: a failed receipt only logs — the pin is not rolled back', async () => {
  const logger = silentLogger()
  const fake = createFakeSessionFactory({
    sendImpl: (_session, { text }) => (text === REPLY
      ? Promise.reject(Object.assign(new Error('denied'), { code: 'SEND_FAILED' }))
      : Promise.resolve({ key: { id: 'ok' } })),
  })
  const fx = await opened({
    fakeFactory: fake,
    logger,
    config: { accessMode: 'open' },
  })

  fx.session.emitMessage(selfMessage('seed', { id: 'seed' }))
  fx.session.emitMessage(dmMessage('/set-window-here', { id: 'cmd-dm' }))
  await waitFor(() => logger.entries.some(
    (entry) => entry.args[0].includes('window reply abandoned'),
  ))
  assert.equal(await fx.runtime.send('after'), true)
  assert.deepEqual(sent(fx.session).at(-1), { jid: DM_JID, text: 'after' })
  await fx.runtime.stop()
})

test('window: receipt echo with the requested messageId is suppressed (self-chat)', async () => {
  const fx = await opened()
  fx.session.emitMessage(selfMessage('/set-window-here', { id: 'cmd' }))
  await waitFor(() => fx.session.sent.length === 1)
  const requestedId = fx.session.sent[0].messageId

  fx.session.emitMessage(rawMessage({
    remoteJid: SELF_JID,
    fromMe: true,
    id: requestedId,
    message: { conversation: REPLY },
  }))
  await tick()
  assert.deepEqual(fx.core, [])
  await fx.runtime.stop()
})

test('window: receipt echo with a server-returned id is also suppressed', async () => {
  const fake = createFakeSessionFactory({
    sendImpl: async () => ({ key: { id: 'SERVER-ALT' } }),
  })
  const fx = await opened({ fakeFactory: fake })
  fx.session.emitMessage(selfMessage('/set-window-here', { id: 'cmd' }))
  await waitFor(() => fx.session.sent.length === 1)
  await tick()

  fx.session.emitMessage(rawMessage({
    remoteJid: SELF_JID,
    fromMe: true,
    id: 'SERVER-ALT',
    message: { conversation: REPLY },
  }))
  await tick()
  assert.deepEqual(fx.core, [])
  await fx.runtime.stop()
})

test('window: a group command pins the group and receipts to the group jid', async () => {
  const fx = await opened({ config: { accessMode: 'open' } })
  fx.session.emitMessage(groupMessage('/set-window-here', { id: 'cmd-group' }))
  await waitFor(() => fx.session.sent.length === 1)
  assert.deepEqual(fx.core, [])
  assert.deepEqual(sent(fx.session), [{ jid: GROUP_JID, text: REPLY }])

  assert.equal(await fx.runtime.send('out'), true)
  assert.deepEqual(sent(fx.session).at(-1), { jid: GROUP_JID, text: 'out' })
  await fx.runtime.stop()
})

test('window: normal input in the pinned window refreshes nothing but input', async () => {
  const fx = await opened({ config: { accessMode: 'open' } })
  fx.session.emitMessage(selfMessage('one', { id: 'm-1' }))
  fx.session.emitMessage(selfMessage('two', { id: 'm-2' }))
  fx.session.emitMessage(dmMessage('other', { id: 'm-3' }))
  await tick()
  assert.deepEqual(fx.core, ['one', 'two'])

  assert.equal(await fx.runtime.send('a'), true)
  assert.equal(await fx.runtime.send('b'), true)
  assert.deepEqual(sent(fx.session), [
    { jid: SELF_JID, text: 'a' },
    { jid: SELF_JID, text: 'b' },
  ])
  await fx.runtime.stop()
})
