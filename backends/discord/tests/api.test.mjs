import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_USER_AGENT,
  DiscordApiError,
  createDiscordApi,
  normalizeApiBaseUrl,
} from '../src/api.mjs'
import {
  CHANNEL,
  createFakeFetch,
  createFakeScheduler,
  jsonResponse,
} from './helpers.mjs'

const TOKEN = 'SECRET.TOKEN.VALUE_should_not_leak'
const BASE = 'https://discord.test/api/v10/'

function makeApi(handler, extras = {}) {
  const fake = createFakeFetch(handler)
  const api = createDiscordApi({ token: TOKEN, baseUrl: BASE, fetchImpl: fake.fetchImpl, ...extras })
  return { api, ...fake }
}

test('api: createMessage sends the REST v10 request shape', async () => {
  const { api, calls } = makeApi(() => jsonResponse({ id: 'sent-1', channel_id: CHANNEL }))
  const result = await api.createMessage({ channelId: CHANNEL, content: 'hello' })

  assert.deepEqual(result, { id: 'sent-1', channel_id: CHANNEL })
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.url, `${BASE}channels/${CHANNEL}/messages`)
  assert.equal(call.method, 'POST')
  assert.equal(call.headers.authorization, `Bot ${TOKEN}`)
  assert.equal(call.headers['content-type'], 'application/json')
  assert.equal(call.headers.accept, 'application/json')
  assert.equal(call.headers['user-agent'], DEFAULT_USER_AGENT)
  assert.equal(call.redirect, 'error')
  assert.deepEqual(call.body, {
    content: 'hello',
    allowed_mentions: { parse: [], replied_user: false },
  })
  assert.equal(JSON.stringify(call).includes('Bearer'), false)
})

test('api: replyToMessageId adds a message_reference', async () => {
  const { api, calls } = makeApi(() => jsonResponse({ id: 'sent-2' }))
  await api.createMessage({
    channelId: CHANNEL,
    content: 'reply',
    replyToMessageId: '900000000000000001',
  })
  assert.deepEqual(calls[0].body.message_reference, {
    message_id: '900000000000000001',
    channel_id: CHANNEL,
    fail_if_not_exists: false,
  })
})

test('api: 429 retry_after from body becomes retryAfterMs', async () => {
  const { api } = makeApi(() => jsonResponse(
    { message: 'rate limited', retry_after: 1.5, global: false, code: 0 },
    { status: 429 },
  ))
  await assert.rejects(
    api.createMessage({ channelId: CHANNEL, content: 'x' }),
    (error) => {
      assert.ok(error instanceof DiscordApiError)
      assert.equal(error.code, 'RATE_LIMITED')
      assert.equal(error.status, 429)
      assert.equal(error.retryAfterMs, 1_500)
      return true
    },
  )
})

test('api: 429 Retry-After header is the fallback', async () => {
  const { api } = makeApi(() => jsonResponse(
    { message: 'rate limited' },
    { status: 429, headers: { 'Retry-After': '2' } },
  ))
  await assert.rejects(
    api.createMessage({ channelId: CHANNEL, content: 'x' }),
    (error) => {
      assert.equal(error.code, 'RATE_LIMITED')
      assert.equal(error.retryAfterMs, 2_000)
      return true
    },
  )
})

test('api: 429 without retry metadata leaves retryAfterMs undefined', async () => {
  const { api } = makeApi(() => jsonResponse({ message: 'rate limited' }, { status: 429 }))
  await assert.rejects(
    api.createMessage({ channelId: CHANNEL, content: 'x' }),
    (error) => {
      assert.equal(error.code, 'RATE_LIMITED')
      assert.equal(error.retryAfterMs, undefined)
      return true
    },
  )
})

test('api: 401/403/404/400/5xx are classified without leaking the token or body', async () => {
  const cases = [
    [401, { message: '401: Unauthorized', code: 0 }, 'UNAUTHORIZED'],
    [403, { message: 'Missing Permissions', code: 50013 }, 'FORBIDDEN'],
    [404, { message: 'Unknown Channel', code: 10003 }, 'NOT_FOUND'],
    [400, { message: 'Invalid Form Body', code: 50035 }, 'BAD_REQUEST'],
    [500, { message: 'internal' }, 'SERVER_ERROR'],
  ]
  for (const [status, body, code] of cases) {
    const { api } = makeApi(() => jsonResponse(body, { status }))
    await assert.rejects(
      api.createMessage({ channelId: CHANNEL, content: 'x' }),
      (error) => {
        assert.equal(error.code, code)
        assert.equal(error.status, status)
        if (body.code !== undefined) assert.equal(error.providerCode, body.code)
        assert.equal(error.message.includes(TOKEN), false)
        assert.equal(error.message.includes('Invalid Form Body'), false)
        return true
      },
    )
  }
})

test('api: network failures become NETWORK errors', async () => {
  const { api } = makeApi(() => { throw new Error('boom') })
  await assert.rejects(
    api.createMessage({ channelId: CHANNEL, content: 'x' }),
    (error) => {
      assert.equal(error.code, 'NETWORK')
      assert.equal(error.message.includes(TOKEN), false)
      return true
    },
  )
})

test('api: timeout is injectable and deterministic', async () => {
  const scheduler = createFakeScheduler()
  const fetchImpl = async (_url, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }, { once: true })
  })
  const api = createDiscordApi({
    token: TOKEN,
    baseUrl: BASE,
    fetchImpl,
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
  })
  const pending = api.createMessage({ channelId: CHANNEL, content: 'x', timeoutMs: 5 })
  scheduler.runNext()
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'TIMEOUT')
    return true
  })
})

test('api: callers can abort a pending request', async () => {
  const controller = new AbortController()
  const fetchImpl = async (_url, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }, { once: true })
  })
  const api = createDiscordApi({ token: TOKEN, baseUrl: BASE, fetchImpl })
  const pending = api.createMessage({
    channelId: CHANNEL,
    content: 'x',
    signal: controller.signal,
  })
  controller.abort()
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'ABORTED')
    return true
  })
})

test('api: invalid JSON on a successful response is INVALID_RESPONSE', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => { throw new Error('bad json') },
  })
  const api = createDiscordApi({ token: TOKEN, baseUrl: BASE, fetchImpl })
  await assert.rejects(
    api.createMessage({ channelId: CHANNEL, content: 'x' }),
    /invalid JSON/,
  )
})

test('api: token and API base URL validation do not echo secrets', () => {
  assert.throws(() => createDiscordApi({ token: '' }), /token must be a non-empty string/)
  assert.throws(
    () => createDiscordApi({ token: `bad token ${TOKEN}` }),
    (error) => {
      assert.match(error.message, /invalid characters/)
      assert.equal(error.message.includes(TOKEN), false)
      return true
    },
  )
  assert.throws(() => normalizeApiBaseUrl('http://discord.com/api/v10/'), /HTTPS/)
  assert.throws(() => normalizeApiBaseUrl('https://user:pass@discord.com/'), /credentials/)
})
