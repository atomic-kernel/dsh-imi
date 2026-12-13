import test from 'node:test'
import assert from 'node:assert/strict'

import * as backend from '../src/index.mjs'
import { FakeWebSocket, callableLogger, silentLogger } from './helpers.mjs'

const ENV_NAME = 'DSH_IMI_DISCORD_INDEX_TEST_TOKEN'

test('index: exposes exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), [
    'imi_backend_send',
    'imi_backend_start',
    'imi_backend_stop',
  ])
})

test('index: stop before start is a safe no-op and send returns false', async () => {
  assert.equal(await backend.imi_backend_send('hello'), false)
  await backend.imi_backend_stop()
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('hello'), false)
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

test('index: start fails fast on missing token without touching the network', async () => {
  delete process.env[ENV_NAME]
  await assert.rejects(
    backend.imi_backend_start({ botTokenEnv: ENV_NAME }, { logger: silentLogger(), input: () => {} }),
    (error) => {
      assert.match(error.message, /missing bot token/)
      assert.match(error.message, new RegExp(ENV_NAME))
      return true
    },
  )
  await backend.imi_backend_stop()
})

test('index: start fails fast on invalid config without touching the network', async () => {
  process.env[ENV_NAME] = 'TEST.TOKEN.VALUE'
  try {
    await assert.rejects(
      backend.imi_backend_start(
        { botTokenEnv: ENV_NAME, sendTimeoutMs: 0 },
        { logger: silentLogger(), input: () => {} },
      ),
      /sendTimeoutMs/,
    )
  } finally {
    delete process.env[ENV_NAME]
  }
  await backend.imi_backend_stop()
})

// index.mjs is single-instance per process by contract (one start, one stop),
// so this is the only successful start in the file: it uses the real host
// logger shape (callable ctx.logger) to lock in the gateway/runtime checks.
test('index: successful start is offline with fake WebSocket; stop and restart guard work', async (t) => {
  const originalWebSocket = globalThis.WebSocket
  globalThis.WebSocket = FakeWebSocket
  t.after(() => {
    globalThis.WebSocket = originalWebSocket
    delete process.env[ENV_NAME]
  })

  process.env[ENV_NAME] = 'TEST.TOKEN.VALUE'
  const logger = callableLogger()
  await backend.imi_backend_start(
    { botTokenEnv: ENV_NAME, sendTimeoutMs: 100 },
    { logger, input: () => {} },
  )
  assert.equal(await backend.imi_backend_send('before input'), false)

  await backend.imi_backend_stop()
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('after stop'), false)
  // The callable logger really received the backend's log lines.
  assert.ok(logger.entries.some((entry) => entry.level === 'info'))

  await assert.rejects(
    backend.imi_backend_start(
      { botTokenEnv: ENV_NAME },
      { logger: silentLogger(), input: () => {} },
    ),
    /backend already stopped/,
  )
})
