import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_API_BASE_URL,
  DingtalkApiError,
  createDingtalkApi,
  normalizeApiBaseUrl,
  normalizeSessionWebhook,
  safeProviderCode,
} from '../src/api.mjs'
import {
  SESSION_WEBHOOK,
  createClock,
  createFetchRouter,
  emptyResponse,
  jsonResponse,
  textResponse,
} from './helpers.mjs'

const CREDS = { clientId: 'client-id-1', clientSecret: 'client-secret-1' }

function tokenCalls(calls) {
  return calls.filter((call) => call.url.pathname.endsWith('/oauth2/accessToken'))
}

function webhookCalls(calls) {
  return calls.filter((call) => !call.url.pathname.endsWith('/oauth2/accessToken'))
}

test('api: token request then sessionWebhook text reply', async () => {
  const router = createFetchRouter()
  const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl })
  const result = await api.sendText({
    sessionWebhook: SESSION_WEBHOOK,
    text: 'hello',
    timeoutMs: 1000,
  })
  assert.equal(result, true)
  assert.equal(router.calls.length, 2)

  const token = tokenCalls(router.calls)[0]
  assert.equal(token.url.href, `${DEFAULT_API_BASE_URL}/v1.0/oauth2/accessToken`)
  assert.deepEqual(token.body, { appKey: CREDS.clientId, appSecret: CREDS.clientSecret })
  assert.equal(token.options.method, 'POST')
  assert.equal(token.options.redirect, 'error')

  const webhook = webhookCalls(router.calls)[0]
  assert.equal(webhook.href, SESSION_WEBHOOK)
  assert.equal(webhook.options.headers['x-acs-dingtalk-access-token'], 'token-1')
  assert.deepEqual(webhook.body, { msgtype: 'text', text: { content: 'hello' } })
  assert.equal(webhook.options.redirect, 'error')
})

test('api: access token is cached across sends', async () => {
  const router = createFetchRouter()
  const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl })
  await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'one', timeoutMs: 1000 })
  await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'two', timeoutMs: 1000 })
  assert.equal(tokenCalls(router.calls).length, 1)
  assert.equal(webhookCalls(router.calls).length, 2)
})

test('api: token refreshes after expireIn minus 60s', async () => {
  const clock = createClock()
  const router = createFetchRouter({ tokenBody: { accessToken: 'token-1', expireIn: 30 } })
  const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl, now: clock.now })
  await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'one', timeoutMs: 1000 })
  assert.equal(tokenCalls(router.calls).length, 1)
  clock.advance(1001)
  await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'two', timeoutMs: 1000 })
  assert.equal(tokenCalls(router.calls).length, 2)
})

test('api: expiresIn is accepted as a fallback and invalid values default to 7200s', async () => {
  const clock = createClock()
  const router = createFetchRouter({ tokenBody: { accessToken: 'token-1', expiresIn: 30 } })
  const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl, now: clock.now })
  await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'one', timeoutMs: 1000 })
  clock.advance(1001)
  await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'two', timeoutMs: 1000 })
  assert.equal(tokenCalls(router.calls).length, 2)

  const defaultRouter = createFetchRouter({ tokenBody: { accessToken: 'token-2' } })
  const defaultApi = createDingtalkApi({
    ...CREDS,
    fetchImpl: defaultRouter.fetchImpl,
    now: clock.now,
  })
  await defaultApi.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'three', timeoutMs: 1000 })
  clock.advance(60 * 60 * 1000)
  await defaultApi.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'four', timeoutMs: 1000 })
  assert.equal(tokenCalls(defaultRouter.calls).length, 1)
})

test('api: token response without accessToken is an error', async () => {
  const router = createFetchRouter({ tokenBody: { expireIn: 7200 } })
  const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl })
  await assert.rejects(
    api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'hello', timeoutMs: 1000 }),
    (error) => error.code === 'INVALID_RESPONSE',
  )
})

test('api: 2xx empty/non-JSON bodies count as success', async () => {
  for (const response of [emptyResponse(), textResponse('ok')]) {
    const router = createFetchRouter({ webhookImpl: async () => response })
    const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl })
    assert.equal(
      await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'hello', timeoutMs: 1000 }),
      true,
    )
  }
})

test('api: business errcode/code rejections are failures', async () => {
  for (const body of [{ errcode: 400 }, { code: 400 }]) {
    const router = createFetchRouter({ webhookBody: body })
    const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl })
    await assert.rejects(
      api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'hello', timeoutMs: 1000 }),
      (error) => error.code === 'SEND_REJECTED',
    )
  }
})

test('api: HTTP failure carries status and only a safe providerCode', async () => {
  const safe = createFetchRouter({
    webhookImpl: async () => jsonResponse({ code: 'Forbidden.AccessDenied' }, 403),
  })
  const api = createDingtalkApi({ ...CREDS, fetchImpl: safe.fetchImpl })
  await assert.rejects(
    api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'hello', timeoutMs: 1000 }),
    (error) => error.code === 'HTTP_ERROR'
      && error.status === 403
      && error.providerCode === 'Forbidden.AccessDenied',
  )

  const unsafe = createFetchRouter({
    webhookImpl: async () => jsonResponse({ code: 'bad code!! secret-1' }, 500),
  })
  const api2 = createDingtalkApi({ ...CREDS, fetchImpl: unsafe.fetchImpl })
  await assert.rejects(
    api2.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'hello', timeoutMs: 1000 }),
    (error) => error.status === 500 && error.providerCode === undefined,
  )
  assert.equal(safeProviderCode('bad code!! secret-1'), undefined)
  assert.equal(safeProviderCode(42), '42')
})

test('api: network failure and timeout are typed and finite', async () => {
  const network = createFetchRouter({
    tokenImpl: async () => { throw new TypeError('fetch failed') },
  })
  const api = createDingtalkApi({ ...CREDS, fetchImpl: network.fetchImpl })
  await assert.rejects(
    api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'hello', timeoutMs: 500 }),
    (error) => error.code === 'NETWORK_ERROR',
  )

  const timeout = createFetchRouter({
    webhookImpl: (call) => new Promise((resolve, reject) => {
      call.options.signal.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'))
      })
    }),
  })
  const api2 = createDingtalkApi({ ...CREDS, fetchImpl: timeout.fetchImpl })
  const started = Date.now()
  await assert.rejects(
    api2.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'hello', timeoutMs: 20 }),
    (error) => error.code === 'TIMEOUT',
  )
  assert.ok(Date.now() - started < 1000)
})

test('api: 401 clears the cached token for the next send', async () => {
  let webhookCount = 0
  const router = createFetchRouter({
    webhookImpl: async () => {
      webhookCount += 1
      return webhookCount === 1 ? jsonResponse({ code: 'Unauthorized' }, 401) : jsonResponse({ errcode: 0 })
    },
  })
  const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl })
  await assert.rejects(
    api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'one', timeoutMs: 1000 }),
    (error) => error.status === 401,
  )
  await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'two', timeoutMs: 1000 })
  assert.equal(tokenCalls(router.calls).length, 2)
})

test('api: errors never contain the secret, token or webhook query', async () => {
  const router = createFetchRouter({
    webhookImpl: async () => jsonResponse({ errcode: 500 }, 500),
  })
  const api = createDingtalkApi({ ...CREDS, fetchImpl: router.fetchImpl })
  let error
  try {
    await api.sendText({ sessionWebhook: SESSION_WEBHOOK, text: 'hello', timeoutMs: 1000 })
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof DingtalkApiError)
  const serialized = `${String(error)} ${JSON.stringify(error)}`
  assert.ok(!serialized.includes(CREDS.clientSecret))
  assert.ok(!serialized.includes('token-1'))
  assert.ok(!serialized.includes('ticket-1'))
})

test('api: webhook URL validation', () => {
  assert.equal(normalizeSessionWebhook(`${SESSION_WEBHOOK}#x`), SESSION_WEBHOOK)
  for (const value of [
    'http://oapi.dingtalk.com/robot/send?x=1',
    'https://dingtalk.com.evil.example/robot/send',
    'https://user:pass@oapi.dingtalk.com/robot/send',
    'https://oapi.dingtalk.com:80/robot/send',
    '',
    null,
  ]) {
    assert.throws(() => normalizeSessionWebhook(value), /session webhook/)
  }
})

test('api: apiBaseUrl validation only accepts trusted DingTalk HTTPS hosts', () => {
  assert.equal(normalizeApiBaseUrl(DEFAULT_API_BASE_URL), `${DEFAULT_API_BASE_URL}/`)
  assert.equal(normalizeApiBaseUrl('https://open.dingtalk.com'), 'https://open.dingtalk.com/')
  for (const value of [
    'http://api.dingtalk.com',
    'https://evil.example.com',
    'https://api.dingtalk.com/?a=1',
    'https://api.dingtalk.com/#x',
    'https://user:pass@api.dingtalk.com',
    'https://api.dingtalk.com:8443',
  ]) {
    assert.throws(() => normalizeApiBaseUrl(value), /trusted HTTPS/)
  }
  assert.throws(
    () => createDingtalkApi({ ...CREDS, apiBaseUrl: 'https://evil.example.com' }),
    /trusted HTTPS/,
  )
})
