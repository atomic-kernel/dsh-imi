import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'

import * as backend from '../src/index.js'
import { textBubble } from '../../shared/src/bubble.js'

import { makeLogger } from './helpers.js'

const context = { logger: makeLogger(), input: () => {}, stage: async () => '' }

test('index: exports exactly the three backend contract functions', () => {
  const functions = Object.keys(backend).filter((key) => typeof (backend as Record<string, unknown>)[key] === 'function')
  assert.deepEqual(functions.sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
})

test('index: a missing logger, input or stage fails start with the contract message', async () => {
  await assert.rejects(backend.imi_backend_start({}, undefined), /imi_backend_start: missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { input: () => {} } as never), /imi_backend_start: missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: { info: 'nope' } } as never), /imi_backend_start: missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: makeLogger() } as never), /imi_backend_start: missing context\.input/)
  await assert.rejects(backend.imi_backend_start({}, { logger: makeLogger(), input: () => {} } as never), /imi_backend_start: missing context\.stage/)
})

test('index: send before start and stop without start are safe; a non-bubble is never sent', async () => {
  assert.equal(await backend.imi_backend_send(textBubble('nobody started me')), false)
  assert.equal(await backend.imi_backend_send('not a bubble' as never), false)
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

test('index: the sources wire the contract as designed (stage in, bubble out, fs read-only, SDK lazy)', async () => {
  const directory = new URL('../src/', import.meta.url)
  const files = (await readdir(directory)).filter((file) => file.endsWith('.ts')).sort()
  assert.deepEqual(files, ['config.ts', 'crypto.ts', 'inbound.ts', 'index.ts', 'platform.ts', 'runtime.ts'])
  const sources = new Map<string, string>()
  for (const file of files) sources.set(file, await readFile(new URL(file, directory), 'utf8'))

  // `stage` reaches the runtime and the bubble is forwarded as is: no text degradation any more.
  const index = sources.get('index.ts') ?? ''
  assert.match(index, /stage: context\.stage/)
  assert.match(index, /runtime\.send\(bubble\)/)
  assert.doesNotMatch(index, /bubbleToText/)

  // The backend writes nothing to disk: the only `node:fs` import is the outbound read in runtime.ts.
  const fsImports = [...sources].flatMap(([file, source]) => source.split('\n').filter((line) => /\bnode:fs\b/.test(line)).map((line) => [file, line]))
  assert.deepEqual(fsImports, [['runtime.ts', "import { readFile, stat } from 'node:fs/promises'"]])

  // The SDK is only reached through a dynamic import(): the module loads without it.
  for (const [file, source] of sources) {
    for (const line of source.split('\n')) {
      if (!/\bimport\b/.test(line) || !line.includes('@wecom/aibot-node-sdk')) continue // the error message naming the package is fine
      if (/^\s*(import|export)\s+type\b/.test(line)) continue // type-only: erased when compiling
      assert.match(line, /import\(/, `${file} must only reference the SDK through a dynamic import(): ${line.trim()}`)
    }
  }
})
