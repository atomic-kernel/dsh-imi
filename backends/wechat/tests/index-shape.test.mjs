import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { silentLogger } from './helpers.mjs'

test('index: exports exactly the three backend contract functions', async () => {
  const module = await import('../src/index.mjs')
  assert.deepEqual(
    Object.keys(module).sort(),
    ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'],
  )
})

test('index: context checks are first and use the exact contract messages', async () => {
  const { imi_backend_start, imi_backend_stop } = await import('../src/index.mjs')
  await assert.rejects(
    imi_backend_start({}, {}),
    (error) => error.message === 'imi_backend_start: missing context.logger',
  )
  await assert.rejects(
    imi_backend_start({}, { logger: silentLogger() }),
    (error) => error.message === 'imi_backend_start: missing context.input',
  )
  await imi_backend_stop()
})

test('index: missing token file fails start with a login hint', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-wechat-index-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { imi_backend_start, imi_backend_stop } = await import('../src/index.mjs')
  t.after(() => imi_backend_stop())

  await assert.rejects(
    imi_backend_start({
      tokenFile: join(dir, 'missing.json'),
      stateFile: join(dir, 'state.json'),
    }, { logger: silentLogger(), input: () => {} }),
    (error) => error.code === 'TOKEN_MISSING' && error.message.includes('login script'),
  )
})
