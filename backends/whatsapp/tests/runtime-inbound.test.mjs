import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFakeSessionFactory,
  dmMessage,
  makeRuntimeFixture,
  rawMessage,
  selfMessage,
  silentLogger,
  tick,
  waitFor,
} from './helpers.mjs'

async function openedRuntime(options = {}) {
  const fx = makeRuntimeFixture(options)
  await fx.runtime.start()
  const session = fx.sessions[0]
  session.open()
  await tick()
  return { ...fx, session }
}

test('bootstrap pins the window before core; core sees the pinned remoteJid', async () => {
  const core = []
  let runtimeRef = null
  const fx = makeRuntimeFixture({
    sendInput: (text) => {
      core.push(text)
      // Synchronously enqueue from inside the core input handler; the first
      // valid input has already pinned the window.
      void runtimeRef.send('reply')
    },
  })
  runtimeRef = fx.runtime
  await fx.runtime.start()
  const session = fx.sessions[0]
  session.open()
  await tick()
  session.emitMessage(selfMessage('hello'))
  await waitFor(() => session.sent.length === 1)
  assert.deepEqual(core, ['hello'])
  assert.equal(session.sent[0].jid, '1234567890@s.whatsapp.net')
  await fx.runtime.stop()
})

test('duplicate message ids are delivered once; rejected input does not pin', async () => {
  const fx = await openedRuntime()
  const session = fx.session

  // self-only rejects a normal DM and must not pin a window.
  session.emitMessage(dmMessage('nope', { id: 'DM-1' }))
  await tick()
  assert.equal(await fx.runtime.send('no output'), false)

  const message = selfMessage('once', { id: 'DUP-1' })
  session.emitMessage(message)
  session.emitMessage({ ...message })
  await tick()
  assert.deepEqual(fx.core, ['once'])
  await fx.runtime.stop()
})

test('self-chat outbound echo is suppressed when the reserved messageId returns', async () => {
  let resolveSend
  const pending = new Promise((resolve) => { resolveSend = resolve })
  const fake = createFakeSessionFactory({ sendImpl: () => pending })
  const fx = await openedRuntime({ fakeFactory: fake })
  const session = fx.session
  session.emitMessage(selfMessage('input'))
  await tick()

  const sending = fx.runtime.send('out')
  await waitFor(() => session.sent.length === 1)
  const messageId = session.sent[0].messageId
  assert.match(messageId, /^[0-9A-F]{20}$/)

  session.emitMessage(rawMessage({
    remoteJid: '1234567890@s.whatsapp.net',
    fromMe: true,
    id: messageId,
    message: { conversation: 'out' },
  }))
  await tick()
  assert.deepEqual(fx.core, ['input'])

  resolveSend({ key: { id: messageId } })
  assert.equal(await sending, true)
  await fx.runtime.stop()
})

test('core sync throw/reject is swallowed and does not break runtime', async () => {
  let calls = 0
  const fx = await openedRuntime({
    sendInput: () => {
      calls += 1
      throw new Error('core boom')
    },
  })
  fx.session.emitMessage(selfMessage('one'))
  await tick()
  assert.equal(calls, 1)
  assert.equal(fx.runtime.debugState().ready, true)
  await fx.runtime.stop()
})

test('no core calls after stop; late session events are ignored', async () => {
  const fx = await openedRuntime()
  fx.session.emitMessage(selfMessage('before'))
  await tick()
  assert.deepEqual(fx.core, ['before'])
  await fx.runtime.stop()
  fx.session.emitMessage(selfMessage('after'))
  fx.session.open()
  await tick()
  assert.deepEqual(fx.core, ['before'])
})

test('send does not call core synchronously or asynchronously', async () => {
  let calls = 0
  const fx = await openedRuntime({
    sendInput: () => { calls += 1 },
  })
  fx.session.emitMessage(selfMessage('in'))
  await tick()
  assert.equal(calls, 1)
  assert.equal(await fx.runtime.send('out'), true)
  await tick()
  assert.equal(calls, 1)
  await fx.runtime.stop()
})

test('logger failures never break inbound or send', async () => {
  const logger = {
    info() { throw new Error('log boom') },
    warn() { throw new Error('log boom') },
    error() { throw new Error('log boom') },
    debug() { throw new Error('log boom') },
  }
  const fx = await openedRuntime({ logger })
  fx.session.emitMessage(selfMessage('in'))
  await tick()
  assert.deepEqual(fx.core, ['in'])
  assert.equal(await fx.runtime.send('out'), true)
  await fx.runtime.stop()
})
