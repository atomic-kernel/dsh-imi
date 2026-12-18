import assert from 'node:assert/strict'
import test from 'node:test'

import { createSlackApi, SlackApiError } from '../src/api.js'
import { APP_TOKEN, BOT_TOKEN } from './helpers.js'

interface Call {
  url: string
  init: RequestInit
}

type Script = (call: Call, index: number) => Promise<Response>

function createApi(script: Script, defaultTimeoutMs = 1_000): { api: ReturnType<typeof createSlackApi>; calls: Call[] } {
  const calls: Call[] = []
  const api = createSlackApi({
    botToken: BOT_TOKEN,
    appToken: APP_TOKEN,
    defaultTimeoutMs,
    fetchImpl: async (input, init) => {
      const call = { url: String(input), init: init ?? {} }
      calls.push(call)
      return script(call, calls.length - 1)
    },
  })
  return { api, calls }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

const ok = (body: unknown, headers: Record<string, string> = {}): Script => () => Promise.resolve(json(200, body, headers))

test('api: requests go to https://slack.com/api/<method> as JSON POSTs with the token in the header', async () => {
  const { api, calls } = createApi((call) => Promise.resolve(json(200, call.url.endsWith('/apps.connections.open')
    ? { ok: true, url: 'wss://wss.slack.com/link/?ticket=t' }
    : { ok: true, user_id: 'U1', team_id: 'T1' })))
  await api.authTest()
  await api.openConnection()
  await api.postMessage({ channel: 'C1', text: 'hi', mrkdwn: false })
  assert.deepEqual(calls.map((call) => call.url), [
    'https://slack.com/api/auth.test',
    'https://slack.com/api/apps.connections.open',
    'https://slack.com/api/chat.postMessage',
  ])
  for (const call of calls) {
    assert.equal(call.init.method, 'POST')
    assert.equal(call.init.redirect, 'error')
    assert.equal((call.init.headers as Record<string, string>)['Content-Type'], 'application/json; charset=utf-8')
  }
  // The bot token authenticates auth.test and chat.postMessage; the app-level token authenticates apps.connections.open.
  assert.deepEqual(calls.map((call) => (call.init.headers as Record<string, string>).Authorization), [
    `Bearer ${BOT_TOKEN}`,
    `Bearer ${APP_TOKEN}`,
    `Bearer ${BOT_TOKEN}`,
  ])
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {})
})

test('api: authTest returns the identity and the scopes header', async () => {
  const { api } = createApi(ok({ ok: true, user_id: 'U1', team_id: 'T1', bot_id: 'B1' }, { 'x-oauth-scopes': 'chat:write, app_mentions:read ,,im:history' }))
  assert.deepEqual(await api.authTest(), { userId: 'U1', teamId: 'T1', scopes: ['chat:write', 'app_mentions:read', 'im:history'] })
  const bare = createApi(ok({ ok: true, team_id: 'T1' }))
  assert.deepEqual(await bare.api.authTest(), { userId: '', teamId: 'T1', scopes: [] })
})

test('api: openConnection returns the wss url and rejects anything else', async () => {
  assert.equal(await createApi(ok({ ok: true, url: 'wss://wss.slack.com/link/?ticket=t' })).api.openConnection(), 'wss://wss.slack.com/link/?ticket=t')
  for (const body of [{ ok: true, url: 'https://slack.com/link' }, { ok: true }, { ok: true, url: 42 }]) {
    await assert.rejects(
      createApi(ok(body)).api.openConnection(),
      (error: unknown) => error instanceof SlackApiError && error.code === 'invalid_socket_url',
    )
  }
})

test('api: postMessage sends the fixed request body', async () => {
  const { api, calls } = createApi(ok({ ok: true, ts: '1' }))
  await api.postMessage({ channel: 'D1', text: 'hi', mrkdwn: false })
  await api.postMessage({ channel: 'C1', text: 'code', mrkdwn: true, threadTs: '1000.000001' })
  await api.postMessage({ channel: 'C1', text: 'x', mrkdwn: false, threadTs: null })
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    channel: 'D1',
    text: 'hi',
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
  })
  assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), {
    channel: 'C1',
    text: 'code',
    mrkdwn: true,
    unfurl_links: false,
    unfurl_media: false,
    thread_ts: '1000.000001',
  })
  assert.equal('thread_ts' in (JSON.parse(String(calls[2]?.init.body)) as object), false)
})

test('api: HTTP 429 is a rate limit with Retry-After, even without a JSON body', async () => {
  const limited = createApi(() => Promise.resolve(new Response('slow down', { status: 429, headers: { 'retry-after': '7' } })))
  await assert.rejects(limited.api.postMessage({ channel: 'C1', text: 'x', mrkdwn: false }), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.code, 'ratelimited')
    assert.equal(error.status, 429)
    assert.equal(error.retryAfterMs, 7_000)
    return true
  })
  const noHeader = createApi(() => Promise.resolve(new Response('', { status: 429 })))
  await assert.rejects(noHeader.api.postMessage({ channel: 'C1', text: 'x', mrkdwn: false }), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.retryAfterMs, 1_000, 'a missing Retry-After defaults to one second')
    return true
  })
  const badHeader = createApi(() => Promise.resolve(new Response('', { status: 429, headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' } })))
  await assert.rejects(badHeader.api.postMessage({ channel: 'C1', text: 'x', mrkdwn: false }), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.retryAfterMs, 1_000, 'a non-numeric Retry-After defaults to one second')
    return true
  })
})

test('api: HTTP 200 with ratelimited is also a rate limit', async () => {
  for (const code of ['ratelimited', 'rate_limited']) {
    const { api } = createApi(ok({ ok: false, error: code }, { 'retry-after': ' 2 ' }))
    await assert.rejects(api.postMessage({ channel: 'C1', text: 'x', mrkdwn: false }), (error: unknown) => {
      assert.ok(error instanceof SlackApiError)
      assert.equal(error.code, 'ratelimited')
      assert.equal(error.status, 200)
      assert.equal(error.retryAfterMs, 2_000)
      return true
    })
  }
})

test('api: provider errors keep the code and status', async () => {
  const { api } = createApi(ok({ ok: false, error: 'invalid_auth' }))
  await assert.rejects(api.authTest(), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.code, 'invalid_auth')
    assert.equal(error.status, 200)
    assert.equal(error.retryAfterMs, undefined)
    assert.equal(error.message, 'slack auth.test failed (HTTP 200): invalid_auth')
    return true
  })
  const server = createApi(() => Promise.resolve(json(503, { ok: false, error: 'service_unavailable' })))
  await assert.rejects(server.api.authTest(), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.code, 'service_unavailable')
    assert.equal(error.status, 503)
    return true
  })
  const noCode = createApi(ok({ ok: false }))
  await assert.rejects(noCode.api.authTest(), /unknown_error/)
})

test('api: transport failures are told apart', async () => {
  const network = createApi(() => Promise.reject(new TypeError('fetch failed')))
  await assert.rejects(network.api.authTest(), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.code, 'network')
    assert.equal(error.status, undefined)
    return true
  })

  // A fetch that honors the abort signal: the local timeout fires first.
  const hanging: Script = (call) => new Promise<Response>((_resolve, reject) => {
    call.init.signal?.addEventListener('abort', () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    }, { once: true })
  })
  const slow = createApi(hanging, 20)
  await assert.rejects(slow.api.authTest(), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.code, 'timeout')
    return true
  })

  // The caller's signal aborts first.
  const caller = createApi(hanging)
  const controller = new AbortController()
  const pending = caller.api.authTest({ signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.code, 'aborted')
    return true
  })
  // Already aborted before the call: no request is made.
  const callsBefore = caller.calls.length
  await assert.rejects(caller.api.authTest({ signal: controller.signal }), /aborted/)
  assert.equal(caller.calls.length, callsBefore)
})

test('api: responses that are not a JSON object are invalid_response', async () => {
  for (const body of ['<html>gateway</html>', 'null', '[1,2]', '"ok"']) {
    const { api } = createApi(() => Promise.resolve(new Response(body, { status: 200 })))
    await assert.rejects(api.authTest(), (error: unknown) => {
      assert.ok(error instanceof SlackApiError)
      assert.equal(error.code, 'invalid_response')
      assert.equal(error.status, 200)
      return true
    })
  }
})

test('api: error messages never contain the token or the request body', async () => {
  const secrets = [BOT_TOKEN, APP_TOKEN, 'top secret message']
  const scripts: Script[] = [
    () => Promise.reject(new TypeError(`fetch failed for ${BOT_TOKEN}`)),
    () => Promise.resolve(json(200, { ok: false, error: 'invalid_auth' })),
    () => Promise.resolve(new Response(`${APP_TOKEN} not json`, { status: 502 })),
    () => Promise.resolve(new Response('', { status: 429 })),
  ]
  for (const script of scripts) {
    const { api } = createApi(script)
    const failure = await api.postMessage({ channel: 'C1', text: 'top secret message', mrkdwn: false }).then(
      () => null,
      (error: unknown) => error as Error,
    )
    assert.ok(failure instanceof SlackApiError)
    for (const secret of secrets) {
      assert.ok(!failure.message.includes(secret), failure.message)
    }
  }
})
