import assert from 'node:assert/strict'
import test from 'node:test'

import { createSlackApi, REQUIRED_BOT_SCOPES, SlackApiError } from '../src/api.js'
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
const invalidResponse = (error: unknown): boolean => error instanceof SlackApiError && error.code === 'invalid_response'
const unsafe = (code: 'unsafe_file_url' | 'unsafe_upload_url') => (error: unknown): boolean => error instanceof SlackApiError && error.code === code
const UPLOAD_URL = 'https://files.slack.com/upload/v1/F1/ticket-secret'
const DOWNLOAD_URL = 'https://files.slack.com/files-pri/T1-F1/secret/a.png'
const bytes = (): ReadableStream<Uint8Array> => new ReadableStream({
  start(controller) {
    controller.enqueue(new Uint8Array([1, 2, 3]))
    controller.close()
  },
})
/** A fetch that honors the abort signal and never answers on its own. */
const hanging: Script = (call) => new Promise<Response>((_resolve, reject) => {
  call.init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
})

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
  const secrets = [BOT_TOKEN, APP_TOKEN, 'top secret message', UPLOAD_URL, DOWNLOAD_URL]
  const scripts: Script[] = [
    () => Promise.reject(new TypeError(`fetch failed for ${BOT_TOKEN}`)),
    () => Promise.resolve(json(200, { ok: false, error: 'invalid_auth' })),
    () => Promise.resolve(new Response(`${APP_TOKEN} not json`, { status: 502 })),
    () => Promise.resolve(new Response('', { status: 429 })),
    () => Promise.resolve(new Response(`${DOWNLOAD_URL} refused`, { status: 413 })),
    () => Promise.reject(new TypeError(`fetch failed for ${DOWNLOAD_URL}`)),
  ]
  for (const script of scripts) {
    const { api } = createApi(script)
    const failures = (await Promise.all([
      api.postMessage({ channel: 'C1', text: 'top secret message', mrkdwn: false }),
      api.uploadBytes({ uploadUrl: UPLOAD_URL, body: bytes(), length: 3 }),
      api.openDownload(DOWNLOAD_URL, new AbortController().signal),
    ].map((promise) => promise.then(
      () => null,
      (error: unknown) => error as Error,
    )))).filter((failure): failure is Error => failure !== null)
    assert.ok(failures.length >= 1, 'every script fails at least one call')
    for (const failure of failures) {
      assert.ok(failure instanceof SlackApiError)
      for (const secret of secrets) {
        assert.ok(!failure.message.includes(secret), failure.message)
      }
    }
  }
  // The guard refuses ticketed URLs too, without echoing them.
  const guarded = (await Promise.all([
    createApi(ok({ ok: true })).api.uploadBytes({ uploadUrl: `https://files.slack.com@evil.com/upload/v1/F1/ticket-secret`, body: bytes(), length: 3 }),
    createApi(ok({ ok: true })).api.openDownload(`https://files.slack.com@evil.com/files-pri/T1-F1/secret/a.png`, new AbortController().signal),
  ].map((promise) => promise.then(
    () => null,
    (error: unknown) => error as Error,
  )))).filter((failure): failure is Error => failure !== null)
  assert.equal(guarded.length, 2)
  for (const failure of guarded) {
    assert.ok(failure instanceof SlackApiError)
    for (const secret of secrets) {
      assert.ok(!failure.message.includes(secret), failure.message)
    }
  }
})

test('api: the bot token needs files:read and files:write besides the messaging scopes', () => {
  assert.deepEqual(REQUIRED_BOT_SCOPES, ['app_mentions:read', 'chat:write', 'im:history', 'files:read', 'files:write'])
})

test('api: getUploadURLExternal is form-encoded and returns the upload url and file id', async () => {
  const { api, calls } = createApi(ok({ ok: true, upload_url: UPLOAD_URL, file_id: 'F1' }))
  assert.deepEqual(await api.getUploadUrl({ filename: 'a b.png', length: 123 }), { uploadUrl: UPLOAD_URL, fileId: 'F1' })
  assert.equal(calls[0]?.url, 'https://slack.com/api/files.getUploadURLExternal')
  assert.equal(calls[0]?.init.redirect, 'error')
  const headers = calls[0]?.init.headers as Record<string, string>
  assert.equal(headers.Authorization, `Bearer ${BOT_TOKEN}`)
  assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded')
  assert.equal(calls[0]?.init.body, 'filename=a+b.png&length=123')
  for (const body of [{ ok: true }, { ok: true, upload_url: UPLOAD_URL }, { ok: true, file_id: 'F1' }, { ok: true, upload_url: 42, file_id: 'F1' }]) {
    await assert.rejects(createApi(ok(body)).api.getUploadUrl({ filename: 'a', length: 1 }), invalidResponse, JSON.stringify(body))
  }
  const limited = createApi(() => Promise.resolve(new Response('', { status: 429, headers: { 'retry-after': '3' } })))
  await assert.rejects(limited.api.getUploadUrl({ filename: 'a', length: 1 }), (error: unknown) => error instanceof SlackApiError && error.retryAfterMs === 3_000)
})

test('api: uploadBytes posts the raw stream to files.slack.com with no token', async () => {
  const { api, calls } = createApi(() => Promise.resolve(new Response('OK - 3', { status: 200 })))
  const body = bytes()
  await api.uploadBytes({ uploadUrl: UPLOAD_URL, body, length: 3 })
  assert.equal(calls[0]?.url, UPLOAD_URL)
  assert.equal(calls[0]?.init.method, 'POST')
  assert.equal(calls[0]?.init.redirect, 'error')
  assert.equal(calls[0]?.init.duplex, 'half')
  assert.equal(calls[0]?.init.body, body, 'the stream is passed through, not read')
  const headers = calls[0]?.init.headers as Record<string, string>
  assert.equal(headers['content-type'], 'application/octet-stream')
  assert.equal(headers['content-length'], '3')
  assert.equal('Authorization' in headers, false, 'the upload url is the credential')

  // The guard refuses before any request: other schemes, hosts, paths, userinfo, ports.
  for (const uploadUrl of [
    'http://files.slack.com/upload/v1/F1',
    'https://files.slack.com/files-pri/T1-F1/a',
    'https://files.slack.com/upload/../files-pri/T1-F1/a',
    'https://files.slack.com.evil.com/upload/v1/F1',
    'https://evil.com/upload/v1/F1',
    'https://user:pw@files.slack.com/upload/v1/F1',
    'https://files.slack.com:8443/upload/v1/F1',
    'not a url',
  ]) {
    const guarded = createApi(() => Promise.resolve(new Response('', { status: 200 })))
    await assert.rejects(guarded.api.uploadBytes({ uploadUrl, body: bytes(), length: 3 }), unsafe('unsafe_upload_url'), uploadUrl)
    assert.equal(guarded.calls.length, 0, uploadUrl)
  }

  for (const status of [413, 500, 403]) {
    const { api: failing } = createApi(() => Promise.resolve(new Response('no', { status })))
    await assert.rejects(failing.uploadBytes({ uploadUrl: UPLOAD_URL, body: bytes(), length: 3 }), (error: unknown) => {
      assert.ok(error instanceof SlackApiError)
      assert.equal(error.code, 'upload_failed')
      assert.equal(error.status, status)
      assert.doesNotMatch(error.message, /no/)
      return true
    })
  }
  const tooLarge = createApi(() => Promise.resolve(new Response('', { status: 413 })))
  await assert.rejects(tooLarge.api.uploadBytes({ uploadUrl: UPLOAD_URL, body: bytes(), length: 3 }), /HTTP 413: too large/)
  const limited = createApi(() => Promise.resolve(new Response('', { status: 429, headers: { 'retry-after': '4' } })))
  await assert.rejects(limited.api.uploadBytes({ uploadUrl: UPLOAD_URL, body: bytes(), length: 3 }), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.code, 'ratelimited')
    assert.equal(error.retryAfterMs, 4_000)
    return true
  })
  const offline = createApi(() => Promise.reject(new TypeError('fetch failed')))
  await assert.rejects(offline.api.uploadBytes({ uploadUrl: UPLOAD_URL, body: bytes(), length: 3 }), (error: unknown) => {
    assert.ok(error instanceof SlackApiError)
    assert.equal(error.code, 'network')
    return true
  })
  await assert.rejects(createApi(hanging, 20).api.uploadBytes({ uploadUrl: UPLOAD_URL, body: bytes(), length: 3 }), (error: unknown) => error instanceof SlackApiError && error.code === 'timeout')
  const caller = createApi(hanging)
  const controller = new AbortController()
  const pending = caller.api.uploadBytes({ uploadUrl: UPLOAD_URL, body: bytes(), length: 3, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error: unknown) => error instanceof SlackApiError && error.code === 'aborted')
})

test('api: completeUploadExternal sends the file, the destination and nothing else, and checks the confirmation', async () => {
  const { api, calls } = createApi((_call, index) => Promise.resolve(json(200, { ok: true, files: [{ id: index === 0 ? 'F1' : 'F2', title: 't' }] })))
  await api.completeUpload({ fileId: 'F1', title: 'a.png', channel: 'C1' })
  await api.completeUpload({ fileId: 'F2', title: 'b.pdf', channel: 'D1', threadTs: '1000.000001' })
  assert.deepEqual(calls.map((call) => call.url), ['https://slack.com/api/files.completeUploadExternal', 'https://slack.com/api/files.completeUploadExternal'])
  assert.equal((calls[0]?.init.headers as Record<string, string>).Authorization, `Bearer ${BOT_TOKEN}`)
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { files: [{ id: 'F1', title: 'a.png' }], channel_id: 'C1' })
  assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), { files: [{ id: 'F2', title: 'b.pdf' }], channel_id: 'D1', thread_ts: '1000.000001' })
  for (const body of [{ ok: true }, { ok: true, files: [] }, { ok: true, files: [{ id: 'F9' }] }, { ok: true, files: 'F1' }]) {
    await assert.rejects(createApi(ok(body)).api.completeUpload({ fileId: 'F1', title: 'a', channel: 'C1' }), invalidResponse, JSON.stringify(body))
  }
  const refused = createApi(ok({ ok: false, error: 'internal_error' }))
  await assert.rejects(refused.api.completeUpload({ fileId: 'F1', title: 'a', channel: 'C1' }), /internal_error/)
})

test('api: openDownload GETs files.slack.com with the bot token, behind the URL guard', async () => {
  const { api, calls } = createApi(() => Promise.resolve(new Response('abc', { status: 200 })))
  const response = await api.openDownload(DOWNLOAD_URL, new AbortController().signal)
  assert.equal(await response.text(), 'abc')
  assert.equal(calls[0]?.url, DOWNLOAD_URL)
  assert.equal(calls[0]?.init.method, 'GET')
  assert.equal(calls[0]?.init.redirect, 'error', 'a redirect to the login page must not be followed with the token')
  assert.deepEqual(calls[0]?.init.headers, { Authorization: `Bearer ${BOT_TOKEN}` })

  for (const downloadUrl of [
    'http://files.slack.com/files-pri/T1-F1/a',
    'https://files.slack.com/files/T1-F1/a',
    'https://files.slack.com.evil.com/files-pri/T1-F1/a',
    'https://slack.com/files-pri/T1-F1/a',
    'https://user:pw@files.slack.com/files-pri/T1-F1/a',
    'https://files.slack.com:8443/files-pri/T1-F1/a',
    '',
  ]) {
    const guarded = createApi(() => Promise.resolve(new Response('', { status: 200 })))
    await assert.rejects(guarded.api.openDownload(downloadUrl, new AbortController().signal), unsafe('unsafe_file_url'), downloadUrl)
    assert.equal(guarded.calls.length, 0, downloadUrl)
  }

  // Without files:read Slack redirects to the login page: redirect: 'error' makes that a network error.
  const offline = createApi(() => Promise.reject(new TypeError('fetch failed')))
  await assert.rejects(offline.api.openDownload(DOWNLOAD_URL, new AbortController().signal), (error: unknown) => error instanceof SlackApiError && error.code === 'network')
  // One signal for stop() and the per-media timeout; the reason tells them apart.
  const controller = new AbortController()
  const pending = createApi(hanging).api.openDownload(DOWNLOAD_URL, controller.signal)
  controller.abort()
  await assert.rejects(pending, (error: unknown) => error instanceof SlackApiError && error.code === 'aborted')
  await assert.rejects(createApi(hanging).api.openDownload(DOWNLOAD_URL, AbortSignal.timeout(20)), (error: unknown) => error instanceof SlackApiError && error.code === 'timeout')
  const abortedAgain = createApi(hanging)
  await assert.rejects(abortedAgain.api.openDownload(DOWNLOAD_URL, AbortSignal.abort()), /aborted/)
  assert.equal(abortedAgain.calls.length, 0, 'already aborted: no request')
})
