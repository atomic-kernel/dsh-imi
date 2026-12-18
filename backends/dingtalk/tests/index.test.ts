import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as backend from '../src/index.js'

const logger = { info() {}, warn() {} }

test('the module exports exactly the three contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
  for (const name of Object.keys(backend)) assert.equal(typeof backend[name as keyof typeof backend], 'function')
})

test('start fails fast on a missing context', async () => {
  await assert.rejects(backend.imi_backend_start({}, undefined), /missing context.logger/)
  await assert.rejects(backend.imi_backend_start({}, { input: () => {} }), /missing context.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: { info() {} }, input: () => {} }), /missing context.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger, input: 'nope' }), /missing context.input/)
})

test('start fails on missing credentials, naming the environment variable', async () => {
  await assert.rejects(
    backend.imi_backend_start(
      { clientIdEnv: 'DSH_IMI_DINGTALK_TEST_UNSET_ID', clientSecretEnv: 'DSH_IMI_DINGTALK_TEST_UNSET_SECRET' },
      { logger, input: () => {} },
    ),
    /missing clientId in env "DSH_IMI_DINGTALK_TEST_UNSET_ID"/,
  )
})

test('send returns false and stop is a no-op before start', async () => {
  assert.equal(await backend.imi_backend_send('x'), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('x'), false)
})

test('no source file statically imports the DingTalk SDK; only index.ts imports it lazily', () => {
  const dir = fileURLToPath(new URL('../src/', import.meta.url))
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'))
  assert.ok(files.includes('index.ts'))
  for (const name of files) {
    const source = readFileSync(join(dir, name), 'utf8')
    assert.doesNotMatch(source, /^\s*import\b.*dingtalk-stream.*$/m, `${name} must not import the SDK at module top level`)
    assert.doesNotMatch(source, /from\s+['"]dingtalk-stream['"]/, `${name} must not re-export the SDK`)
  }
  const index = readFileSync(join(dir, 'index.ts'), 'utf8')
  assert.match(index, /const SDK_SPECIFIER = 'dingtalk-stream'/)
  assert.match(index, /await import\(SDK_SPECIFIER\)/, 'the SDK is imported inside imi_backend_start')
})
