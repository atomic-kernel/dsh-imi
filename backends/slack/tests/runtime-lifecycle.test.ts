import assert from 'node:assert/strict'
import test from 'node:test'

import { textBubble } from '../../shared/src/bubble.js'
import { SlackApiError } from '../src/api.js'
import {
  BOT_USER_ID,
  HELLO,
  WSS_URL,
  dm,
  envelope,
  hangUntilAborted,
  makeFixture,
  settle,
  startFixture,
  type TestHooks,
} from './helpers.js'

function slackError(method: string, status: number | undefined, code: string): SlackApiError {
  return new SlackApiError(code, `slack ${method} failed (HTTP ${status ?? 'network'}): ${code}`, { status })
}

/** Start the runtime without completing the handshake; returns once the socket exists. */
async function started(t: TestHooks, options: Parameters<typeof makeFixture>[0] = {}): Promise<ReturnType<typeof makeFixture>> {
  const fixture = makeFixture(options)
  await fixture.runtime.start()
  await settle()
  t.after(() => fixture.runtime.stop())
  return fixture
}

test('lifecycle: a rejected bot token fails start', async () => {
  const rejected = makeFixture({ apiOptions: { auth: () => Promise.reject(slackError('auth.test', 200, 'invalid_auth')) } })
  await assert.rejects(rejected.runtime.start(), /the bot token was rejected \(slack auth\.test failed \(HTTP 200\): invalid_auth\); check the environment variable/)
  const noUserId = makeFixture({ apiOptions: { auth: () => Promise.resolve({ userId: '', teamId: 'T1', scopes: [] }) } })
  await assert.rejects(noUserId.runtime.start(), /the bot token was rejected \(auth\.test returned no user_id\)/)
  assert.equal(await rejected.runtime.send(textBubble('x')), false)
  assert.equal(rejected.state.openCalls, 0, 'no connection is attempted without a bot id')
})

test('lifecycle: missing bot scopes are reported as a warning', async (t) => {
  const fixture = await started(t, { apiOptions: { auth: () => Promise.resolve({ userId: BOT_USER_ID, teamId: 'T1', scopes: ['chat:write'] }) } })
  assert.ok(fixture.logger.warns().some((line) => /missing Slack scopes: app_mentions:read, im:history, files:read, files:write/.test(line)))
  const unknown = await started(t, { apiOptions: { auth: () => Promise.resolve({ userId: BOT_USER_ID, teamId: 'T1', scopes: [] }) } })
  assert.equal(unknown.logger.warns().length, 0, 'without the header nothing is claimed')
})

test('lifecycle: a transient apps.connections.open failure is retried with backoff and a hint', async (t) => {
  let calls = 0
  const fixture = await started(t, {
    apiOptions: {
      open: () => {
        calls += 1
        return calls === 1 ? Promise.reject(slackError('apps.connections.open', 500, 'internal_error')) : Promise.resolve(WSS_URL)
      },
    },
  })
  assert.equal(fixture.state.openCalls, 1)
  assert.ok(fixture.logger.warns().some((line) => /apps\.connections\.open failed.*will retry.*Socket Mode.*connections:write.*login\/check\.js/.test(line)), fixture.logger.warns().join('\n'))
  assert.equal(fixture.clock.pending(), 1, 'waiting for the backoff')
  await fixture.clock.advance(5)
  assert.equal(fixture.state.openCalls, 2)
  assert.equal(fixture.sockets.length, 1)
  await fixture.runtime.stop()
})

test('lifecycle: stop during the start-up token check leaves no warning behind', async () => {
  const fixture = makeFixture({ apiOptions: { auth: (_call, signal) => hangUntilAborted(signal) } })
  const starting = fixture.runtime.start()
  await settle()
  await fixture.runtime.stop()
  await starting
  assert.deepEqual(fixture.logger.warns(), [], 'an aborted check is not a failure')
  assert.equal(fixture.state.openCalls, 0, 'no connection is attempted after stop')
  assert.equal(await fixture.runtime.send(textBubble('x')), false)
})

test('lifecycle: token and configuration errors while opening the connection are fatal', async (t) => {
  for (const failure of [slackError('apps.connections.open', 200, 'invalid_auth'), slackError('apps.connections.open', 200, 'not_allowed_token_type'), slackError('apps.connections.open', 403, 'invalid_auth')]) {
    const fixture = await started(t, { apiOptions: { open: () => Promise.reject(failure) } })
    assert.ok(fixture.logger.warns().some((line) => line.startsWith('[dsh-imi:backend:slack] fatal: apps.connections.open failed')), fixture.logger.warns().join('\n'))
    await fixture.clock.advance(1_000)
    assert.equal(fixture.state.openCalls, 1, 'no retry after a fatal error')
    await fixture.runtime.stop()
  }
  const notWss = await started(t, { apiOptions: { open: () => Promise.resolve('https://slack.com/link') } })
  assert.ok(notWss.logger.warns().some((line) => /fatal: apps\.connections\.open returned a non-wss url/.test(line)))
  await notWss.clock.advance(1_000)
  assert.equal(notWss.sockets.length, 0)
  await notWss.runtime.stop()
})

test('lifecycle: a socket closed by the server is replaced through a fresh apps.connections.open', async (t) => {
  const fixture = await started(t)
  const first = fixture.sockets[0]
  first?.frame(HELLO)
  await settle()
  assert.ok(fixture.logger.infos().some((line) => line.includes('ready as')))
  first?.serverClose(1006, '')
  await settle()
  assert.ok(fixture.logger.warns().some((line) => /socket closed \(1006\); will reconnect/.test(line)))
  assert.equal(fixture.state.openCalls, 1, 'the backoff comes first')
  await fixture.clock.advance(5)
  assert.equal(fixture.state.openCalls, 2)
  assert.equal(fixture.sockets.length, 2)
  assert.equal(fixture.sockets[1]?.url, WSS_URL, 'the URL comes from the new call')
  fixture.sockets[1]?.frame(HELLO)
  await settle()
  assert.equal(fixture.logger.infos().filter((line) => line.includes('ready as')).length, 2)
  // After a successful hello the backoff starts over from the first step.
  fixture.sockets[1]?.serverClose()
  await settle()
  await fixture.clock.advance(5)
  assert.equal(fixture.state.openCalls, 3)
  await fixture.runtime.stop()
})

test('lifecycle: a disconnect frame closes the socket and reconnects, except for link_disabled', async (t) => {
  const fixture = await started(t)
  fixture.sockets[0]?.frame(HELLO)
  fixture.sockets[0]?.frame({ type: 'disconnect', reason: 'warning' })
  await settle()
  assert.equal(fixture.sockets[0]?.closeCalls[0]?.code, 4000)
  await fixture.clock.advance(5)
  assert.equal(fixture.state.openCalls, 2)
  fixture.sockets[1]?.frame(HELLO)
  fixture.sockets[1]?.frame({ type: 'disconnect', reason: 'link_disabled' })
  await settle()
  assert.ok(fixture.logger.warns().some((line) => /fatal: Socket Mode was disabled/.test(line)))
  await fixture.clock.advance(1_000)
  assert.equal(fixture.state.openCalls, 2, 'no reconnect after link_disabled')
  await fixture.runtime.stop()
})

test('lifecycle: a close whose reason mentions link_disabled is fatal too', async (t) => {
  const fixture = await started(t)
  fixture.sockets[0]?.frame(HELLO)
  fixture.sockets[0]?.serverClose(1000, 'link_disabled')
  await settle()
  assert.ok(fixture.logger.warns().some((line) => /fatal: Socket Mode was disabled/.test(line)))
  await fixture.clock.advance(1_000)
  assert.equal(fixture.state.openCalls, 1)
  await fixture.runtime.stop()
})

test('lifecycle: hello that never arrives closes the socket and retries', async (t) => {
  const fixture = await started(t, { helloTimeoutMs: 10 })
  await new Promise((resolve) => setTimeout(resolve, 30))
  await settle()
  assert.ok(fixture.logger.warns().some((line) => /socket connect failed \(slack socket hello timed out\); will retry/.test(line)), fixture.logger.warns().join('\n'))
  assert.deepEqual(fixture.sockets[0]?.closeCalls, [{ code: 4000, reason: 'hello timeout' }])
  await fixture.clock.advance(5)
  assert.equal(fixture.sockets.length, 2)
  await fixture.runtime.stop()
})

test('lifecycle: a socket closed before hello is retried', async (t) => {
  const fixture = await started(t)
  fixture.sockets[0]?.serverClose(1006, '')
  await settle()
  assert.ok(fixture.logger.warns().some((line) => /socket connect failed .*closed before hello/.test(line)))
  await fixture.clock.advance(5)
  assert.equal(fixture.sockets.length, 2)
  await fixture.runtime.stop()
})

test('lifecycle: an unexpected exception in the connection loop is logged and the loop continues', async (t) => {
  let sockets = 0
  const fixture = await started(t, {
    createWebSocket: () => {
      sockets += 1
      throw new Error('boom')
    },
  })
  assert.ok(fixture.logger.warns().some((line) => /connection loop failed \(boom\); will retry/.test(line)), fixture.logger.warns().join('\n'))
  await fixture.clock.advance(5)
  assert.equal(sockets, 2)
  await fixture.runtime.stop()
})

test('lifecycle: stop closes the connection, ends the backoff and is idempotent', async (t) => {
  const fixture = await startFixture(t)
  const socket = fixture.sockets[0]
  socket?.serverClose()
  await settle()
  assert.equal(fixture.clock.pending(), 1, 'a reconnect is scheduled')
  await fixture.runtime.stop()
  assert.equal(fixture.clock.pending(), 0, 'the reconnect wait ends immediately')
  await fixture.clock.advance(1_000)
  assert.equal(fixture.state.openCalls, 1, 'no reconnect after stop')
  await fixture.runtime.stop()

  const live = await startFixture(t)
  await live.runtime.stop()
  assert.deepEqual(live.sockets[0]?.closeCalls, [{ code: 1000, reason: 'backend stopped' }])
  live.sockets[0]?.frame(envelope(dm({ text: 'late' })))
  assert.deepEqual(live.inputs, [])
  assert.equal(await live.runtime.send(textBubble('x')), false)
})
