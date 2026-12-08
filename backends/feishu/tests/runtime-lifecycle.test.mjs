import test from 'node:test'
import assert from 'node:assert/strict'

import { makeRuntime, receiveEvent, emit, silentLogger } from './helpers.mjs'

test('lifecycle: start creates the client/dispatcher/WSClient and waits for ready', async (t) => {
  const logger = silentLogger()
  const { runtime, fake } = makeRuntime({ logger })
  await runtime.start()
  t.after(() => runtime.stop())

  assert.equal(fake.state.clientOptions.appId, 'app-1')
  assert.equal(fake.state.clientOptions.appSecret, 'test-secret')
  assert.equal(fake.state.clientOptions.domain, 'https://open.feishu.cn')
  assert.deepEqual(fake.state.requests, [{ method: 'GET', url: '/open-apis/bot/v3/info/' }])
  assert.deepEqual(fake.state.dispatcherOptions, {})
  assert.equal(typeof fake.state.handlers['im.message.receive_v1'], 'function')
  assert.equal(fake.state.wsStartArgs.eventDispatcher, fake.state.dispatcher)
  assert.equal(fake.state.wsOptions.appId, 'app-1')
  assert.equal(fake.state.wsStarted, true)
  assert.ok(logger.entries.some((entry) => entry.args[0].startsWith('[dsh-imi:backend:feishu]')))
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('websocket ready')))

  await assert.rejects(runtime.start(), /already started/)
})

test('lifecycle: domain lark maps to the SDK Lark endpoint', async (t) => {
  const { runtime, fake } = makeRuntime({ config: { domain: 'lark' } })
  await runtime.start()
  t.after(() => runtime.stop())
  assert.equal(fake.state.clientOptions.domain, 'https://open.larksuite.com')
})

test('lifecycle: bot info business error, incomplete info and transport errors reject startup', async () => {
  const business = makeRuntime({
    fakeOptions: { onRequest: () => ({ code: 99991663, msg: 'invalid app_id' }) },
  })
  await assert.rejects(
    business.runtime.start(),
    (error) => {
      assert.match(error.message, /cannot read bot info/)
      assert.match(error.message, /99991663/)
      return true
    },
  )
  assert.equal(business.fake.state.wsStarted, false)
  assert.equal(await business.runtime.send('x'), false)
  await business.runtime.stop()

  const incomplete = makeRuntime({
    fakeOptions: { onRequest: () => ({ code: 0, bot: { app_name: 'No Id' } }) },
  })
  await assert.rejects(incomplete.runtime.start(), /missing open_id/)
  await incomplete.runtime.stop()

  const transport = makeRuntime({
    fakeOptions: {
      onRequest: () => Promise.reject(new Error('network down')),
    },
  })
  await assert.rejects(transport.runtime.start(), /cannot read bot info.*network down/s)
  await transport.runtime.stop()
})

test('lifecycle: bot info is bounded by connectTimeoutMs', async () => {
  const { runtime } = makeRuntime({
    config: { connectTimeoutMs: 20 },
    fakeOptions: { onRequest: () => new Promise(() => {}) },
  })
  const started = Date.now()
  await assert.rejects(runtime.start(), /timed out/)
  assert.ok(Date.now() - started < 500)
  await runtime.stop()
})

test('lifecycle: no onReady within connectTimeoutMs rejects and closes the socket', async () => {
  const { runtime, fake } = makeRuntime({
    config: { connectTimeoutMs: 20 },
    fakeOptions: { autoReady: false },
  })
  const started = Date.now()
  await assert.rejects(runtime.start(), /websocket not ready within 20ms/)
  assert.ok(Date.now() - started < 500)
  assert.equal(fake.state.wsClosed, true)
  assert.deepEqual(fake.state.closes[0], { force: true })
  assert.equal(await runtime.send('after timeout'), false)
  await runtime.stop()
})

test('lifecycle: ws.start rejection rejects startup and cleans up', async () => {
  const { runtime, fake } = makeRuntime({
    config: { connectTimeoutMs: 100 },
    fakeOptions: {
      autoReady: false,
      onStart: () => Promise.reject(new Error('handshake failed')),
    },
  })
  await assert.rejects(runtime.start(), /handshake failed/)
  assert.equal(fake.state.wsClosed, true)
  await runtime.stop()
})

test('lifecycle: stop closes the socket, is idempotent and blocks later events/sends', async (t) => {
  const core = []
  const { runtime, fake, logger } = makeRuntime({ sendInput: (text) => core.push(text) })
  await runtime.start()
  emit(fake, receiveEvent())
  assert.deepEqual(core, ['hello'])

  const handler = fake.state.handlers['im.message.receive_v1']
  await runtime.stop()
  assert.equal(fake.state.wsClosed, true)
  assert.deepEqual(fake.state.closes[0], { force: true })
  await runtime.stop()

  emit(fake, receiveEvent({ messageId: 'om-after', text: 'after' }))
  handler(receiveEvent({ messageId: 'om-direct', text: 'direct' }))
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('later'), false)

  await assert.rejects(runtime.start(), /already stopped/)
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('accepted p2p message')))
})

test('lifecycle: WS callbacks are logged with the backend prefix', async (t) => {
  const logger = silentLogger()
  const { runtime, fake } = makeRuntime({ logger })
  await runtime.start()
  t.after(() => runtime.stop())

  fake.state.wsOptions.onReconnecting()
  fake.state.wsOptions.onError(new Error('socket dropped'))
  fake.state.wsOptions.onReconnected()

  assert.ok(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args[0].includes('websocket reconnecting')))
  assert.ok(logger.entries.some((entry) => entry.level === 'error'
    && entry.args[0].includes('websocket error: socket dropped')))
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('websocket reconnected')))
})

test('lifecycle: state.load failures reject startup rather than starting blind', async () => {
  const { runtime, fake } = makeRuntime({
    state: {
      async load() {
        throw new Error('state unreadable')
      },
      async save() {},
      async flush() {},
    },
  })
  await assert.rejects(runtime.start(), /state unreadable/)
  assert.equal(fake.state.wsStarted, false)
  await runtime.stop()
})
