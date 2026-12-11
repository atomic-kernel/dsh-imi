import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_API_BASE_URL,
  SlackApiError,
  createSlackApi,
  normalizeApiBaseUrl,
} from '../src/api.mjs'

const BOT = 'xoxb-1234567890abcdef'
const APP = 'xapp-1234567890abcdef'
const BASE = 'https://slack.com/api/'

function response({
  status = 200,
  ok,
  body = {},
  headers = {},
  jsonThrows = false,
  jsonCalled = () => {},
} = {}) {
  const normalized = {}
  for (const [key, value] of Object.entries(headers)) normalized[key.toLowerCase()] = value
  return {
    status,
    ok: ok ?? (status >= 200 && status < 300),
    headers: { get: (name) => normalized[String(name).toLowerCase()] ?? null },
    async json() {
      jsonCalled()
      if (jsonThrows) throw new Error('not json')
      return body
    },
  }
}

function apiWith(fetchImpl, options = {}) {
  return createSlackApi({
    botToken: BOT,
    appToken: APP,
    apiBaseUrl: BASE,
    fetchImpl,
    ...options,
  })
}

test('api: authTest posts bot token and returns oauth scopes metadata', async () => {
  let seen
  const api = apiWith(async (url, options) => {
    seen = { url: String(url), options }
    return response({
      body: { ok: true, team_id: 'T1', user_id: 'U1', bot_id: 'B1' },
      headers: { 'x-oauth-scopes': 'app_mentions:read, chat:write,im:history' },
    })
  })

  const identity = await api.authTest({ timeoutMs: 1000 })
  assert.equal(seen.url, `${BASE}auth.test`)
  assert.equal(seen.options.method, 'POST')
  assert.equal(seen.options.headers.authorization, `Bearer ${BOT}`)
  assert.match(seen.options.headers['content-type'], /application\/json/)
  assert.deepEqual(JSON.parse(seen.options.body), {})
  assert.equal(identity.user_id, 'U1')
  assert.deepEqual(identity.oauthScopes, ['app_mentions:read', 'chat:write', 'im:history'])
})

test('api: openConnection uses the app token and returns a wss URL', async () => {
  let seen
  const api = apiWith(async (url, options) => {
    seen = { url: String(url), options }
    return response({ body: { ok: true, url: 'wss://example.invalid/link/?ticket=x' } })
  })

  const url = await api.openConnection({ timeoutMs: 1000 })
  assert.equal(seen.url, `${BASE}apps.connections.open`)
  assert.equal(seen.options.headers.authorization, `Bearer ${APP}`)
  assert.match(seen.options.headers['content-type'], /x-www-form-urlencoded/)
  assert.equal(seen.options.body, undefined)
  assert.equal(url, 'wss://example.invalid/link/?ticket=x')
})

test('api: postMessage sends plain text fields and optional thread_ts', async () => {
  let seen
  const api = apiWith(async (url, options) => {
    seen = { url: String(url), options }
    return response({ body: { ok: true, ts: '100.002' } })
  })

  await api.postMessage({
    channelId: 'C123',
    text: 'hello',
    threadTs: '100.001',
    timeoutMs: 1000,
  })
  assert.equal(seen.url, `${BASE}chat.postMessage`)
  assert.equal(seen.options.headers.authorization, `Bearer ${BOT}`)
  assert.deepEqual(JSON.parse(seen.options.body), {
    channel: 'C123',
    text: 'hello',
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
    link_names: false,
    thread_ts: '100.001',
  })
})

test('api: postMessage omits thread_ts for DM roots', async () => {
  let body
  const api = apiWith(async (url, options) => {
    body = JSON.parse(options.body)
    return response({ body: { ok: true } })
  })
  await api.postMessage({ channelId: 'D123', text: 'hi', threadTs: null })
  assert.equal(Object.hasOwn(body, 'thread_ts'), false)
})

test('api: ok:false becomes API_ERROR with provider code', async () => {
  const api = apiWith(async () => response({
    body: { ok: false, error: 'not_in_channel' },
  }))
  await assert.rejects(
    api.postMessage({ channelId: 'C1', text: 'hi' }),
    (error) => {
      assert.ok(error instanceof SlackApiError)
      assert.equal(error.code, 'API_ERROR')
      assert.equal(error.providerCode, 'not_in_channel')
      return true
    },
  )
})

test('api: HTTP 429 without JSON still becomes RATE_LIMITED', async () => {
  let jsonCalled = false
  const api = apiWith(async () => response({
    status: 429,
    ok: false,
    jsonThrows: true,
    headers: { 'retry-after': '2.5' },
    jsonCalled: () => { jsonCalled = true },
  }))
  await assert.rejects(
    api.postMessage({ channelId: 'C1', text: 'hi' }),
    (error) => {
      assert.equal(error.code, 'RATE_LIMITED')
      assert.equal(error.retryAfter, 2.5)
      return true
    },
  )
  assert.equal(jsonCalled, false)
})

test('api: HTTP 200 error=ratelimited becomes RATE_LIMITED', async () => {
  const api = apiWith(async () => response({
    body: { ok: false, error: 'ratelimited' },
    headers: { 'retry-after': '1' },
  }))
  await assert.rejects(
    api.postMessage({ channelId: 'C1', text: 'hi' }),
    (error) => {
      assert.equal(error.code, 'RATE_LIMITED')
      assert.equal(error.retryAfter, 1)
      return true
    },
  )
})

test('api: non-wss open response is a permanent INVALID_SOCKET_URL', async () => {
  const api = apiWith(async () => response({
    body: { ok: true, url: 'https://example.invalid/link' },
  }))
  await assert.rejects(
    api.openConnection(),
    (error) => {
      assert.equal(error.code, 'INVALID_SOCKET_URL')
      return true
    },
  )
})

test('api: malformed non-429 JSON becomes INVALID_RESPONSE', async () => {
  const api = apiWith(async () => response({ jsonThrows: true }))
  await assert.rejects(api.authTest(), (error) => {
    assert.equal(error.code, 'INVALID_RESPONSE')
    return true
  })
})

test('api: network failures and pre-aborted calls get stable codes', async () => {
  const network = apiWith(async () => {
    throw new Error('boom')
  })
  await assert.rejects(network.authTest(), (error) => {
    assert.equal(error.code, 'NETWORK_ERROR')
    return true
  })

  const controller = new AbortController()
  controller.abort()
  const aborted = apiWith(async () => response({ body: { ok: true } }))
  await assert.rejects(aborted.authTest({ signal: controller.signal }), (error) => {
    assert.equal(error.code, 'ABORTED')
    return true
  })
})

test('api: request timeout is reported as TIMEOUT', async () => {
  const api = apiWith(async (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }, { once: true })
  }))
  await assert.rejects(
    api.authTest({ timeoutMs: 20 }),
    (error) => {
      assert.equal(error.code, 'TIMEOUT')
      return true
    },
  )
})

test('api: error messages do not expose the token or request body', async () => {
  const api = apiWith(async () => response({
    status: 500,
    ok: false,
    body: { ok: false, error: 'server_error' },
  }))
  await assert.rejects(api.postMessage({ channelId: 'C1', text: 'SECRET_BODY' }), (error) => {
    assert.doesNotMatch(error.message, /xoxb-|SECRET_BODY/)
    return true
  })
})

test('api: normalizeApiBaseUrl requires HTTPS and a trailing slash', () => {
  assert.equal(normalizeApiBaseUrl('https://slack.com/api'), 'https://slack.com/api/')
  assert.equal(DEFAULT_API_BASE_URL, 'https://slack.com/api/')
  assert.throws(() => normalizeApiBaseUrl('http://slack.com/api/'), /HTTPS/)
  assert.throws(() => normalizeApiBaseUrl('https://u:p@slack.com/api/'), /credentials/)
})

test('api: open response without a URL is a permanent INVALID_SOCKET_URL', async () => {
  const api = apiWith(async () => response({ body: { ok: true } }))
  await assert.rejects(
    api.openConnection(),
    (error) => {
      assert.equal(error.code, 'INVALID_SOCKET_URL')
      return true
    },
  )
})

test('api: HTTP 200 error=rate_limited is treated as RATE_LIMITED (C6)', async () => {
  const api = apiWith(async () => response({
    body: { ok: false, error: 'rate_limited' },
    headers: { 'retry-after': '2' },
  }))
  await assert.rejects(
    api.postMessage({ channelId: 'C1', text: 'hi' }),
    (error) => {
      assert.equal(error.code, 'RATE_LIMITED')
      assert.equal(error.retryAfter, 2)
      return true
    },
  )
})

test('api: blank Retry-After falls back to one second (C7)', async () => {
  const api = apiWith(async () => response({
    status: 429,
    ok: false,
    jsonThrows: true,
    headers: { 'retry-after': '   ' },
  }))
  await assert.rejects(
    api.postMessage({ channelId: 'C1', text: 'hi' }),
    (error) => {
      assert.equal(error.code, 'RATE_LIMITED')
      assert.equal(error.retryAfter, 1)
      return true
    },
  )
})

test('api: non-JSON 401/403 keeps status for runtime auth classification', async () => {
  for (const status of [401, 403]) {
    const api = apiWith(async () => response({
      status,
      ok: false,
      jsonThrows: true,
    }))
    await assert.rejects(api.authTest(), (error) => {
      assert.equal(error.code, 'INVALID_RESPONSE')
      assert.equal(error.status, status)
      return true
    })
  }
})
