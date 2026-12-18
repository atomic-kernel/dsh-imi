import assert from 'node:assert/strict'
import test from 'node:test'

import * as backend from '../src/index.js'
import type { BackendContext } from '../src/index.js'
import { silentLogger, type TestHooks } from './helpers.js'

const BOT_ENV = 'DSH_IMI_SLACK_TEST_BOT_TOKEN'
const APP_ENV = 'DSH_IMI_SLACK_TEST_APP_TOKEN'
const BOT_TOKEN = 'xoxb-1234567890123-abcdefghijklmn'
const APP_TOKEN = 'xapp-1-234567890123-abcdefghijklmno'
const config = { botTokenEnv: BOT_ENV, appTokenEnv: APP_ENV }
const context = (): BackendContext => ({ logger: silentLogger(), input: () => {} })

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

/** Replace global fetch for one test; returns the number of calls made. */
function stubFetch(t: TestHooks, handler: (url: string) => Response | Promise<Response>): () => number {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async (input: unknown) => {
    calls += 1
    return handler(String(input))
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = original
  })
  return () => calls
}

const json = (body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } })

test('index: exposes exactly the three backend contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
})

test('index: stop before start is a no-op and send returns false', async () => {
  assert.equal(await backend.imi_backend_send('hello'), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('hello'), false)
})

test('index: start validates context.logger and context.input first', async () => {
  await assert.rejects(backend.imi_backend_start({}, {}), /^Error: imi_backend_start: missing context\.logger$/)
  await assert.rejects(backend.imi_backend_start(undefined, undefined), /missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: silentLogger() }), /^Error: imi_backend_start: missing context\.input$/)
  await assert.rejects(
    backend.imi_backend_start({}, { logger: silentLogger(), input: 'nope' } as unknown as Partial<BackendContext>),
    /missing context\.input/,
  )
})

test('index: configuration errors fail start without touching the network', async (t) => {
  const calls = stubFetch(t, () => json({ ok: true }))
  useEnv(t, BOT_ENV, undefined)
  useEnv(t, APP_ENV, undefined)
  await assert.rejects(backend.imi_backend_start(config, context()), new RegExp(`missing bot token in environment variable "${BOT_ENV}"`))
  useEnv(t, BOT_ENV, APP_TOKEN)
  useEnv(t, APP_ENV, BOT_TOKEN)
  await assert.rejects(backend.imi_backend_start(config, context()), new RegExp(`invalid bot token in environment variable "${BOT_ENV}": expected a token starting with xoxb-`))
  useEnv(t, BOT_ENV, BOT_TOKEN)
  useEnv(t, APP_ENV, APP_TOKEN)
  await assert.rejects(backend.imi_backend_start({ ...config, allowedUsers: 'U1' }, context()), /invalid config "allowedUsers"/)
  assert.equal(calls(), 0)
  assert.equal(await backend.imi_backend_send('hello'), false)
})

test('index: a rejected bot token fails start; a fixed token starts; a second start is rejected', async (t) => {
  useEnv(t, BOT_ENV, BOT_TOKEN)
  useEnv(t, APP_ENV, APP_TOKEN)
  let rejected = true
  const calls = stubFetch(t, (url) => {
    if (url.endsWith('/auth.test')) {
      return rejected ? json({ ok: false, error: 'invalid_auth' }) : json({ ok: true, user_id: 'U1', team_id: 'T1' })
    }
    // The connection loop starts after start returns; a network error here keeps it offline.
    return Promise.reject(new TypeError('offline'))
  })
  await assert.rejects(
    backend.imi_backend_start(config, context()),
    /the bot token was rejected \(slack auth\.test failed \(HTTP 200\): invalid_auth\); check the environment variable that holds it/,
  )
  assert.equal(await backend.imi_backend_send('hello'), false, 'a failed start leaves nothing behind')
  rejected = false
  await backend.imi_backend_start(config, context())
  assert.equal(await backend.imi_backend_send('hello'), false, 'no output point until the first input')
  await assert.rejects(backend.imi_backend_start(config, context()), /dsh-imi slack: backend already started/)
  assert.ok(calls() >= 2, 'auth.test ran again; the connection loop keeps trying in the background')
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('hello'), false)
})

test('index: a transient auth.test failure does not fail start', async (t) => {
  useEnv(t, BOT_ENV, BOT_TOKEN)
  useEnv(t, APP_ENV, APP_TOKEN)
  stubFetch(t, () => Promise.reject(new TypeError('offline')))
  await backend.imi_backend_start(config, context())
  assert.equal(await backend.imi_backend_send('hello'), false)
  await backend.imi_backend_stop()
})
