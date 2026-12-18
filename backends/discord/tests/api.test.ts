import assert from 'node:assert/strict'
import test from 'node:test'

import { createDiscordApi, DiscordApiError } from '../src/api.js'
import { TOKEN } from './helpers.js'

type FetchInput = Parameters<typeof fetch>[0]
type Call = { url: URL; init: RequestInit }

function jsonResponse(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers })
}

/** A scripted fetch that records every call. */
function createFetch(script: (call: Call) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchImpl = (async (input: FetchInput, init?: RequestInit) => {
    const call: Call = { url: input as URL, init: init ?? {} }
    calls.push(call)
    return script(call)
  }) as typeof fetch
  return { fetchImpl, calls }
}

function header(call: Call, name: string): string | null {
  return new Headers(call.init.headers).get(name)
}

test('getMe calls GET /users/@me with the bot token and the required User-Agent', async () => {
  const me = { id: '1', username: 'bot', bot: true }
  const { fetchImpl, calls } = createFetch(() => jsonResponse(200, me))
  const api = createDiscordApi({ token: TOKEN, fetchImpl })

  assert.deepEqual(await api.getMe(), me)
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.url.href, 'https://discord.com/api/v10/users/@me')
  assert.equal(call.init.method, 'GET')
  assert.equal(header(call, 'authorization'), `Bot ${TOKEN}`)
  assert.match(header(call, 'user-agent') ?? '', /^DiscordBot \(https:\/\/[^,]+, \d+\.\d+\)$/)
  assert.equal(header(call, 'content-type'), null)
  assert.equal(call.init.redirect, 'error')
})

test('createMessage posts the content with empty allowed_mentions to the channel route', async () => {
  const { fetchImpl, calls } = createFetch(() => jsonResponse(200, { id: '9' }))
  const api = createDiscordApi({ token: TOKEN, fetchImpl })

  await api.createMessage({ channelId: '123/456', content: 'hi @everyone' })
  const [call] = calls
  assert.equal(call.url.href, 'https://discord.com/api/v10/channels/123%2F456/messages')
  assert.equal(call.init.method, 'POST')
  assert.equal(header(call, 'content-type'), 'application/json')
  assert.deepEqual(JSON.parse(call.init.body as string), { content: 'hi @everyone', allowed_mentions: { parse: [] } })
})

test('a 2xx response is enough for createMessage; the body is not required to be JSON', async () => {
  const { fetchImpl } = createFetch(() => new Response('not json', { status: 200 }))
  const api = createDiscordApi({ token: TOKEN, fetchImpl })
  await api.createMessage({ channelId: '1', content: 'x' })
})

test('HTTP errors become DiscordApiError with the status and the Discord code', async () => {
  const { fetchImpl } = createFetch(() => jsonResponse(403, { message: 'Missing Permissions', code: 50013 }))
  const api = createDiscordApi({ token: TOKEN, fetchImpl })

  await assert.rejects(api.createMessage({ channelId: '1', content: 'x' }), (error: unknown) => {
    assert.ok(error instanceof DiscordApiError)
    assert.equal(error.status, 403)
    assert.equal(error.code, 50013)
    assert.equal(error.retryAfterMs, undefined)
    assert.match(error.message, /createMessage.*HTTP 403/)
    return true
  })
})

test('a 401 is reported with its status and no token in the message', async () => {
  const { fetchImpl } = createFetch(() => jsonResponse(401, { message: '401: Unauthorized', code: 0 }))
  const api = createDiscordApi({ token: TOKEN, fetchImpl })

  const error = await api.getMe().catch((reason: unknown) => reason)
  assert.ok(error instanceof DiscordApiError)
  assert.equal(error.status, 401)
  assert.equal(error.message.includes(TOKEN), false)
})

test('429 responses carry retryAfterMs from the body, else from the Retry-After header', async () => {
  const fromBody = createDiscordApi({ token: TOKEN, fetchImpl: createFetch(() => jsonResponse(429, { retry_after: 2.5, global: false }, { 'retry-after': '9' })).fetchImpl })
  const fromHeader = createDiscordApi({ token: TOKEN, fetchImpl: createFetch(() => new Response('<html>', { status: 429, headers: { 'retry-after': '3' } })).fetchImpl })
  const fromNeither = createDiscordApi({ token: TOKEN, fetchImpl: createFetch(() => jsonResponse(429, {})).fetchImpl })

  for (const [api, expected] of [[fromBody, 2500], [fromHeader, 3000], [fromNeither, undefined]] as const) {
    const error = await api.createMessage({ channelId: '1', content: 'x' }).catch((reason: unknown) => reason)
    assert.ok(error instanceof DiscordApiError)
    assert.equal(error.status, 429)
    assert.equal(error.retryAfterMs, expected)
  }
})

test('network failures, timeouts and aborts reject without a status', async () => {
  const network = createDiscordApi({ token: TOKEN, fetchImpl: createFetch(() => Promise.reject(new TypeError('fetch failed'))).fetchImpl })
  // Hangs until the request signal is aborted, like a request that never gets a reply.
  const hanging = createFetch((call) => new Promise<Response>((_resolve, reject) => {
    call.init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  }))
  const slow = createDiscordApi({ token: TOKEN, fetchImpl: hanging.fetchImpl })
  const aborted = createDiscordApi({ token: TOKEN, fetchImpl: hanging.fetchImpl })

  const networkError = await network.getMe().catch((reason: unknown) => reason)
  assert.ok(networkError instanceof DiscordApiError)
  assert.equal(networkError.status, undefined)
  assert.match(networkError.message, /getMe network request failed/)

  const timeoutError = await slow.getMe({ timeoutMs: 20 }).catch((reason: unknown) => reason)
  assert.ok(timeoutError instanceof DiscordApiError)
  assert.equal(timeoutError.status, undefined)
  assert.match(timeoutError.message, /getMe timed out/)

  const controller = new AbortController()
  const pending = aborted.createMessage({ channelId: '1', content: 'x', signal: controller.signal })
  controller.abort()
  const abortError = await pending.catch((reason: unknown) => reason)
  assert.ok(abortError instanceof DiscordApiError)
  assert.match(abortError.message, /createMessage aborted/)
})

test('getMe rejects a 2xx response that is not a JSON object', async () => {
  const api = createDiscordApi({ token: TOKEN, fetchImpl: createFetch(() => new Response('[]', { status: 200 })).fetchImpl })
  await assert.rejects(api.getMe(), /invalid payload/)
})
