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

test('index: missing credentials and invalid keys fail the load before anything is connected', async () => {
  const config = { botIdEnv: 'WECOM_TEST_UNSET_ID', secretEnv: 'WECOM_TEST_UNSET_SECRET' }
  await assert.rejects(backend.imi_backend_start(config, context), /missing bot id in env "WECOM_TEST_UNSET_ID"/)
  process.env.WECOM_TEST_UNSET_ID = 'bot-1'
  try {
    await assert.rejects(backend.imi_backend_start(config, context), /missing secret in env "WECOM_TEST_UNSET_SECRET"/)
    process.env.WECOM_TEST_UNSET_SECRET = 'secret-1'
    try {
      await assert.rejects(backend.imi_backend_start({ ...config, allowedUsers: null }, context), /invalid config "allowedUsers"/)
      await assert.rejects(backend.imi_backend_start({ ...config, wsUrl: 'ws://insecure' }, context), /invalid config "wsUrl"/)
    } finally {
      delete process.env.WECOM_TEST_UNSET_SECRET
    }
  } finally {
    delete process.env.WECOM_TEST_UNSET_ID
  }
})

test('index: the compiled backend never imports the SDK statically', async () => {
  const directory = new URL('../src/', import.meta.url)
  const files = (await readdir(directory)).filter((file) => file.endsWith('.js'))
  assert.ok(files.length >= 5, 'compiled sources are missing; run the build first')
  for (const file of files) {
    const source = await readFile(new URL(file, directory), 'utf8')
    for (const line of source.split('\n')) {
      if (!/\bimport\b/.test(line)) continue // the error message naming the package is fine
      if (!line.includes('@wecom/aibot-node-sdk')) continue
      assert.match(line, /import\(/, `${file} must only reference the SDK through a dynamic import(): ${line.trim()}`)
    }
  }
})
