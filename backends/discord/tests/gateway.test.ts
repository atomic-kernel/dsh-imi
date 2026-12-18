import assert from 'node:assert/strict'
import test from 'node:test'

import { createGateway, type Gateway } from '../src/gateway.js'
import {
  BOT_ID,
  READY,
  RESUMED,
  TOKEN,
  createSocketFactory,
  createTimers,
  silentLogger,
  type FakeSocket,
  type FakeTimers,
} from './helpers.js'

const IDENTIFY = 2
const HEARTBEAT = 1
const RESUME = 6

interface Harness {
  gateway: Gateway
  logger: ReturnType<typeof silentLogger>
  sockets: FakeSocket[]
  timers: FakeTimers
  ready: unknown[]
  messages: unknown[]
}

/** No real timers: the gateway's timers only fire when a test advances the fake clock. */
function createHarness(t: { after(fn: () => unknown): unknown }): Harness {
  const logger = silentLogger()
  const factory = createSocketFactory()
  const timers = createTimers()
  const harness: Harness = { gateway: null as unknown as Gateway, logger, sockets: factory.sockets, timers, ready: [], messages: [] }
  harness.gateway = createGateway({
    token: TOKEN,
    logger,
    createWebSocket: factory.createWebSocket,
    reconnectDelaysMs: [5, 10],
    connectTimeoutMs: 15,
    timers,
  })
  harness.gateway.setHandlers({
    onReady: (user) => {
      harness.ready.push(user)
    },
    onMessage: (message) => {
      harness.messages.push(message)
    },
  })
  t.after(() => harness.gateway.stop())
  return harness
}

function start(harness: Harness): FakeSocket {
  harness.gateway.start()
  assert.equal(harness.sockets.length, 1)
  return harness.sockets[0]!
}

test('after HELLO the client identifies with the intents, the token and plain properties', (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  assert.equal(socket.url, 'wss://gateway.discord.gg/?v=10&encoding=json')
  assert.equal(socket.sent.length, 0, 'nothing is sent before HELLO')

  socket.hello()
  assert.equal(socket.sent.length, 1)
  assert.deepEqual(socket.sent[0], {
    op: IDENTIFY,
    d: {
      token: TOKEN,
      intents: 37376, // GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
      properties: { os: process.platform, browser: 'dsh-imi', device: 'dsh-imi' },
    },
  })
  assert.match(harness.logger.infos().join('\n'), /connecting to the Discord Gateway/)
})

test('READY is handed to onReady, logged, and stores the session; RESUMED is logged', (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello()
  socket.serverFrame(READY('sess-7', 'wss://us-east.example'))

  assert.deepEqual(harness.ready, [{ id: BOT_ID, username: 'dsh_test_bot', bot: true }])
  assert.match(harness.logger.infos().join('\n'), /gateway ready as dsh_test_bot/)
  socket.serverFrame(RESUMED)
  assert.match(harness.logger.infos().join('\n'), /gateway session resumed/)
})

test('only MESSAGE_CREATE reaches onMessage, with its payload', (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello()
  socket.serverFrame(READY())
  socket.serverFrame({ op: 0, s: 3, t: 'MESSAGE_UPDATE', d: { id: 'x' } })
  socket.serverFrame({ op: 0, s: 4, t: 'MESSAGE_CREATE', d: { id: '42', content: 'hi' } })
  socket.serverFrame({ op: 0, s: 5, t: 'GUILD_CREATE', d: {} })
  socket.serverFrame({ op: 0, s: 6, t: 'MESSAGE_CREATE', d: 'not an object' })
  assert.deepEqual(harness.messages, [{ id: '42', content: 'hi' }])
})

test('a frame that is not JSON is logged and ignored', (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.serverRaw('{not json')
  socket.serverFrame({ op: 11 })
  assert.equal(socket.sent.length, 0)
  assert.equal(harness.logger.warns().length, 1)
  assert.match(harness.logger.warns()[0]!, /not JSON/)
})

test('the first heartbeat waits a jittered delay inside [0, interval)', async (t) => {
  // Jitter 0.999 of a 20 ms interval: the first beat is due at 19 ms, not before.
  t.mock.method(Math, 'random', () => 0.999)
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(20)
  await harness.timers.advance(18)
  assert.equal(socket.ops(HEARTBEAT).length, 0)
  await harness.timers.advance(1)
  assert.equal(socket.ops(HEARTBEAT).length, 1)
})

test('with zero jitter the first heartbeat is sent at once', async (t) => {
  t.mock.method(Math, 'random', () => 0)
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(20)
  await harness.timers.advance(0)
  assert.equal(socket.ops(HEARTBEAT).length, 1)
})

test('heartbeats: jittered first beat, then one per interval, carrying the last sequence number', async (t) => {
  t.mock.method(Math, 'random', () => 0.5) // fix the jitter
  const harness = createHarness(t)
  const socket = start(harness)
  socket.autoAck = true // the server acknowledges every beat
  socket.hello(20)
  socket.serverFrame({ op: 0, s: 12, t: 'READY', d: { user: { id: BOT_ID } } })
  // Beats at 10, 30 and 50 ms (the next one is due at 70 ms).
  await harness.timers.advance(65)
  const beats = socket.ops(HEARTBEAT)
  assert.equal(beats.length, 3)
  assert.ok(beats.every((beat) => beat.d === 12), 'every beat carries the latest seq')
})

test('without an ACK the next beat closes the connection with 4000 and reconnects', async (t) => {
  t.mock.method(Math, 'random', () => 0.5) // fix the jitter
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(20)
  // No op 11 is ever sent: the beat at 10 ms is unanswered, so the one at 30 ms closes.
  await harness.timers.advance(30)
  assert.equal(socket.closeCode(), 4000)
  assert.equal(harness.sockets.length, 1, 'the reconnect waits for the backoff delay')
  await harness.timers.advance(5)
  assert.equal(harness.sockets.length, 2)
  assert.match(harness.logger.warns().join('\n'), /heartbeat was not acknowledged/)
})

test('a heartbeat request from the server is answered at once', (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(60_000)
  socket.serverFrame({ op: 1 })
  assert.deepEqual(socket.ops(HEARTBEAT).map((beat) => beat.d), [null])
})

test('a reconnect after a session exists resumes to the resume URL with session_id and seq', async (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(60_000)
  socket.serverFrame(READY('sess-1', 'wss://us-east.example'))
  socket.serverFrame({ op: 0, s: 7, t: 'MESSAGE_CREATE', d: { id: '1' } })

  socket.serverClose(1006)
  await harness.timers.advance(5)
  assert.equal(harness.sockets.length, 2)
  const next = harness.sockets[1]!
  assert.equal(next.url, 'wss://us-east.example/?v=10&encoding=json')
  next.hello(60_000)
  assert.deepEqual(next.ops(RESUME)[0], { op: RESUME, d: { token: TOKEN, session_id: 'sess-1', seq: 7 } })
  assert.equal(next.ops(IDENTIFY).length, 0)
})

test('without a session the next connection identifies again', async (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(60_000)
  socket.serverClose(1006) // before READY: no session yet
  await harness.timers.advance(5)
  const next = harness.sockets[1]!
  next.hello(60_000)
  assert.equal(next.ops(IDENTIFY).length, 1)
  assert.equal(next.ops(RESUME).length, 0)
})

test('op 7 (reconnect) closes with 4000 and resumes on the next connection', async (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(60_000)
  socket.serverFrame(READY())
  socket.serverFrame({ op: 7, d: null })
  assert.equal(socket.closeCode(), 4000)
  await harness.timers.advance(5)
  const next = harness.sockets[1]!
  next.hello(60_000)
  assert.equal(next.ops(RESUME).length, 1)
})

test('op 9 with d=true keeps the session, d=false drops it', async (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(60_000)
  socket.serverFrame(READY())
  socket.serverFrame({ op: 9, d: true })
  assert.equal(socket.closeCode(), 4000)
  await harness.timers.advance(5)
  const resuming = harness.sockets[1]!
  resuming.hello(60_000)
  assert.equal(resuming.ops(RESUME).length, 1)

  resuming.serverFrame({ op: 9, d: false })
  await harness.timers.advance(10)
  const identifying = harness.sockets[2]!
  identifying.hello(60_000)
  assert.equal(identifying.ops(IDENTIFY).length, 1)
})

test('4007 and 4009 drop the session so the next connection identifies', async (t) => {
  for (const code of [4007, 4009]) {
    const harness = createHarness(t)
    const socket = start(harness)
    socket.hello(60_000)
    socket.serverFrame(READY())
    socket.serverClose(code)
    await harness.timers.advance(5)
    const next = harness.sockets[1]!
    next.hello(60_000)
    assert.equal(next.ops(IDENTIFY).length, 1, `close code ${code}`)
    assert.equal(next.ops(RESUME).length, 0, `close code ${code}`)
    harness.gateway.stop()
  }
})

test('fatal close codes stop reconnecting and log advice', async (t) => {
  const cases: [number, RegExp][] = [
    [4004, /fatal: gateway closed \(4004\): authentication failed; check the bot token/],
    [4010, /fatal: .*invalid shard/],
    [4011, /fatal: .*sharding required/],
    [4012, /fatal: .*invalid API version/],
    [4013, /fatal: .*invalid intents/],
    [4014, /fatal: .*MESSAGE CONTENT Intent in the Discord Developer Portal/],
  ]
  for (const [code, expected] of cases) {
    const harness = createHarness(t)
    const socket = start(harness)
    socket.hello(60_000)
    socket.serverClose(code)
    await harness.timers.advance(120_000)
    assert.equal(harness.sockets.length, 1, `close code ${code}: no reconnect`)
    assert.match(harness.logger.warns().join('\n'), expected)
    harness.gateway.stop()
  }
})

test('an error event only logs; the close event that follows triggers the reconnect', async (t) => {
  t.mock.method(Math, 'random', () => 0.5)
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(60_000)
  socket.serverError()
  assert.equal(socket.closed, null, 'an error event does not close the socket')
  await harness.timers.advance(100)
  assert.equal(harness.sockets.length, 1, 'and does not reconnect by itself')
  assert.match(harness.logger.warns().join('\n'), /gateway socket error/)

  socket.serverClose(1006)
  await harness.timers.advance(5)
  assert.equal(harness.sockets.length, 2)
})

test('no HELLO within the connect timeout closes the connection and retries', async (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  await harness.timers.advance(14)
  assert.equal(socket.closed, null)
  await harness.timers.advance(1)
  assert.equal(socket.closeCode(), 4000)
  await harness.timers.advance(5)
  assert.equal(harness.sockets.length, 2)
  assert.match(harness.logger.warns().join('\n'), /no HELLO/)
})

test('reconnects back off along the given sequence', async (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  // The first reconnect waits 5 ms, the second 10 ms.
  socket.serverClose(1006)
  await harness.timers.advance(4)
  assert.equal(harness.sockets.length, 1, 'not before the first delay')
  await harness.timers.advance(1)
  assert.equal(harness.sockets.length, 2)
  harness.sockets[1]!.serverClose(1006)
  await harness.timers.advance(9)
  assert.equal(harness.sockets.length, 2, 'not before the second delay')
  await harness.timers.advance(1)
  assert.equal(harness.sockets.length, 3)
})

test('READY and RESUMED both reset the backoff sequence', async (t) => {
  // After READY: the next reconnect waits the first delay again.
  const viaReady = createHarness(t)
  const first = start(viaReady)
  first.hello(60_000)
  first.serverFrame(READY())
  first.serverClose(1006)
  await viaReady.timers.advance(5)
  assert.equal(viaReady.sockets.length, 2, '5 ms, the first delay')

  // Two unanswered disconnects reach the second delay; RESUMED then goes back to the first.
  const viaResumed = createHarness(t)
  const socket = start(viaResumed)
  socket.hello(60_000)
  socket.serverFrame(READY())
  socket.serverClose(1006)
  await viaResumed.timers.advance(5)
  viaResumed.sockets[1]!.serverClose(1006)
  await viaResumed.timers.advance(9)
  assert.equal(viaResumed.sockets.length, 2, 'the second reconnect waits 10 ms')
  await viaResumed.timers.advance(1)
  assert.equal(viaResumed.sockets.length, 3)
  const resumed = viaResumed.sockets[2]!
  resumed.hello(60_000)
  resumed.serverFrame(RESUMED)
  resumed.serverClose(1006)
  await viaResumed.timers.advance(4)
  assert.equal(viaResumed.sockets.length, 3)
  await viaResumed.timers.advance(1)
  assert.equal(viaResumed.sockets.length, 4, '5 ms, the first delay after RESUMED')
})

test('stop closes with 1000, clears the timers and never reconnects', async (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.hello(20)
  socket.serverFrame(READY())
  assert.ok(harness.timers.pending() > 0)
  harness.gateway.stop()
  harness.gateway.stop() // idempotent
  assert.equal(socket.closeCode(), 1000)
  assert.equal(harness.timers.pending(), 0, 'no timer survives stop')
  const sent = socket.sent.length
  await harness.timers.advance(120_000)
  assert.equal(harness.sockets.length, 1, 'no reconnect')
  assert.equal(socket.sent.length, sent, 'no heartbeat after stop')
  socket.serverClose(1006) // a late close event is ignored
  await harness.timers.advance(120_000)
  assert.equal(harness.sockets.length, 1)
})

test('start is refused twice and after stop', (t) => {
  const harness = createHarness(t)
  harness.gateway.start()
  assert.throws(() => harness.gateway.start(), /already started/)
  harness.gateway.stop()
  assert.throws(() => harness.gateway.start(), /already stopped/)
})

test('HELLO with an invalid heartbeat interval closes the connection without identifying', (t) => {
  const harness = createHarness(t)
  const socket = start(harness)
  socket.serverFrame({ op: 10, d: { heartbeat_interval: 0 } })
  assert.equal(socket.closeCode(), 4000)
  assert.equal(socket.sent.length, 0)
})
