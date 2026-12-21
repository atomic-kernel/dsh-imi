import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import * as backend from '../src/index.js'
import { textBubble } from '../../shared/src/bubble.js'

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
  await assert.rejects(backend.imi_backend_start({}, { logger, input: () => {} }), /missing context.stage/)
})

test('start fails on missing credentials, naming the environment variable', async () => {
  await assert.rejects(
    backend.imi_backend_start(
      { clientIdEnv: 'DSH_IMI_DINGTALK_TEST_UNSET_ID', clientSecretEnv: 'DSH_IMI_DINGTALK_TEST_UNSET_SECRET' },
      { logger, input: () => {}, stage: async () => '' },
    ),
    /missing clientId in env "DSH_IMI_DINGTALK_TEST_UNSET_ID"/,
  )
})

test('send returns false and stop is a no-op before start; a non-bubble is false too', async () => {
  assert.equal(await backend.imi_backend_send(textBubble('x')), false)
  assert.equal(await backend.imi_backend_send('x' as unknown as ReturnType<typeof textBubble>), false)
  assert.equal(await backend.imi_backend_send(null as unknown as ReturnType<typeof textBubble>), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send(textBubble('x')), false)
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

test('source layout: the media path is wired as designed (§13.2), reads the disk only to upload, never writes, never uses the SDK token', () => {
  const dir = fileURLToPath(new URL('../src/', import.meta.url))
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'))
  for (const name of ['api.ts', 'inbound.ts', 'outbound.ts', 'runtime.ts', 'index.ts']) assert.ok(files.includes(name), `${name} exists`)
  const sources = new Map(files.map((name) => [name, readFileSync(join(dir, name), 'utf8')]))
  const index = sources.get('index.ts')!
  assert.match(index, /stage: stage as StageFn/, "the core's stage reaches the runtime")
  assert.match(index, /runtime\.send\(bubble\)/, 'imi_backend_send forwards the bubble untouched')
  assert.doesNotMatch(index, /bubbleToText/, 'the text-only fallback is gone')
  // 合同 §16 / backends/README §8：运行时不写磁盘；唯一的读取是出站上传的 stat + createReadStream。
  for (const [name, source] of sources) {
    assert.doesNotMatch(source, /\b(writeFile|appendFile|mkdir|mkdtemp|createWriteStream|rename|unlink|rm|rmSync)\b/, `${name} must not touch the file system for writing`)
    assert.doesNotMatch(source, /getAccessToken/, `${name} must not use the SDK's legacy token helper`)
    if (name !== 'runtime.ts') assert.doesNotMatch(source, /from\s+['"]node:fs/, `${name} must not read the file system`)
  }
  const runtime = sources.get('runtime.ts')!
  assert.match(runtime, /import \{ createReadStream \} from 'node:fs'/)
  assert.match(runtime, /import \{ stat \} from 'node:fs\/promises'/)
  assert.match(sources.get('api.ts')!, /from '\.\.\/\.\.\/shared\/src\/multipart\.js'/, 'uploads go through the shared streaming multipart builder')
})
