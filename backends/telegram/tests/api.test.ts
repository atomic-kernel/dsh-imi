import assert from 'node:assert/strict'
import test from 'node:test'

import { BotApiError, createBotApi, type UploadFile } from '../src/api.js'
import { TOKEN } from './helpers.js'

const TOKEN_URL = `https://api.telegram.org/bot${TOKEN}`

interface Recorded {
  url: URL
  init: RequestInit
}

/** A scripted fetch: each call is recorded and answered from the script. */
function scriptedFetch(...script: Array<(url: URL, init: RequestInit) => Response | Promise<Response>>): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof URL ? input : new URL(String(input))
    calls.push({ url, init: init ?? {} })
    const answer = script[calls.length - 1]
    if (answer === undefined) throw new Error(`unexpected fetch #${calls.length}`)
    return answer(url, init ?? {})
  }) as typeof fetch
  return { fetch: impl, calls }
}

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
}

const ok = (result: unknown) => () => jsonResponse(200, { ok: true, result })

test('api: getMe posts JSON to the token URL without following redirects', async () => {
  const fetch = scriptedFetch(ok({ id: 7, is_bot: true, username: 'x_bot' }))
  const me = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).getMe()
  assert.deepEqual(me, { id: 7, is_bot: true, username: 'x_bot' })
  const [{ url, init }] = fetch.calls
  assert.equal(url.href, `${TOKEN_URL}/getMe`)
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.deepEqual(init.headers, { 'content-type': 'application/json' })
  assert.equal(init.body, '{}')
  assert.ok(init.signal instanceof AbortSignal)
})

test('api: getUpdates asks for messages only and omits the offset when unknown', async () => {
  const fetch = scriptedFetch(ok([{ update_id: 1 }]), ok([]))
  const api = createBotApi({ token: TOKEN, fetchImpl: fetch.fetch })
  assert.deepEqual(await api.getUpdates({ timeout: 25 }), [{ update_id: 1 }])
  assert.deepEqual(JSON.parse(String(fetch.calls[0]!.init.body)), {
    timeout: 25,
    limit: 100,
    allowed_updates: ['message'],
  })
  await api.getUpdates({ offset: 51, timeout: 0 })
  assert.deepEqual(JSON.parse(String(fetch.calls[1]!.init.body)), {
    offset: 51,
    timeout: 0,
    limit: 100,
    allowed_updates: ['message'],
  })
})

test('api: sendMessage sends plain text without link previews and without optional fields', async () => {
  const fetch = scriptedFetch(ok({ message_id: 9 }))
  await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).sendMessage({ chatId: -100500, text: 'hi' })
  assert.equal(fetch.calls[0]!.url.href, `${TOKEN_URL}/sendMessage`)
  assert.deepEqual(JSON.parse(String(fetch.calls[0]!.init.body)), {
    chat_id: -100500,
    text: 'hi',
    link_preview_options: { is_disabled: true },
  })
})

test('api: sendMessage adds the topic and the reply target only when given', async () => {
  const fetch = scriptedFetch(ok({ message_id: 9 }))
  await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).sendMessage({
    chatId: 5,
    text: 'hi',
    messageThreadId: 42,
    replyToMessageId: 77,
  })
  assert.deepEqual(JSON.parse(String(fetch.calls[0]!.init.body)), {
    chat_id: 5,
    text: 'hi',
    link_preview_options: { is_disabled: true },
    message_thread_id: 42,
    reply_parameters: { message_id: 77, allow_sending_without_reply: true },
  })
})

test('api: a Bot API error carries error_code, description and retry_after', async () => {
  const fetch = scriptedFetch(() => jsonResponse(429, {
    ok: false,
    error_code: 429,
    description: 'Too Many Requests: retry after 7',
    parameters: { retry_after: 7 },
  }))
  const error = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).sendMessage({ chatId: 5, text: 'hi' }).catch((e: unknown) => e)
  assert.ok(error instanceof BotApiError)
  assert.equal(error.status, 429)
  assert.equal(error.retryAfter, 7)
  assert.equal(error.message, 'telegram sendMessage failed (HTTP 429): Too Many Requests: retry after 7')
})

test('api: an HTTP error without a Bot API body reports the HTTP status', async () => {
  const fetch = scriptedFetch(() => jsonResponse(502, { ok: false }))
  const error = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).getMe().catch((e: unknown) => e)
  assert.ok(error instanceof BotApiError)
  assert.equal(error.status, 502)
  assert.equal(error.retryAfter, undefined)
})

test('api: a non-JSON response is an error with the HTTP status', async () => {
  const fetch = scriptedFetch(() => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('bad json') } } as unknown as Response))
  const error = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).getMe().catch((e: unknown) => e)
  assert.ok(error instanceof BotApiError)
  assert.equal(error.status, 502)
  assert.match(error.message, /invalid JSON/)
})

test('api: a network failure is an error without a status and without the URL', async () => {
  const fetch = scriptedFetch(() => Promise.reject(new TypeError(`fetch failed for ${TOKEN_URL}/getMe`)))
  const error = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).getMe().catch((e: unknown) => e)
  assert.ok(error instanceof BotApiError)
  assert.equal(error.status, undefined)
  assert.equal(error.message, 'telegram getMe network request failed')
  assert.doesNotMatch(error.message, /TESTTOKEN/)
})

test('api: an aborted signal fails before any request is made', async () => {
  const fetch = scriptedFetch()
  const controller = new AbortController()
  controller.abort()
  const aborted = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch })
    .getUpdates({ timeout: 0, signal: controller.signal }).catch((e: unknown) => e)
  assert.equal(fetch.calls.length, 0)
  assert.match((aborted as Error).message, /aborted/)
})

/** A fetch that never answers unless its signal aborts, like a stalled connection. */
function stalledFetch(): { fetch: typeof fetch } {
  const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })), { once: true })
    })
  }) as typeof fetch
  return { fetch: impl }
}

test('api: a request aborted while in flight fails as aborted', async () => {
  const fetch = stalledFetch()
  const controller = new AbortController()
  const pending = createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).getUpdates({ timeout: 25, signal: controller.signal })
  await new Promise<void>((resolve) => setImmediate(resolve))
  controller.abort()
  const error = await pending.catch((e: unknown) => e)
  assert.ok(error instanceof BotApiError)
  assert.equal(error.status, undefined)
  assert.equal(error.message, 'telegram getUpdates request aborted')
})

test('api: a request that stalls times out with a timeout error', async () => {
  const fetch = stalledFetch()
  const error = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch })
    .sendMessage({ chatId: 5, text: 'hi', timeoutMs: 5 }).catch((e: unknown) => e)
  assert.ok(error instanceof BotApiError)
  assert.equal(error.status, undefined)
  assert.equal(error.message, 'telegram sendMessage request timed out')
})

test('api: the token is scrubbed from anything the platform says', async () => {
  const fetch = scriptedFetch(() => jsonResponse(404, { ok: false, error_code: 404, description: `no such bot ${TOKEN}` }))
  const error = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).getMe().catch((e: unknown) => e)
  assert.doesNotMatch((error as Error).message, /TESTTOKEN/)
  assert.match((error as Error).message, /no such bot \*\*\*/)
})

test('api: a getUpdates result that is not a list is an error', async () => {
  const fetch = scriptedFetch(ok({ update_id: 1 }))
  await assert.rejects(
    createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).getUpdates({ timeout: 0 }),
    /invalid list/,
  )
})

test('api: createBotApi validates its arguments', () => {
  for (const token of ['', 'a b', 'a/b', 42]) {
    assert.throws(() => createBotApi({ token: token as string }), /token/)
  }
  assert.throws(() => createBotApi({ token: TOKEN, fetchImpl: 1 as unknown as typeof fetch }), /fetchImpl/)
})

test('api: sendMessage validates its arguments', async () => {
  const fetch = scriptedFetch()
  const api = createBotApi({ token: TOKEN, fetchImpl: fetch.fetch })
  assert.throws(() => api.sendMessage({ chatId: 1.5, text: 'hi' }), /chatId/)
  assert.throws(() => api.sendMessage({ chatId: 1, text: '' }), /text/)
  assert.equal(fetch.calls.length, 0)
})

// ---------------------------------------------------------------- 媒体（§11.6）

test('api: getFile posts the file id as JSON', async () => {
  const fetch = scriptedFetch(ok({ file_id: 'f1', file_path: 'documents/file_1.bin' }))
  const file = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).getFile({ fileId: 'f1' })
  assert.deepEqual(file, { file_id: 'f1', file_path: 'documents/file_1.bin' })
  assert.equal(fetch.calls[0]!.url.href, `${TOKEN_URL}/getFile`)
  assert.deepEqual(JSON.parse(String(fetch.calls[0]!.init.body)), { file_id: 'f1' })
})

test('api: downloadFile GETs the file endpoint and hands back the raw body stream', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4])
  const fetch = scriptedFetch(() => new Response(bytes))
  const body = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).downloadFile({ filePath: 'documents/file_1.bin' })
  assert.equal(fetch.calls[0]!.url.href, `https://api.telegram.org/file/bot${TOKEN}/documents/file_1.bin`)
  assert.equal(fetch.calls[0]!.init.method, 'GET')
  assert.equal(fetch.calls[0]!.init.redirect, 'error')
  assert.equal(fetch.calls[0]!.init.body, undefined)
  assert.deepEqual(new Uint8Array(await new Response(body).arrayBuffer()), bytes)
})

test('api: downloadFile reports a non-2xx status without the token and cancels the body', async () => {
  let cancelled = false
  const fetch = scriptedFetch(() => new Response(new ReadableStream({ cancel() { cancelled = true } }), { status: 404 }))
  const error = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).downloadFile({ filePath: 'documents/file_1.bin' }).catch((e: unknown) => e)
  assert.ok(error instanceof BotApiError)
  assert.equal(error.status, 404)
  assert.equal(error.message, 'telegram file download failed (HTTP 404)')
  assert.doesNotMatch(error.message, /TESTTOKEN/)
  assert.equal(cancelled, true)
})

test('api: a file_path that would change the URL is refused before any request', async () => {
  const fetch = scriptedFetch()
  const api = createBotApi({ token: TOKEN, fetchImpl: fetch.fetch })
  for (const filePath of ['/etc/passwd', 'a/../b', 'a?x=1', 'a#b', 'a\\b', 'a//b', 'a/']) {
    await assert.rejects(api.downloadFile({ filePath }), /unusable file_path/)
  }
  assert.equal(fetch.calls.length, 0)
})

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])

function uploadFile(log: string[] = []): UploadFile {
  return {
    name: 'shot.png',
    contentType: 'image/png',
    size: PNG.byteLength,
    open() {
      log.push('open')
      return (async function* () { yield PNG.slice(0, 4); yield PNG.slice(4) })()
    },
  }
}

/** Read a request body once: the byte count for the header check, then a fresh Response for parsing. */
async function parseMultipart(init: RequestInit): Promise<{ bytes: Uint8Array; form: FormData; headers: Record<string, string> }> {
  const headers = init.headers as Record<string, string>
  const bytes = new Uint8Array(await new Response(init.body!).arrayBuffer())
  const form = await new Response(bytes, { headers }).formData()
  return { bytes, form, headers }
}

test('api: sendPhoto streams a multipart body with an explicit content-length and duplex half', async () => {
  const opens: string[] = []
  const fetch = scriptedFetch(ok({ message_id: 9 }))
  await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).sendPhoto({ chatId: 5, file: uploadFile(opens) })
  const [{ url, init }] = fetch.calls
  assert.equal(url.href, `${TOKEN_URL}/sendPhoto`)
  assert.equal(init.method, 'POST')
  assert.equal(init.duplex, 'half')
  assert.equal(init.redirect, 'error')
  const { bytes, form, headers } = await parseMultipart(init)
  assert.match(headers['content-type']!, /^multipart\/form-data; boundary=----dshimi[0-9a-f]{24}$/)
  assert.equal(Number(headers['content-length']), bytes.byteLength)
  assert.equal(form.get('chat_id'), '5')
  const photo = form.get('photo') as File
  assert.equal(photo.name, 'shot.png')
  assert.equal(photo.type, 'image/png')
  assert.equal((await photo.arrayBuffer()).byteLength, PNG.byteLength)
  for (const absent of ['caption', 'reply_parameters', 'message_thread_id']) assert.equal(form.has(absent), false)
  assert.deepEqual(opens, ['open'])
})

test('api: sendDocument carries caption, topic and reply_parameters as text fields', async () => {
  const fetch = scriptedFetch(ok({ message_id: 9 }))
  await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch }).sendDocument({
    chatId: -100500,
    file: uploadFile(),
    caption: 'see attached',
    messageThreadId: 42,
    replyToMessageId: 77,
  })
  const { init } = fetch.calls[0]!
  assert.equal(fetch.calls[0]!.url.href, `${TOKEN_URL}/sendDocument`)
  const { bytes, form, headers } = await parseMultipart(init)
  assert.equal(Number(headers['content-length']), bytes.byteLength)
  assert.equal(form.get('chat_id'), '-100500')
  assert.equal(form.get('caption'), 'see attached')
  assert.equal(form.get('message_thread_id'), '42')
  assert.equal(form.get('reply_parameters'), '{"message_id":77,"allow_sending_without_reply":true}')
  assert.equal((form.get('document') as File).size, PNG.byteLength)
})

test('api: an upload failure is normalized like any other call', async () => {
  const fetch = scriptedFetch(() => jsonResponse(429, { ok: false, error_code: 429, description: 'flood', parameters: { retry_after: 3 } }))
  const error = await createBotApi({ token: TOKEN, fetchImpl: fetch.fetch })
    .sendDocument({ chatId: 5, file: uploadFile() }).catch((e: unknown) => e)
  assert.ok(error instanceof BotApiError)
  assert.equal(error.status, 429)
  assert.equal(error.retryAfter, 3)
  assert.equal(error.message, 'telegram sendDocument failed (HTTP 429): flood')
})

test('api: an upload with a bad chat id fails before any request', async () => {
  const fetch = scriptedFetch()
  const api = createBotApi({ token: TOKEN, fetchImpl: fetch.fetch })
  assert.throws(() => api.sendPhoto({ chatId: 1.5, file: uploadFile() }), /chatId/)
  assert.equal(fetch.calls.length, 0)
})
