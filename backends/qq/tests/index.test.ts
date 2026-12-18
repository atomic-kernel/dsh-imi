import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'

import * as backend from '../src/index.js'

import { makeLogger } from './helpers.js'

const context = { logger: makeLogger(), input: () => {} }

test('index: exports exactly the three backend contract functions', () => {
  const functions = Object.keys(backend).filter((key) => typeof (backend as Record<string, unknown>)[key] === 'function')
  assert.deepEqual(functions.sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
})

test('index: a missing logger or input fails start with the contract message', async () => {
  await assert.rejects(backend.imi_backend_start({}, undefined), /imi_backend_start: missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { input: () => {} } as never), /imi_backend_start: missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: { info: 'nope' } } as never), /imi_backend_start: missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: makeLogger() } as never), /imi_backend_start: missing context\.input/)
})

test('index: send before start and stop without start are safe', async () => {
  assert.equal(await backend.imi_backend_send('nobody started me'), false)
  await backend.imi_backend_stop()
})

test('index: missing credentials fail start before anything is connected', async () => {
  const config = { appIdEnv: 'QQ_TEST_UNSET_APP_ID', appSecretEnv: 'QQ_TEST_UNSET_APP_SECRET' }
  await assert.rejects(backend.imi_backend_start(config, context), /missing bot credentials in env "QQ_TEST_UNSET_APP_ID"/)
  // With credentials present, an invalid backend key still fails the load (before any network call).
  process.env.QQ_TEST_UNSET_APP_ID = 'app-1'
  process.env.QQ_TEST_UNSET_APP_SECRET = 'secret-1'
  try {
    await assert.rejects(backend.imi_backend_start({ ...config, sendTimeoutMs: 0 }, context), /invalid config "sendTimeoutMs"/)
    await assert.rejects(backend.imi_backend_start({ ...config, markdown: 'yes' }, context), /invalid config "markdown"/)
  } finally {
    delete process.env.QQ_TEST_UNSET_APP_ID
    delete process.env.QQ_TEST_UNSET_APP_SECRET
  }
})

test('index: the compiled backend never imports the SDK statically', async () => {
  const directory = new URL('../src/', import.meta.url)
  for (const file of await readdir(directory)) {
    if (!file.endsWith('.js')) continue
    const source = await readFile(new URL(file, directory), 'utf8')
    assert.doesNotMatch(source, /^\s*import\s[^;]*@tencent-connect/m, `${file} must not statically import the SDK`)
    assert.doesNotMatch(source, /^\s*export\s[^;]*from\s+['"]@tencent-connect/m, `${file} must not re-export the SDK`)
  }
})
