import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { ApiError, createApi, timedSignal } from '../src/api.js'

const SECRET = 'test-secret'
const TOKEN = 'tok_abc123'

interface Call {
  readonly url: URL
  readonly init: RequestInit
}

/** 记录请求的 fetch 替身：handler 返回真实 Response；抛出即网络错误；挂起的 Promise 会响应 abort。 */
function fakeFetch(handler: (call: Call, index: number) => Response | Promise<Response>): { api: ReturnType<typeof createApi>; calls: Call[] } {
  const calls: Call[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: new URL(String(input)), init: init ?? {} }
    calls.push(call)
    return handler(call, calls.length - 1)
  }) as unknown as typeof fetch
  return { api: createApi({ clientId: 'dingtest1234', clientSecret: SECRET, fetchImpl, stopSignal: new AbortController().signal, apiTimeoutMs: 50 }), calls }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function hang(init: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  })
}

async function bodyOf(call: Call): Promise<Record<string, unknown>> {
  assert.equal(typeof call.init.body, 'string')
  return JSON.parse(String(call.init.body)) as Record<string, unknown>
}

/** 让挂起的定时器排上队再推进模拟时钟。 */
async function advance(t: TestContext, ms: number): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
  t.mock.timers.tick(ms)
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

// ---- timedSignal ----

test('timedSignal: fires after ms, follows external aborts, and dispose() removes the timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const external = new AbortController()
  const timed = timedSignal(100, [external.signal])
  assert.equal(timed.signal.aborted, false)
  await advance(t, 99)
  assert.equal(timed.signal.aborted, false)
  await advance(t, 1)
  assert.equal(timed.signal.aborted, true)
  assert.equal(timed.timedOut(), true)
  timed.dispose()

  const followed = timedSignal(null, [external.signal])
  external.abort()
  assert.equal(followed.signal.aborted, true)
  assert.equal(followed.timedOut(), false, 'an external abort is not a timeout')
  followed.dispose()

  const disposed = timedSignal(100, [])
  disposed.dispose()
  await advance(t, 200)
  assert.equal(disposed.signal.aborted, false, 'a disposed signal never fires')
})

// ---- accessToken ----

test('accessToken: the first call posts the credentials, later calls hit the cache until 60 s before expiry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const { api, calls } = fakeFetch(() => json({ accessToken: TOKEN, expireIn: 7200 }))
  assert.equal(await api.accessToken(), TOKEN)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url.href, 'https://api.dingtalk.com/v1.0/oauth2/accessToken')
  assert.equal(calls[0]!.init.method, 'POST')
  assert.equal(calls[0]!.init.redirect, 'error')
  assert.deepEqual(await bodyOf(calls[0]!), { appKey: 'dingtest1234', appSecret: SECRET })
  assert.equal(await api.accessToken(), TOKEN)
  assert.equal(calls.length, 1, 'cached')
  t.mock.timers.tick(7200_000 - 60_000 - 1)
  assert.equal(await api.accessToken(), TOKEN)
  assert.equal(calls.length, 1, 'still cached just before the margin')
  t.mock.timers.tick(1)
  assert.equal(await api.accessToken(), TOKEN)
  assert.equal(calls.length, 2, 'refreshed 60 s before expiry')
})

test('accessToken: a failed request is not cached, and its message never echoes the secret or the platform text', async () => {
  let reply: Response = json({ code: 'invalidClientIdOrSecret', message: `bad appKey for ${SECRET}` })
  const { api, calls } = fakeFetch(() => reply)
  const error = await api.accessToken().catch((e: unknown) => e)
  assert.ok(error instanceof ApiError)
  assert.equal(error.message, '平台拒绝（invalidClientIdOrSecret）')
  assert.ok(!error.message.includes(SECRET))
  reply = json({ accessToken: 'tok_2' })
  assert.equal(await api.accessToken(), 'tok_2', 'the failure left no cache behind')
  assert.equal(calls.length, 2)
  const missing = fakeFetch(() => json({ expireIn: 7200 }))
  await assert.rejects(missing.api.accessToken(), /没有 accessToken/)
})

test('accessToken: expireIn defaults to 7200 s', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const { api, calls } = fakeFetch(() => json({ accessToken: TOKEN }))
  await api.accessToken()
  t.mock.timers.tick(7200_000 - 60_000 - 1)
  await api.accessToken()
  assert.equal(calls.length, 1, 'still cached just before the margin')
  t.mock.timers.tick(1)
  await api.accessToken()
  assert.equal(calls.length, 2, 'refreshed 60 s before the default expiry')
})

// ---- fileDownloadUrl ----

test('fileDownloadUrl: POSTs downloadCode + robotCode with the token header; http is upgraded to https', async () => {
  let raw = 'http://dl.test/x?Signature=s&Expires=1'
  const { api, calls } = fakeFetch(() => json({ downloadUrl: raw }))
  assert.equal(await api.fileDownloadUrl(TOKEN, 'code_1', 'dingx'), 'https://dl.test/x?Signature=s&Expires=1')
  const call = calls[0]!
  assert.equal(call.url.href, 'https://api.dingtalk.com/v1.0/robot/messageFiles/download')
  assert.equal((call.init.headers as Record<string, string>)['x-acs-dingtalk-access-token'], TOKEN)
  assert.deepEqual(await bodyOf(call), { downloadCode: 'code_1', robotCode: 'dingx' })
  raw = 'http://dl.test:80/x'
  assert.equal(await api.fileDownloadUrl(TOKEN, 'code_1', 'dingx'), 'https://dl.test/x')
  raw = 'https://dl.test:8443/x'
  assert.equal(await api.fileDownloadUrl(TOKEN, 'code_1', 'dingx'), 'https://dl.test:8443/x', 'https is left alone')
  raw = 'http://dl.test:8080/x'
  assert.equal(await api.fileDownloadUrl(TOKEN, 'code_1', 'dingx'), 'http://dl.test:8080/x', 'a non-default http port is left alone')
})

test('fileDownloadUrl: rejections and missing / unusable URLs are ApiErrors without the token or URL', async () => {
  let reply: Response = json({ code: 'invalidParameter.robotCode.downloadCode' })
  const { api, calls } = fakeFetch(() => reply)
  const error = await api.fileDownloadUrl(TOKEN, 'code_1', 'dingx').catch((e: unknown) => e)
  assert.ok(error instanceof ApiError)
  assert.equal(error.message, '平台拒绝（invalidParameter.robotCode.downloadCode）')
  for (const body of [{}, { downloadUrl: 42 }, { downloadUrl: 'not a url' }, { download_url: 'http://dl.test/ok' }]) {
    reply = json(body)
    const outcome = await api.fileDownloadUrl(TOKEN, 'code_1', 'dingx').then((url) => url, (e: unknown) => e)
    if ('download_url' in body) assert.equal(outcome, 'https://dl.test/ok', 'the snake_case spelling is accepted too')
    else {
      assert.ok(outcome instanceof ApiError, JSON.stringify(body))
      assert.ok(!outcome.message.includes(TOKEN))
    }
  }
  reply = new Response('', { status: 500 })
  await assert.rejects(api.fileDownloadUrl(TOKEN, 'code_1', 'dingx'), /平台返回 HTTP 500/)
  assert.equal(calls.length, 6)
})

// ---- openDownload ----

test('openDownload: a bare GET with redirect follow; non-2xx or an empty body is an ApiError', async () => {
  const bytes = new Uint8Array([1, 2, 3])
  let reply: Response = new Response(bytes, { status: 200 })
  const { api, calls } = fakeFetch(() => reply)
  const response = await api.openDownload('https://dl.test/x', new AbortController().signal)
  assert.equal(response.redirected, false)
  assert.equal(calls[0]!.init.method, 'GET')
  assert.equal(calls[0]!.init.redirect, 'follow')
  assert.equal(new Uint8Array(await response.arrayBuffer()).byteLength, 3)
  reply = new Response(null, { status: 404 })
  await assert.rejects(api.openDownload('https://dl.test/x', new AbortController().signal), /下载失败（HTTP 404）/)
  reply = new Response(null, { status: 200 })
  await assert.rejects(api.openDownload('https://dl.test/x', new AbortController().signal), /没有返回正文/)
})

// ---- uploadMedia ----

test('uploadMedia: token and type in the query, one streamed multipart part named media with an exact content-length', async () => {
  const bytes = new TextEncoder().encode('%PDF-1.4 hello')
  const { api, calls } = fakeFetch(() => json({ errcode: 0, errmsg: 'ok', media_id: 'media_1', type: 'file' }))
  let opened = 0
  const mediaId = await api.uploadMedia(TOKEN, 'file', {
    name: 'x.pdf',
    contentType: 'application/octet-stream',
    size: bytes.byteLength,
    open() {
      opened += 1
      return (async function* () { yield bytes.slice(0, 5); yield bytes.slice(5) })()
    },
  }, new AbortController().signal)
  assert.equal(mediaId, 'media_1')
  assert.equal(opened, 1)
  const call = calls[0]!
  assert.equal(call.url.href, `https://oapi.dingtalk.com/media/upload?access_token=${TOKEN}&type=file`)
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.redirect, 'error')
  assert.equal(call.init.duplex, 'half')
  const headers = call.init.headers as Record<string, string>
  assert.match(headers['content-type']!, /^multipart\/form-data; boundary=----dshimi[0-9a-f]{24}$/)
  const form = await new Response(call.init.body, { headers }).formData()
  assert.deepEqual([...form.keys()], ['media'])
  const uploaded = form.get('media') as File
  assert.equal(uploaded.name, 'x.pdf')
  assert.equal(uploaded.type, 'application/octet-stream')
  assert.equal(new TextDecoder().decode(await uploaded.arrayBuffer()), '%PDF-1.4 hello')
})

test('uploadMedia: the content-length header equals the bytes actually sent', async () => {
  const bytes = new Uint8Array(3000).fill(7)
  const { api, calls } = fakeFetch(() => json({ errcode: 0, media_id: 'm' }))
  await api.uploadMedia(TOKEN, 'image', { name: 'a.png', contentType: 'image/png', size: bytes.byteLength, open: () => (async function* () { yield bytes })() }, new AbortController().signal)
  const call = calls[0]!
  const sent = new Uint8Array(await new Response(call.init.body as RequestInit['body']).arrayBuffer())
  assert.equal((call.init.headers as Record<string, string>)['content-length'], String(sent.byteLength))
  assert.ok(sent.byteLength > bytes.byteLength, 'the multipart head and tail count too')
})

test('uploadMedia: errcode, missing media_id and network failures are ApiErrors without the token', async () => {
  let reply: Response | Promise<Response> = json({ errcode: 40004, errmsg: '不合法的媒体文件类型' })
  const { api } = fakeFetch(() => reply)
  const error = await api.uploadMedia(TOKEN, 'image', { name: 'a.webp', contentType: 'application/octet-stream', size: 1, open: () => (async function* () { yield new Uint8Array([1]) })() }, new AbortController().signal).catch((e: unknown) => e)
  assert.ok(error instanceof ApiError)
  assert.equal(error.message, '平台拒绝（40004）')
  reply = json({ errcode: 0 })
  await assert.rejects(api.uploadMedia(TOKEN, 'image', { name: 'a', contentType: 'x', size: 0, open: () => (async function* () {})() }, new AbortController().signal), /没有返回 media_id/)
  reply = Promise.reject(new TypeError(`fetch failed for https://oapi.dingtalk.com/media/upload?access_token=${TOKEN}`))
  const network = await api.uploadMedia(TOKEN, 'image', { name: 'a', contentType: 'x', size: 0, open: () => (async function* () {})() }, new AbortController().signal).catch((e: unknown) => e)
  assert.ok(network instanceof ApiError)
  assert.equal(network.message, '网络错误（TypeError）')
  assert.ok(!network.message.includes(TOKEN))
})

// ---- sendRobotMessage ----

test('sendRobotMessage: group and single-chat endpoints with the documented bodies and the token header', async () => {
  let reply: Response = json({ processQueryKey: 'q' })
  const { api, calls } = fakeFetch(() => reply)
  await api.sendRobotMessage(TOKEN, { robotCode: 'dingx', group: true, openConversationId: 'cid_1' }, 'sampleImageMsg', { photoURL: 'm1' }, new AbortController().signal)
  assert.equal(calls[0]!.url.href, 'https://api.dingtalk.com/v1.0/robot/groupMessages/send')
  assert.equal((calls[0]!.init.headers as Record<string, string>)['x-acs-dingtalk-access-token'], TOKEN)
  assert.deepEqual(await bodyOf(calls[0]!), { robotCode: 'dingx', msgKey: 'sampleImageMsg', msgParam: '{"photoURL":"m1"}', openConversationId: 'cid_1' })

  reply = json({ processQueryKey: 'q', invalidStaffIdList: [], flowControlledStaffIdList: [] })
  await api.sendRobotMessage(TOKEN, { robotCode: 'dingx', group: false, userId: 'staff_1' }, 'sampleFile', { mediaId: 'm2', fileName: 'x.pdf', fileType: 'pdf' }, new AbortController().signal)
  assert.equal(calls[1]!.url.href, 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend')
  assert.deepEqual(await bodyOf(calls[1]!), { robotCode: 'dingx', msgKey: 'sampleFile', msgParam: '{"mediaId":"m2","fileName":"x.pdf","fileType":"pdf"}', userIds: ['staff_1'] })

  reply = json({ processQueryKey: 'q', invalidStaffIdList: ['staff_1'] })
  await assert.rejects(api.sendRobotMessage(TOKEN, { robotCode: 'dingx', group: false, userId: 'staff_1' }, 'sampleFile', {}, new AbortController().signal), /平台拒绝（invalidStaffIdList）/)
  reply = json({ processQueryKey: 'q', flowControlledStaffIdList: ['staff_1'] })
  await assert.rejects(api.sendRobotMessage(TOKEN, { robotCode: 'dingx', group: false, userId: 'staff_1' }, 'sampleFile', {}, new AbortController().signal), /平台拒绝（flowControlledStaffIdList）/)
  reply = json({ code: 'Forbidden.AccessDenied.AccessTokenPermissionDenied' })
  await assert.rejects(api.sendRobotMessage(TOKEN, { robotCode: 'dingx', group: true, openConversationId: 'c' }, 'sampleImageMsg', {}, new AbortController().signal), /平台拒绝（Forbidden\.AccessDenied\.AccessTokenPermissionDenied）/)
  reply = new Response('', { status: 429 })
  await assert.rejects(api.sendRobotMessage(TOKEN, { robotCode: 'dingx', group: true, openConversationId: 'c' }, 'sampleImageMsg', {}, new AbortController().signal), /平台返回 HTTP 429/)
})

// ---- timeouts, aborts, stop ----

test('small JSON requests time out after apiTimeoutMs and never touch the platform twice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { api, calls } = fakeFetch(({ init }) => hang(init))
  const pending = api.accessToken()
  await advance(t, 49)
  assert.equal(await Promise.race([pending, 'pending']), 'pending')
  await advance(t, 1)
  await assert.rejects(pending, /超过 50 毫秒仍未完成/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.init.signal?.aborted, true)
})

test('a request cut short by stop() or by the caller resolves to ApiError stopped / aborted without a platform error', async () => {
  const stop = new AbortController()
  const calls: Call[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: new URL(String(input)), init: init ?? {} }
    calls.push(call)
    return hang(call.init)
  }) as unknown as typeof fetch
  const api = createApi({ clientId: 'dingtest1234', clientSecret: SECRET, fetchImpl, stopSignal: stop.signal })
  const stopped = api.accessToken()
  stop.abort()
  await assert.rejects(stopped, (error: unknown) => error instanceof ApiError && error.message === 'stopped')
  await assert.rejects(api.accessToken(), /stopped/, 'nothing is sent after stop')
  assert.equal(calls.length, 1)

  const caller = new AbortController()
  const { api: api2 } = fakeFetch(({ init }) => hang(init))
  const aborted = api2.sendRobotMessage(TOKEN, { robotCode: 'dingx', group: true, openConversationId: 'c' }, 'sampleImageMsg', {}, caller.signal)
  caller.abort()
  await assert.rejects(aborted, (error: unknown) => error instanceof ApiError && error.message === 'aborted')
})
