import test from 'node:test'
import assert from 'node:assert/strict'

import {
  TelegramApiError,
  createTelegramApi,
  isTelegramAbort,
  isTelegramRateLimited,
  normalizeBaseUrl,
} from '../src/api.mjs'

const TOKEN = '123456:TESTTOKEN_abcdefghijklmnopqrstuvwxyz'

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
  }
}

function fakeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options })
    return handler(String(url), options)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function api(fetchImpl, options = {}) {
  return createTelegramApi({ token: TOKEN, fetchImpl, ...options })
}

test('api: getMe uses the bot URL and returns result', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    ok: true,
    result: { id: 777000, is_bot: true, username: 'test_bot' },
  }))
  const result = await api(fetchImpl).getMe()
  assert.equal(result.username, 'test_bot')
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(
    fetchImpl.calls[0].url,
    `https://api.telegram.org/bot${TOKEN}/getMe`,
  )
  assert.equal(fetchImpl.calls[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].options.body), {})
})

test('api: getUpdates sends offset/timeout/limit/allowed_updates', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ ok: true, result: [] }))
  const result = await api(fetchImpl).getUpdates({ offset: -1, timeout: 0 })
  assert.deepEqual(result, [])
  const body = JSON.parse(fetchImpl.calls[0].options.body)
  assert.deepEqual(body, {
    timeout: 0,
    limit: 100,
    allowed_updates: ['message'],
    offset: -1,
  })
})

test('api: sendMessage is plain text with disabled preview, thread and reply', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    ok: true,
    result: { message_id: 9 },
  }))
  const result = await api(fetchImpl).sendMessage({
    chatId: -100500,
    text: 'hello',
    messageThreadId: 42,
    replyToMessageId: 7,
  })
  assert.equal(result.message_id, 9)
  const body = JSON.parse(fetchImpl.calls[0].options.body)
  assert.deepEqual(body, {
    chat_id: -100500,
    text: 'hello',
    link_preview_options: { is_disabled: true },
    message_thread_id: 42,
    reply_parameters: { message_id: 7, allow_sending_without_reply: true },
  })
  assert.equal(Object.hasOwn(body, 'parse_mode'), false)
})

test('api: sendMessage omits thread/reply when absent', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({ ok: true, result: { message_id: 1 } }))
  await api(fetchImpl).sendMessage({ chatId: 500, text: 'plain' })
  const body = JSON.parse(fetchImpl.calls[0].options.body)
  assert.deepEqual(Object.keys(body).sort(), ['chat_id', 'link_preview_options', 'text'])
  assert.equal(Object.hasOwn(body, 'parse_mode'), false)
})

test('api: 429 maps retry_after and is rate-limited', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    ok: false,
    error_code: 429,
    description: 'Too Many Requests: retry after 3',
    parameters: { retry_after: 3 },
  }, { ok: false, status: 429 }))
  await assert.rejects(
    api(fetchImpl).sendMessage({ chatId: 500, text: 'hi' }),
    (error) => {
      assert.ok(error instanceof TelegramApiError)
      assert.equal(error.code, 'RATE_LIMITED')
      assert.equal(error.status, 429)
      assert.equal(error.providerCode, 429)
      assert.equal(error.retryAfter, 3)
      assert.ok(isTelegramRateLimited(error))
      assert.equal(error.message.includes(TOKEN), false)
      return true
    },
  )
})

test('api: 401 maps unauthorized and never echoes the token', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse({
    ok: false,
    error_code: 401,
    description: 'Unauthorized',
  }, { ok: false, status: 401 }))
  await assert.rejects(api(fetchImpl).getMe(), (error) => {
    assert.equal(error.code, 'UNAUTHORIZED')
    assert.match(error.message, /getMe/)
    assert.equal(error.message.includes(TOKEN), false)
    return true
  })
})

test('api: network failures do not expose the request URL or token', async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error(`connect failed https://api.telegram.org/bot${TOKEN}/getMe`)
  })
  await assert.rejects(api(fetchImpl).getMe(), (error) => {
    assert.equal(error.code, 'NETWORK_ERROR')
    assert.equal(error.message.includes(TOKEN), false)
    assert.equal(error.message.includes('connect failed'), false)
    return true
  })
})

test('api: invalid JSON and invalid payloads are coded errors', async () => {
  const invalidJson = fakeFetch(() => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('bad json')
    },
  }))
  await assert.rejects(api(invalidJson).getMe(), (error) => {
    assert.equal(error.code, 'INVALID_RESPONSE')
    return true
  })

  const invalidBody = fakeFetch(() => jsonResponse(null))
  await assert.rejects(api(invalidBody).getMe(), /invalid payload/)

  const invalidList = fakeFetch(() => jsonResponse({ ok: true, result: {} }))
  await assert.rejects(api(invalidList).getUpdates({ offset: 0 }), /invalid list/)
})

test('api: pre-aborted signal and request timeout are aborted/timeout errors', async () => {
  const unused = fakeFetch(() => jsonResponse({ ok: true, result: {} }))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(api(unused).getMe({ signal: controller.signal }), (error) => {
    assert.equal(error.code, 'ABORTED')
    return true
  })
  assert.equal(unused.calls.length, 0)

  const hanging = fakeFetch((_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }, { once: true })
  }))
  await assert.rejects(
    createTelegramApi({ token: TOKEN, fetchImpl: hanging, defaultTimeoutMs: 10 }).getMe(),
    (error) => {
      assert.equal(error.code, 'TIMEOUT')
      assert.equal(isTelegramAbort(error), false)
      return true
    },
  )
})

test('api: normalizeBaseUrl accepts HTTPS and loopback HTTP', () => {
  assert.equal(normalizeBaseUrl('https://api.telegram.org'), 'https://api.telegram.org/')
  assert.equal(normalizeBaseUrl('https://gateway.example/bot-api'),
    'https://gateway.example/bot-api/')
  assert.equal(normalizeBaseUrl('http://localhost:8081'), 'http://localhost:8081/')
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8081'), 'http://127.0.0.1:8081/')
  assert.equal(normalizeBaseUrl('http://[::1]:8081'), 'http://[::1]:8081/')
  assert.throws(() => normalizeBaseUrl('http://api.telegram.org/'), /HTTPS/)
  assert.throws(() => normalizeBaseUrl('ftp://localhost/'), /HTTPS/)
  assert.throws(() => normalizeBaseUrl('https://user:pass@api.telegram.org/'), /credentials/)
  assert.throws(() => normalizeBaseUrl('not a url'), /invalid/)
})

test('api: construction validates token and fetch', () => {
  assert.throws(() => createTelegramApi({ token: '', fetchImpl: fetch }), /token/)
  assert.throws(() => createTelegramApi({ token: 'a b', fetchImpl: fetch }), /invalid characters/)
  assert.throws(() => createTelegramApi({ token: TOKEN, fetchImpl: null }), /fetchImpl/)
})
