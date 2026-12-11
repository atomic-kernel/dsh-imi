import test from 'node:test'
import assert from 'node:assert/strict'

import * as backend from '../src/index.mjs'
import { createRuntimeSlot } from '../src/runtime.mjs'
import { deferred, silentLogger } from './helpers.mjs'

function fakeRuntime(overrides = {}) {
  return {
    start: async () => {},
    stop: async () => {},
    send: async () => true,
    ...overrides,
  }
}

test('index: exposes exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), [
    'imi_backend_send',
    'imi_backend_start',
    'imi_backend_stop',
  ])
})

test('index: start validates context.logger and context.input first', async () => {
  await assert.rejects(
    backend.imi_backend_start({}, {}),
    /^Error: imi_backend_start: missing context\.logger$/,
  )
  await assert.rejects(
    backend.imi_backend_start(undefined, undefined),
    /missing context\.logger/,
  )
  await assert.rejects(
    backend.imi_backend_start({}, { logger: silentLogger() }),
    /^Error: imi_backend_start: missing context\.input$/,
  )
})

test('index: missing credentials fail before the SDK is loaded', async () => {
  const botEnv = 'DSH_IMI_WECOM_TEST_INDEX_BOT_NOT_SET'
  const secretEnv = 'DSH_IMI_WECOM_TEST_INDEX_SECRET_NOT_SET'
  delete process.env[botEnv]
  delete process.env[secretEnv]

  await assert.rejects(
    backend.imi_backend_start(
      { botIdEnv: botEnv, secretEnv },
      { logger: silentLogger(), input: () => {} },
    ),
    (error) => {
      assert.match(error.message, /missing bot id/)
      assert.match(error.message, new RegExp(botEnv))
      return true
    },
  )
  assert.equal(await backend.imi_backend_send('after failure'), false)
})

test('index: invalid config fails before the SDK is loaded', async () => {
  const botEnv = 'DSH_IMI_WECOM_TEST_INDEX_BOT_SET'
  const secretEnv = 'DSH_IMI_WECOM_TEST_INDEX_SECRET_SET'
  process.env[botEnv] = 'bot-value'
  process.env[secretEnv] = 'secret-value'
  try {
    await assert.rejects(
      backend.imi_backend_start(
        { botIdEnv: botEnv, secretEnv, allowedUsers: ['ok', ''] },
        { logger: silentLogger(), input: () => {} },
      ),
      /allowedUsers/,
    )
  } finally {
    delete process.env[botEnv]
    delete process.env[secretEnv]
  }
})

test('index: stop before start is safe and a later start is rejected', async () => {
  assert.equal(await backend.imi_backend_send('before start'), false)
  await backend.imi_backend_stop()
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('after stop'), false)
  await assert.rejects(
    backend.imi_backend_start({}, { logger: silentLogger(), input: () => {} }),
    /already stopped/,
  )
})

test('slot: starts, forwards send, rejects double start and stops idempotently', async () => {
  const calls = []
  const runtime = fakeRuntime({
    start: async () => { calls.push('start') },
    stop: async () => { calls.push('stop') },
    send: async (text) => {
      calls.push(`send:${text}`)
      return true
    },
  })
  const slot = createRuntimeSlot({ createRuntime: () => runtime })

  await slot.start()
  assert.equal(await slot.send('one'), true)
  await assert.rejects(slot.start(), /already started/)
  await slot.stop()
  await slot.stop()
  assert.equal(await slot.send('two'), false)
  assert.deepEqual(calls, ['start', 'send:one', 'stop'])
})

test('slot: stop interrupts a pending start and send stays false', async () => {
  const gate = deferred()
  let stopped = 0
  const runtime = fakeRuntime({
    start: () => gate.promise,
    stop: async () => { stopped += 1 },
  })
  const slot = createRuntimeSlot({ createRuntime: () => runtime })

  const starting = slot.start()
  assert.equal(await slot.send('while starting'), false)
  await slot.stop()
  gate.resolve()
  await assert.rejects(starting, /stopped/i)
  assert.ok(stopped >= 1)
  assert.equal(await slot.send('after stopped start'), false)
})

test('slot: start failure cleans up and slot itself can retry', async () => {
  let attempts = 0
  let stopped = 0
  const failing = fakeRuntime({
    start: async () => { throw new Error('start failed') },
    stop: async () => { stopped += 1 },
  })
  const good = fakeRuntime()
  const slot = createRuntimeSlot({
    createRuntime: () => {
      attempts += 1
      return attempts === 1 ? failing : good
    },
  })

  await assert.rejects(slot.start(), /start failed/)
  assert.equal(stopped, 1)
  assert.equal(await slot.send('after failure'), false)

  await slot.start()
  assert.equal(await slot.send('after retry'), true)
  await slot.stop()
})
