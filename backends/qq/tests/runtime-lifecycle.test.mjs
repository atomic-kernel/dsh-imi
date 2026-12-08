import test from 'node:test'
import assert from 'node:assert/strict'

import { createRuntime } from '../src/runtime.mjs'
import { baseConfig, createFakeBot, silentLogger } from './helpers.mjs'

function makeRuntime(options = {}) {
  const fake = createFakeBot(options)
  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger: options.logger ?? silentLogger(),
    sendInput: 'sendInput' in options ? options.sendInput : () => {},
    createBot: options.createBot ?? fake.factory,
    now: options.now,
  })
  return { runtime, fake }
}

test('lifecycle: start creates the SDK bot with the required options and waits for ready', async (t) => {
  const logger = silentLogger()
  const { runtime, fake } = makeRuntime({ logger })
  await runtime.start()
  t.after(() => runtime.stop())

  assert.equal(fake.state.started, true)
  assert.equal(fake.state.options.accountId, 'dsh-imi-qq')
  assert.equal(fake.state.options.transport, 'websocket')
  assert.equal(fake.state.options.tokenPrefetch, 'sync')
  assert.equal(fake.state.options.markdownSupport, false)
  assert.equal(fake.state.options.appId, 'app-1')
  assert.equal(fake.state.options.appSecret, 'test-secret')
  assert.equal(typeof fake.state.options.logger.info, 'function')
  assert.equal(typeof fake.state.options.logger.error, 'function')
  assert.ok(logger.entries.some((entry) => entry.args[0].startsWith('[dsh-imi:backend:qq]')))
  await assert.rejects(runtime.start(), /already started/)
})

test('lifecycle: resumed also completes startup without waiting for the timeout', async () => {
  const { runtime, fake } = makeRuntime({ autoReady: false })
  const starting = runtime.start()
  fake.handlers.get('resumed')({ user: { id: 'bot-resumed' } })
  await starting
  assert.equal(fake.state.started, true)
  await runtime.stop()
})

test('lifecycle: an immediately resolved bot.start() also completes startup', async (t) => {
  const { runtime, fake } = makeRuntime({
    autoReady: false,
    config: { connectTimeoutMs: 1000 },
    onStart() {
      return Promise.resolve()
    },
  })
  const started = Date.now()
  await runtime.start()
  assert.ok(Date.now() - started < 500)
  assert.equal(fake.state.started, true)
  t.after(() => runtime.stop())
})

test('lifecycle: no ready resolves after connectTimeoutMs and keeps running in background', async (t) => {
  const { runtime, fake } = makeRuntime({
    autoReady: false,
    config: { connectTimeoutMs: 20 },
  })
  const started = Date.now()
  await runtime.start()
  assert.ok(Date.now() - started < 500)
  assert.equal(fake.state.started, true)
  assert.equal(await runtime.send('no output'), false)
  t.after(() => runtime.stop())
})

test('lifecycle: credential/auth startup errors reject and clean up', async () => {
  const { runtime, fake } = makeRuntime({
    autoReady: false,
    config: { connectTimeoutMs: 50 },
    onStart() {
      return Promise.reject(
        Object.assign(new Error('Token fetch failed: HTTP 401'), { httpStatus: 401 }),
      )
    },
  })
  await assert.rejects(runtime.start(), /Token fetch failed/)
  await runtime.stop()
  assert.equal(await runtime.send('after failure'), false)
  assert.equal(fake.state.aborted, true)
  assert.equal(fake.state.stopped, true)
})

test('lifecycle: non-auth startup rejection does not block forever', async (t) => {
  const { runtime, fake } = makeRuntime({
    autoReady: false,
    config: { connectTimeoutMs: 1000 },
    onStart() {
      return Promise.reject(new Error('network down'))
    },
  })
  const started = Date.now()
  await runtime.start()
  assert.ok(Date.now() - started < 500)
  assert.equal(fake.state.started, true)
  t.after(() => runtime.stop())
})

test('lifecycle: createBot/sendInput failures reject start and stop is safe', async () => {
  const boom = makeRuntime({
    createBot() {
      throw new Error('factory boom')
    },
  })
  await assert.rejects(boom.runtime.start(), /factory boom/)
  await boom.runtime.stop()

  const noInput = makeRuntime({ sendInput: null })
  await assert.rejects(noInput.runtime.start(), /sendInput/)
  await noInput.runtime.stop()
})

test('lifecycle: stop is idempotent and start after stop rejects', async () => {
  const { runtime, fake } = makeRuntime()
  await runtime.start()
  await runtime.stop()
  await runtime.stop()
  assert.equal(fake.state.stopped, true)
  assert.equal(await runtime.send('later'), false)
  await assert.rejects(runtime.start(), /already stopped/)
})

test('lifecycle: SDK logger adapter forwards to context.logger with the backend prefix', async () => {
  const logger = silentLogger()
  const { runtime, fake } = makeRuntime({ logger })
  await runtime.start()
  fake.state.options.logger.info('[qqbot] gateway READY')
  fake.state.options.logger.error('[qqbot] boom')
  assert.ok(
    logger.entries.some(
      (entry) =>
        entry.level === 'info' &&
        entry.args[0] === '[dsh-imi:backend:qq] [qqbot] gateway READY',
    ),
  )
  assert.ok(
    logger.entries.some(
      (entry) =>
        entry.level === 'error' &&
        entry.args[0] === '[dsh-imi:backend:qq] [qqbot] boom',
    ),
  )
  await runtime.stop()
})
