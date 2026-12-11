import test from 'node:test'
import assert from 'node:assert/strict'

import {
  imi_backend_send,
  imi_backend_start,
  imi_backend_stop,
} from '../src/index.mjs'

test('index: exports exactly the three backend contract functions', () => {
  assert.deepEqual(
    [
      typeof imi_backend_start,
      typeof imi_backend_stop,
      typeof imi_backend_send,
    ],
    ['function', 'function', 'function'],
  )
})

test('index: send/stop before start are safe and do not bind the core port', async () => {
  assert.equal(await imi_backend_send('before start'), false)
  await imi_backend_stop()
  await imi_backend_stop()
})

test('index: missing context.logger fails with the exact contract message', async () => {
  await assert.rejects(
    imi_backend_start({}, {}),
    (error) => error.message === 'imi_backend_start: missing context.logger',
  )
  await imi_backend_stop()
})

test('index: missing context.input fails with the exact contract message', async () => {
  const logger = {
    info() {},
    warn() {},
    error() {},
    debug() {},
  }
  await assert.rejects(
    imi_backend_start({}, { logger }),
    (error) => error.message === 'imi_backend_start: missing context.input',
  )
  await imi_backend_stop()
})

test('index: missing credentials fail before any bot is created', async () => {
  const logger = {
    info() {},
    warn() {},
    error() {},
    debug() {},
  }
  await assert.rejects(
    imi_backend_start(
      {
        appIdEnv: 'QQ_TEST_MISSING_APP_ID',
        appSecretEnv: 'QQ_TEST_MISSING_APP_SECRET',
      },
      { logger, input: () => {} },
    ),
    /missing bot credentials/,
  )
  await imi_backend_stop()
})
