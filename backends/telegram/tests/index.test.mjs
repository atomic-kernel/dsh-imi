import test from 'node:test'
import assert from 'node:assert/strict'

import * as backend from '../src/index.mjs'
import { silentLogger } from './helpers.mjs'

test('index: exposes exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), [
    'imi_backend_send',
    'imi_backend_start',
    'imi_backend_stop',
  ])
})

test('index: stop before start is safe and send returns false', async () => {
  assert.equal(await backend.imi_backend_send('hello'), false)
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
  const envName = 'DSH_IMI_TELEGRAM_TEST_TOKEN_NOT_SET'
  delete process.env[envName]
  await assert.rejects(
    backend.imi_backend_start({ botTokenEnv: envName }, { logger: silentLogger(), input: () => {} }),
    (error) => {
      assert.match(error.message, /missing bot token/)
      assert.match(error.message, new RegExp(envName))
      return true
    },
  )
  await backend.imi_backend_stop()
})

test('index: start fails fast on invalid config', async () => {
  const envName = 'DSH_IMI_TELEGRAM_TEST_TOKEN_SET'
  process.env[envName] = '123:token'
  try {
    await assert.rejects(
      backend.imi_backend_start(
        { botTokenEnv: envName, sendLimitPerMinute: 99 },
        { logger: silentLogger(), input: () => {} },
      ),
      /sendLimitPerMinute/,
    )
  } finally {
    delete process.env[envName]
  }
  await backend.imi_backend_stop()
})
