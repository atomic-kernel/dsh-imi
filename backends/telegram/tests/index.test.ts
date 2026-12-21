import assert from 'node:assert/strict'
import test from 'node:test'

import * as backend from '../src/index.js'
import { textBubble } from '../../shared/src/bubble.js'
import type { BackendContext } from '../src/index.js'
import { silentLogger, type TestHooks } from './helpers.js'

const TOKEN_ENV = 'DSH_IMI_TELEGRAM_TEST_TOKEN'
const TOKEN = '123456:TESTTOKEN_abcdefghijklmnopqrstuvwxyz'

const context = () => ({ logger: silentLogger(), input: () => {}, stage: async () => '' })

/** Set an environment variable for the duration of one test. */
function useEnv(t: TestHooks, name: string, value: string | undefined): void {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
}

test('index: exposes exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
  for (const name of Object.keys(backend)) {
    assert.equal(typeof backend[name as keyof typeof backend], 'function')
  }
})

test('index: stop before start is a no-op and send returns false', async () => {
  assert.equal(await backend.imi_backend_send(textBubble('hello')), false)
  assert.equal(await backend.imi_backend_send('hello' as unknown as ReturnType<typeof textBubble>), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send(textBubble('hello')), false)
})

test('index: start validates context.logger and context.input first', async () => {
  await assert.rejects(backend.imi_backend_start({}, {}), /^Error: imi_backend_start: missing context\.logger$/)
  await assert.rejects(backend.imi_backend_start(undefined, undefined), /missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: silentLogger() }), /^Error: imi_backend_start: missing context\.input$/)
  await assert.rejects(backend.imi_backend_start({}, { logger: silentLogger(), input: 'nope' } as unknown as Partial<BackendContext>), /missing context\.input/)
  await assert.rejects(backend.imi_backend_start({}, { logger: silentLogger(), input: () => {} } as unknown as Partial<BackendContext>), /missing context\.stage/)
})

test('index: start fails fast on a missing token without touching the network', async (t) => {
  useEnv(t, 'DSH_IMI_TELEGRAM_TEST_TOKEN_NOT_SET', undefined)
  await assert.rejects(
    backend.imi_backend_start({ botTokenEnv: 'DSH_IMI_TELEGRAM_TEST_TOKEN_NOT_SET' }, context()),
    (error: Error) => {
      assert.match(error.message, /missing or malformed bot token in env "DSH_IMI_TELEGRAM_TEST_TOKEN_NOT_SET"/)
      return true
    },
  )
})

test('index: start fails fast on an invalid config key without touching the network', async (t) => {
  useEnv(t, TOKEN_ENV, TOKEN)
  await assert.rejects(
    backend.imi_backend_start({ botTokenEnv: TOKEN_ENV, allowedUsers: '@alice' }, context()),
    /invalid config "allowedUsers"/,
  )
  assert.equal(await backend.imi_backend_send(textBubble('hello')), false)
})
