import test from 'node:test'
import assert from 'node:assert/strict'

import {
  imi_backend_send,
  imi_backend_start,
  imi_backend_stop,
} from '../src/index.mjs'
import { silentLogger } from './helpers.mjs'

test('index: exports exactly the three backend contract functions', () => {
  assert.equal(typeof imi_backend_start, 'function')
  assert.equal(typeof imi_backend_stop, 'function')
  assert.equal(typeof imi_backend_send, 'function')
})

test('index: send before start and stop before start are safe', async () => {
  assert.equal(await imi_backend_send('hello'), false)
  await imi_backend_stop()
})

test('index: start without context.logger or context.input fails fast with the contract message', async () => {
  await assert.rejects(
    imi_backend_start({}, {}),
    (error) => error.message === 'imi_backend_start: missing context.logger',
  )
  await assert.rejects(imi_backend_start({}), /missing context.logger/)
  await assert.rejects(
    imi_backend_start({}, { logger: silentLogger() }),
    (error) => error.message === 'imi_backend_start: missing context.input',
  )
})

test('index: missing credentials reject before loading the SDK', async () => {
  const saved = {
    id: process.env.DSH_IMI_FEISHU_APP_ID,
    secret: process.env.DSH_IMI_FEISHU_APP_SECRET,
  }
  delete process.env.DSH_IMI_FEISHU_APP_ID
  delete process.env.DSH_IMI_FEISHU_APP_SECRET
  try {
    await assert.rejects(
      imi_backend_start({}, { logger: silentLogger(), input: () => {} }),
      /missing bot credentials/,
    )
  } finally {
    if (saved.id === undefined) delete process.env.DSH_IMI_FEISHU_APP_ID
    else process.env.DSH_IMI_FEISHU_APP_ID = saved.id
    if (saved.secret === undefined) delete process.env.DSH_IMI_FEISHU_APP_SECRET
    else process.env.DSH_IMI_FEISHU_APP_SECRET = saved.secret
  }
  assert.equal(await imi_backend_send('after failure'), false)
  await imi_backend_stop()
})
