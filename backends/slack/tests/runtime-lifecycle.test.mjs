import test from 'node:test'
import assert from 'node:assert/strict'

import { createRuntime } from '../src/runtime.mjs'
import {
  baseConfig,
  createClock,
  createFakeApi,
  createFakeTimers,
  createFakeWebSocketFactory,
  deferred,
  eventEnvelope,
  ackEnvelopes,
  helloPacket,
  silentLogger,
  startReadyRuntime,
  tick,
  waitFor,
} from './helpers.mjs'

function makeRuntime({
  fakeApi,
  config = {},
  timers = createFakeTimers(),
  sendInput = () => {},
  clock = createClock(),
} = {}) {
  const factory = createFakeWebSocketFactory()
  const logger = silentLogger()
  const runtime = createRuntime({
    config: baseConfig(config),
    logger,
    sendInput,
    api: fakeApi.api,
    createWebSocket: factory,
    now: clock.now,
    sleep: clock.sleep,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  return { runtime, factory, logger, clock, timers, calls: fakeApi.calls }
}

test('runtime lifecycle: start returns immediately while auth is pending, stop cancels', async () => {
  const pending = deferred()
  const fakeApi = createFakeApi({
    authImpl: ({ signal }) => {
      signal?.addEventListener?.('abort', () => pending.reject(Object.assign(
        new Error('aborted'),
        { name: 'AbortError' },
      )), { once: true })
      return pending.promise
    },
  })
  const { runtime, factory, calls } = makeRuntime({ fakeApi })

  await runtime.start()
  await waitFor(() => calls.auth.length === 1)
  assert.equal(factory.sockets.length, 0)

  await runtime.stop()
  await runtime.stop()
  assert.equal(calls.open.length, 0)
  assert.equal(await runtime.send('hello'), false)
})

test('runtime lifecycle: transient auth error is logged and retried', async () => {
  let attempts = 0
  const fakeApi = createFakeApi({
    authImpl: () => {
      attempts += 1
      if (attempts === 1) {
        throw Object.assign(new Error('network'), { code: 'NETWORK_ERROR' })
      }
      return { team_id: 'T1', user_id: 'UBOT', bot_id: 'B1' }
    },
  })
  const { runtime, factory, logger, clock, calls } = makeRuntime({ fakeApi })

  await runtime.start()
  const socket = await waitFor(() => factory.sockets.length > 0) ? factory.last() : null
  assert.ok(socket)
  assert.ok(calls.auth.length >= 2)
  assert.equal(calls.open.length, 1)
  assert.ok(clock.sleeps.includes(1_000))
  assert.equal(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('will retry')), true)

  socket.open()
  socket.emitMessage(helloPacket())
  await tick()
  await runtime.stop()
})

test('runtime lifecycle: authentication failure stops retrying without rejecting start', async () => {
  const fakeApi = createFakeApi({
    authImpl: () => {
      throw Object.assign(new Error('invalid'), {
        code: 'API_ERROR',
        status: 200,
        providerCode: 'invalid_auth',
      })
    },
  })
  const { runtime, logger, calls } = makeRuntime({ fakeApi })

  await runtime.start()
  await waitFor(() => calls.auth.length === 1)
  await tick()
  assert.equal(calls.auth.length, 1)
  assert.equal(calls.open.length, 0)
  assert.equal(logger.entries.some((entry) => entry.level === 'error'), true)
  await runtime.stop()
})

test('runtime lifecycle: incomplete bot identity is a permanent error (N10)', async () => {
  const fakeApi = createFakeApi({
    identity: { team_id: 'T1', user_id: '', bot_id: 'B1' },
  })
  const { runtime, logger, calls } = makeRuntime({ fakeApi })

  await runtime.start()
  await waitFor(() => calls.auth.length === 1)
  await tick()
  assert.equal(calls.open.length, 0)
  assert.equal(logger.entries.some((entry) => entry.level === 'error'
    && entry.args.join(' ').includes('complete bot identity')), true)
  await runtime.stop()
})

test('runtime lifecycle: non-wss connection URL is a permanent error (N10)', async () => {
  const fakeApi = createFakeApi({
    openImpl: () => {
      throw Object.assign(new Error('bad url'), { code: 'INVALID_SOCKET_URL' })
    },
  })
  const { runtime, logger, calls } = makeRuntime({ fakeApi })

  await runtime.start()
  await waitFor(() => calls.open.length === 1)
  await tick()
  assert.equal(calls.open.length, 1)
  assert.equal(logger.entries.some((entry) => entry.level === 'error'), true)
  await runtime.stop()
})

test('runtime lifecycle: missing bot scopes only warn (N3)', async () => {
  const fakeApi = createFakeApi({
    identity: {
      team_id: 'T1',
      user_id: 'UBOT',
      bot_id: 'B1',
      oauthScopes: ['chat:write'],
    },
  })
  const { runtime, logger } = await startReadyRuntime({ fakeApi })
  const warned = logger.entries.find((entry) => entry.level === 'warn')
  assert.ok(warned)
  assert.match(warned.args.join(' '), /app_mentions:read/)
  assert.match(warned.args.join(' '), /im:history/)
  await runtime.stop()
})

test('runtime lifecycle: hello timeout closes socket and retries', async () => {
  const fakeApi = createFakeApi()
  const timers = createFakeTimers()
  const { runtime, factory } = makeRuntime({
    fakeApi,
    config: { connectTimeoutMs: 50 },
    timers,
  })

  await runtime.start()
  assert.equal(await waitFor(() => factory.sockets.length === 1), true)
  const first = factory.last()
  first.open()
  assert.equal(await waitFor(() => timers.size() > 0), true)
  timers.fireAll()

  assert.equal(await waitFor(() => factory.sockets.length === 2), true)
  const second = factory.last()
  second.open()
  second.emitMessage(helloPacket())
  await tick()
  await runtime.stop()
})

test('runtime lifecycle: late close from a replaced socket preserves current ready (C1)', async () => {
  const callsToCore = []
  const { runtime, factory, timers } = makeRuntime({
    fakeApi: createFakeApi(),
    sendInput: (text) => callsToCore.push(text),
  })

  await runtime.start()
  assert.equal(await waitFor(() => factory.sockets.length === 1), true)
  const first = factory.last()
  first.open()

  // Delay the hello-timeout close event until after the replacement socket
  // has completed its own hello.
  let delayedClose = null
  first.close = (code, reason) => {
    first.readyState = 3
    first.closeCalls.push({ code, reason })
    delayedClose = { code, reason }
  }
  assert.equal(await waitFor(() => timers.size() > 0), true)
  timers.fireAll()

  assert.equal(await waitFor(() => factory.sockets.length === 2), true)
  const second = factory.last()
  second.open()
  second.emitMessage(helloPacket())
  await tick()

  second.emitMessage(eventEnvelope({ eventId: 'Ev-c1-before', event: { text: 'before' } }))
  await tick()
  assert.deepEqual(callsToCore, ['before'])

  assert.ok(delayedClose)
  // Use a link-disabled-looking reason: an old socket must not set the
  // current connection's linkDisabled/ready state either.
  first.emit('close', { code: 1006, reason: 'link_disabled' })
  await tick()

  second.emitMessage(eventEnvelope({ eventId: 'Ev-c1-after', event: { text: 'after' } }))
  await tick()
  assert.deepEqual(callsToCore, ['before', 'after'])
  assert.equal(second.readyState, 1)
  assert.equal(ackEnvelopes(second).length, 2)
  await runtime.stop()
})

test('runtime lifecycle: post-hello close reconnects without repeating auth', async () => {
  const { runtime, socket, factory, calls } = await startReadyRuntime()

  socket.serverClose(1006, 'network')
  assert.equal(await waitFor(() => factory.sockets.length === 2), true)
  const next = factory.last()
  next.open()
  next.emitMessage(helloPacket())
  await tick()

  assert.equal(calls.auth.length, 1)
  assert.equal(calls.open.length, 2)
  await runtime.stop()
})

test('runtime lifecycle: link_disabled stops reconnecting', async () => {
  const { runtime, socket, calls, logger } = await startReadyRuntime()

  socket.emitMessage({ type: 'disconnect', reason: 'link_disabled' })
  await tick()
  assert.equal(calls.open.length, 1)
  assert.equal(logger.entries.some((entry) => entry.level === 'error'), true)
  await runtime.stop()
})

test('runtime lifecycle: stop during apps.connections.open cancels the attempt', async () => {
  const pending = deferred()
  const fakeApi = createFakeApi({
    openImpl: ({ signal }) => {
      signal?.addEventListener?.('abort', () => pending.reject(Object.assign(
        new Error('aborted'),
        { name: 'AbortError' },
      )), { once: true })
      return pending.promise
    },
  })
  const { runtime, factory, calls } = makeRuntime({ fakeApi })

  await runtime.start()
  await waitFor(() => calls.open.length === 1)
  await runtime.stop()
  await tick()

  assert.equal(calls.open.length, 1)
  assert.equal(factory.sockets.length, 0)
  assert.equal(await runtime.send('after stop'), false)
})

test('runtime lifecycle: stop during pending hello closes the socket', async () => {
  const { runtime, factory, calls } = makeRuntime({ fakeApi: createFakeApi() })

  await runtime.start()
  assert.equal(await waitFor(() => factory.sockets.length === 1), true)
  const socket = factory.last()
  socket.open()
  await runtime.stop()
  await tick()

  assert.equal(calls.open.length, 1)
  assert.equal(socket.readyState, 3)
  assert.equal(factory.sockets.length, 1)
  assert.equal(await runtime.send('after stop'), false)
})

test('runtime lifecycle: stop during backoff prevents the next attempt', async () => {
  const gate = deferred()
  const fakeApi = createFakeApi({
    authImpl: () => {
      throw Object.assign(new Error('network'), { code: 'NETWORK_ERROR' })
    },
  })
  const clock = { now: () => 1_000, sleep: () => gate.promise, sleeps: [] }
  const { runtime, factory, calls } = makeRuntime({ fakeApi, clock })

  await runtime.start()
  await waitFor(() => calls.auth.length === 1)
  await tick()
  await runtime.stop()
  gate.resolve()
  await tick()

  assert.equal(calls.open.length, 0)
  assert.equal(factory.sockets.length, 0)
  assert.equal(await runtime.send('after stop'), false)
})

test('runtime lifecycle: HTTP 401/403 without JSON is auth-fatal', async () => {
  for (const status of [401, 403]) {
    const fakeApi = createFakeApi({
      authImpl: () => {
        throw Object.assign(new Error('unauthorized'), {
          code: 'INVALID_RESPONSE',
          status,
        })
      },
    })
    const { runtime, calls, logger } = makeRuntime({ fakeApi })
    await runtime.start()
    await waitFor(() => calls.auth.length === 1)
    await tick()
    assert.equal(calls.open.length, 0, `status ${status}`)
    assert.equal(logger.entries.some((entry) => entry.level === 'error'), true)
    await runtime.stop()
  }
})

test('runtime lifecycle: duplicate start is rejected and stop is idempotent', async () => {
  const { runtime } = await startReadyRuntime()
  await assert.rejects(runtime.start(), /already started/)
  await runtime.stop()
  await runtime.stop()
  assert.equal(await runtime.send('hello'), false)
})

test('runtime lifecycle: close reason link_disabled also stops reconnecting', async () => {
  const { runtime, socket, calls, logger } = await startReadyRuntime()

  socket.serverClose(4000, 'link_disabled')
  await tick()

  assert.equal(calls.open.length, 1)
  assert.equal(logger.entries.some((entry) => entry.level === 'error'), true)
  await runtime.stop()
})
