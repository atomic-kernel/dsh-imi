import test from 'node:test'
import assert from 'node:assert/strict'
import * as backend from '../src/index.mjs'
import { silentLogger } from './helpers.mjs'

test('exports exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), [
    'imi_backend_send',
    'imi_backend_start',
    'imi_backend_stop',
  ])
  assert.equal(typeof backend.imi_backend_start, 'function')
  assert.equal(typeof backend.imi_backend_stop, 'function')
  assert.equal(typeof backend.imi_backend_send, 'function')
})

test('missing logger or input throws the exact contract error', async () => {
  await assert.rejects(
    () => backend.imi_backend_start({}, {}),
    (error) => error.message === 'imi_backend_start: missing context.logger',
  )
  await assert.rejects(
    () => backend.imi_backend_start({}, { logger: silentLogger() }),
    (error) => error.message === 'imi_backend_start: missing context.input',
  )
})

test('invalid config fails fast before any backend start', async () => {
  await assert.rejects(
    () => backend.imi_backend_start({ accessMode: 'bogus' }, { logger: silentLogger(), input: () => {} }),
    /"accessMode"/,
  )
})

test('auth missing fails fast without loading Baileys, then stop is safe', async () => {
  const authDir = `/tmp/dsh-imi-whatsapp-test-missing-${process.pid}-${Date.now()}`
  await assert.rejects(
    () => backend.imi_backend_start(
      { authDir, accessMode: 'self-only', allowedUsers: [] },
      { logger: silentLogger(), input: () => {} },
    ),
    (error) => error.code === 'AUTH_MISSING',
  )
  assert.equal(await backend.imi_backend_send('x'), false)
  await backend.imi_backend_stop()
  await backend.imi_backend_stop()
})
