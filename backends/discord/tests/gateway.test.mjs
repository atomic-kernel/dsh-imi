import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_GATEWAY_URL,
  DISCORD_GATEWAY_INTENTS,
  RECONNECT_DELAYS_MS,
  createGateway,
} from '../src/gateway.mjs'
import {
  BOT,
  FakeWebSocket,
  callableLogger,
  createFakeScheduler,
  silentLogger,
} from './helpers.mjs'

const TOKEN = 'SECRET.TOKEN.VALUE_should_not_leak'
const GATEWAY_URL = 'wss://gateway.test/?v=10&encoding=json'

function makeGateway(options = {}) {
  const sockets = []
  const scheduler = createFakeScheduler()
  const logger = silentLogger()
  const ready = []
  const messages = []
  const gateway = createGateway({
    token: TOKEN,
    logger,
    gatewayUrl: GATEWAY_URL,
    createWebSocket: (url) => {
      const socket = new FakeWebSocket(url)
      sockets.push(socket)
      return socket
    },
    random: () => 0.5,
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
    ...options,
  })
  gateway.setReadyHandler((user) => ready.push(user))
  gateway.setMessageHandler((message) => messages.push(message))
  return { gateway, sockets, scheduler, logger, ready, messages }
}

async function connected(options = {}) {
  const fixture = makeGateway(options)
  await fixture.gateway.start()
  const socket = fixture.sockets[0]
  socket.open()
  return { ...fixture, socket }
}

function hello(fixture, interval = 60_000) {
  fixture.socket.message({ op: 10, d: { heartbeat_interval: interval } })
}

function ready(fixture, { sessionId = 'session-1', seq = 1 } = {}) {
  fixture.socket.message({
    op: 0,
    t: 'READY',
    s: seq,
    d: {
      session_id: sessionId,
      resume_gateway_url: 'wss://resume.test/',
      user: { id: BOT.id, username: BOT.username },
    },
  })
}

test('gateway: HELLO identifies with intents 37377 and sends no READY wait', async () => {
  const fixture = await connected()
  hello(fixture)
  const identify = fixture.socket.lastSent()
  assert.equal(identify.op, 2)
  assert.equal(identify.d.token, TOKEN)
  assert.equal(identify.d.intents, 37377)
  assert.equal(identify.d.intents, DISCORD_GATEWAY_INTENTS)
  assert.deepEqual(identify.d.properties, {
    os: process.platform,
    browser: 'dsh-imi',
    device: 'dsh-imi',
  })
  assert.equal(fixture.socket.url, GATEWAY_URL)
  await fixture.gateway.stop()
})

test('gateway: READY calls the ready handler and RESUMED resets without a handler call', async () => {
  const fixture = await connected()
  hello(fixture)
  ready(fixture)
  assert.deepEqual(fixture.ready, [{ id: BOT.id, username: BOT.username }])

  fixture.socket.message({ op: 0, t: 'RESUMED', s: 2, d: {} })
  assert.equal(fixture.ready.length, 1)
  await fixture.gateway.stop()
})

test('gateway: RESUME uses session, seq and resume URL after disconnect', async () => {
  const fixture = await connected()
  hello(fixture)
  ready(fixture)
  fixture.socket.close(1000)
  assert.equal(fixture.scheduler.size, 1)

  fixture.scheduler.runNext()
  const resumedSocket = fixture.sockets[1]
  assert.ok(resumedSocket.url.startsWith('wss://resume.test/'))
  assert.equal(new URL(resumedSocket.url).searchParams.get('encoding'), 'json')
  resumedSocket.open()
  resumedSocket.message({ op: 10, d: { heartbeat_interval: 60_000 } })

  const resume = resumedSocket.lastSent()
  assert.equal(resume.op, 6)
  assert.deepEqual(resume.d, {
    token: TOKEN,
    session_id: 'session-1',
    seq: 1,
  })
  await fixture.gateway.stop()
})

test('gateway: INVALID_SESSION true keeps session; false clears it', async () => {
  const preserving = await connected()
  hello(preserving)
  ready(preserving)
  preserving.socket.message({ op: 9, d: true })
  preserving.scheduler.runNext()
  const resumed = preserving.sockets[1]
  resumed.open()
  resumed.message({ op: 10, d: { heartbeat_interval: 60_000 } })
  assert.equal(resumed.lastSent().op, 6)
  await preserving.gateway.stop()

  const clearing = await connected()
  hello(clearing)
  ready(clearing)
  clearing.socket.message({ op: 9, d: false })
  clearing.scheduler.runNext()
  const identified = clearing.sockets[1]
  identified.open()
  identified.message({ op: 10, d: { heartbeat_interval: 60_000 } })
  assert.equal(identified.lastSent().op, 2)
  await clearing.gateway.stop()
})

test('gateway: 4007/4009 clear the session and re-identify', async () => {
  for (const code of [4007, 4009]) {
    const fixture = await connected()
    hello(fixture)
    ready(fixture)
    fixture.socket.close(code)
    fixture.scheduler.runNext()
    const next = fixture.sockets[1]
    next.open()
    next.message({ op: 10, d: { heartbeat_interval: 60_000 } })
    assert.equal(next.lastSent().op, 2)
    await fixture.gateway.stop()
  }
})

test('gateway: fatal close codes stop reconnecting', async () => {
  for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
    const fixture = await connected()
    hello(fixture)
    fixture.socket.close(code)
    assert.equal(fixture.scheduler.size, 0)
    assert.ok(fixture.logger.entries.some((entry) => entry.level === 'error'))
    assert.equal(JSON.stringify(fixture.logger.entries).includes(TOKEN), false)
    await fixture.gateway.stop()
  }
})

test('gateway: non-fatal close reconnects with the backoff ladder', async () => {
  const fixture = await connected()
  hello(fixture)
  fixture.socket.close(4002)
  assert.equal(fixture.scheduler.delays.at(-1), RECONNECT_DELAYS_MS[0])
  fixture.scheduler.runNext()
  assert.equal(fixture.sockets.length, 2)
  await fixture.gateway.stop()
})

test('gateway: heartbeat jitter, ACK and zombie detection', async () => {
  const fixture = await connected()
  hello(fixture, 1_000)
  assert.equal(fixture.scheduler.size, 1)
  assert.equal(fixture.scheduler.delays[0], 500)

  fixture.scheduler.runNext()
  assert.equal(fixture.socket.lastSent().op, 1)
  fixture.socket.message({ op: 11 })
  fixture.scheduler.runNext()
  assert.equal(fixture.socket.lastSent().op, 1)

  // Server-triggered heartbeat also enters the unacknowledged state.
  fixture.socket.message({ op: 1 })
  assert.equal(fixture.socket.lastSent().op, 1)
  fixture.scheduler.runNext()
  assert.equal(fixture.socket.readyState, 3)
  assert.equal(fixture.socket.closedWith.code, 4000)

  assert.equal(JSON.stringify(fixture.logger.entries).includes(TOKEN), false)
  await fixture.gateway.stop()
})

test('gateway: malformed/non-object frames are ignored and later frames still work', async () => {
  const fixture = await connected()
  fixture.socket.messageRaw('{not json')
  fixture.socket.messageRaw('null')
  fixture.socket.messageRaw('[]')
  fixture.socket.messageRaw('"string"')
  fixture.socket.messageRaw('42')
  assert.ok(fixture.logger.entries.some((entry) => String(entry.args[0]).includes('malformed')))

  hello(fixture)
  assert.equal(fixture.socket.lastSent().op, 2)
  ready(fixture)
  assert.equal(fixture.ready.length, 1)

  const payload = { id: '900000000000000001', channel_id: '123' }
  fixture.socket.message({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: payload })
  assert.deepEqual(fixture.messages, [payload])
  await fixture.gateway.stop()
})

test('gateway: op7 and stop close cleanly', async () => {
  const fixture = await connected()
  hello(fixture)
  fixture.socket.message({ op: 7 })
  assert.equal(fixture.socket.readyState, 3)
  assert.equal(fixture.scheduler.size, 1)
  fixture.scheduler.runNext()
  assert.equal(fixture.sockets.length, 2)

  const second = fixture.sockets[1]
  second.open()
  await fixture.gateway.stop()
  assert.equal(second.readyState, 3)
  assert.equal(second.closedWith.code, 1000)
  assert.equal(fixture.scheduler.size, 0)
})

test('gateway: stop is idempotent and ignores later frames', async () => {
  const fixture = await connected()
  hello(fixture)
  const before = fixture.socket.sent.length
  fixture.gateway.stop()
  fixture.gateway.stop()
  fixture.socket.message({ op: 1 })
  assert.equal(fixture.socket.sent.length, before)
  assert.equal(fixture.socket.readyState, 3)
})

test('gateway: default URL is the fixed v10 gateway URL', () => {
  assert.equal(DEFAULT_GATEWAY_URL, 'wss://gateway.discord.gg/?v=10&encoding=json')
  assert.equal(DISCORD_GATEWAY_INTENTS, 37_377)
  assert.equal(JSON.stringify(RECONNECT_DELAYS_MS), JSON.stringify([1_000, 3_000, 5_000, 10_000, 30_000]))
})

test('gateway: socket creation failures are retried, not thrown from start', async () => {
  const scheduler = createFakeScheduler()
  let calls = 0
  const gateway = createGateway({
    token: TOKEN,
    logger: silentLogger(),
    gatewayUrl: GATEWAY_URL,
    createWebSocket: () => {
      calls += 1
      if (calls === 1) throw new Error('boom')
      return new FakeWebSocket(GATEWAY_URL)
    },
    random: () => 0,
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
  })
  await gateway.start()
  assert.equal(calls, 1)
  assert.equal(scheduler.size, 1)
  scheduler.runNext()
  assert.equal(calls, 2)
  gateway.stop()
})

test('gateway: accepts the callable DSH ctx.logger (typeof function with level methods)', async () => {
  const scheduler = createFakeScheduler()
  const logger = callableLogger()
  const gateway = createGateway({
    token: TOKEN,
    logger,
    gatewayUrl: GATEWAY_URL,
    createWebSocket: () => new FakeWebSocket(GATEWAY_URL),
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
  })
  gateway.stop()
  assert.equal(typeof logger, 'function')
  assert.equal(typeof logger.warn, 'function')
})
