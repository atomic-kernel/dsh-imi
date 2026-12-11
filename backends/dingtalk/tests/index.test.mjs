import test from 'node:test'
import assert from 'node:assert/strict'

import * as backend from '../src/index.mjs'
import { silentLogger } from './helpers.mjs'

const ENV_ID = 'DSH_IMI_TEST_DINGTALK_CLIENT_ID'
const ENV_SECRET = 'DSH_IMI_TEST_DINGTALK_CLIENT_SECRET'

function withEnv(values, fn) {
  const previous = {}
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
}

test('index: exposes exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), [
    'imi_backend_send',
    'imi_backend_start',
    'imi_backend_stop',
  ])
  for (const name of Object.keys(backend)) {
    assert.equal(typeof backend[name], 'function')
  }
})

test('index: stop before start is safe and send returns false', async () => {
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('hello'), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('hello'), false)
})

test('index: start validates context.logger and context.input first', async () => {
  await assert.rejects(
    backend.imi_backend_start({}, {}),
    (error) => error.message === 'imi_backend_start: missing context.logger',
  )
  await assert.rejects(
    backend.imi_backend_start(undefined, undefined),
    (error) => error.message === 'imi_backend_start: missing context.logger',
  )
  await assert.rejects(
    backend.imi_backend_start({}, { logger: silentLogger() }),
    (error) => error.message === 'imi_backend_start: missing context.input',
  )
})

test('index: missing credentials fail fast without touching the network', async () => {
  await withEnv({ [ENV_ID]: undefined, [ENV_SECRET]: undefined }, async () => {
    await assert.rejects(
      backend.imi_backend_start(
        { clientIdEnv: ENV_ID, clientSecretEnv: ENV_SECRET },
        { logger: silentLogger(), input: () => {} },
      ),
      (error) => error.message.includes(`missing clientId in env "${ENV_ID}"`),
    )
    assert.equal(await backend.imi_backend_send('hello'), false)
    await backend.imi_backend_stop()
  })
})

test('index: invalid config fails fast and leaves no runtime behind', async () => {
  await withEnv({ [ENV_ID]: 'id-1', [ENV_SECRET]: 'secret-1' }, async () => {
    await assert.rejects(
      backend.imi_backend_start(
        {
          clientIdEnv: ENV_ID,
          clientSecretEnv: ENV_SECRET,
          allowedUsers: 'not-an-array',
        },
        { logger: silentLogger(), input: () => {} },
      ),
      /invalid config "allowedUsers"/,
    )

    await assert.rejects(
      backend.imi_backend_start(
        {
          clientIdEnv: ENV_ID,
          clientSecretEnv: ENV_SECRET,
          outboundQuote: 'last-input',
        },
        { logger: silentLogger(), input: () => {} },
      ),
      /only "none" is supported/,
    )

    assert.equal(await backend.imi_backend_send('hello'), false)
    await backend.imi_backend_stop()
  })
})
