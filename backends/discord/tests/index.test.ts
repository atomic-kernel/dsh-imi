import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import * as backend from '../src/index.js'
import { bubbleToText, textBubble } from '../../shared/src/bubble.js'
import type { Bubble } from '../../../src/backends.js'
import { BOT, TOKEN, FakeSocket, settle } from './helpers.js'

type FetchInput = Parameters<typeof fetch>[0]

const TOKEN_ENV = 'DSH_IMI_DISCORD_BOT_TOKEN'
process.env[TOKEN_ENV] = TOKEN

/** Replace the global fetch and WebSocket for one test; restore them afterwards. */
function installPlatform(t: { after(fn: () => unknown): unknown }, respond: (url: URL, init?: RequestInit) => Response | Promise<Response>): { fetchCalls: () => number; sockets: FakeSocket[] } {
  const originalFetch = globalThis.fetch
  const originalSocket = (globalThis as { WebSocket?: unknown }).WebSocket
  let fetchCalls = 0
  const sockets: FakeSocket[] = []
  globalThis.fetch = (async (input: FetchInput, init?: RequestInit) => {
    fetchCalls += 1
    return respond(input as URL, init)
  }) as typeof fetch
  class FakeWebSocket extends FakeSocket {
    constructor(url: string) {
      super(url)
      sockets.push(this)
    }
  }
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket
  t.after(() => {
    globalThis.fetch = originalFetch
    ;(globalThis as { WebSocket?: unknown }).WebSocket = originalSocket
  })
  return { fetchCalls: () => fetchCalls, sockets }
}

const me = (): Response => new Response(JSON.stringify(BOT), { status: 200 })

/** A fresh module instance (the query string defeats the module cache): the contract allows one start per instance. */
async function freshBackend(tag: string): Promise<typeof backend> {
  const url = new URL("../src/index.js", import.meta.url)
  return (await import(`${url.href}?lifecycle=${tag}`)) as typeof backend
}
const logger = { info(): void {}, warn(): void {} }
const context = () => ({ logger, input: () => {}, stage: async () => '' })

test('the backend hands stage to the runtime and forwards the bubble unchanged; no text fallback is left', async () => {
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.equal(source.includes('bubbleToText'), false)
  assert.match(source, /createRuntime\(\{ config: parsed, logger, input, stage, api, gateway \}\)/)
  assert.match(source, /return runtime\.send\(bubble\)/)
})

test('the module exports exactly the three contract functions', () => {
  assert.deepEqual(Object.keys(backend).sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
})

test('start fails fast without a logger or an input callback', async () => {
  await assert.rejects(backend.imi_backend_start({}, { input: () => {} }), /missing context\.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger }), /missing context\.input/)
  await assert.rejects(backend.imi_backend_start({}, { logger, input: () => {} }), /missing context\.stage/)
  await assert.rejects(backend.imi_backend_start({}), /missing context\.logger/)
})

test('configuration errors fail the start without touching the platform', async (t) => {
  const platform = installPlatform(t, me)
  const saved = process.env[TOKEN_ENV]
  t.after(() => {
    process.env[TOKEN_ENV] = saved
  })

  delete process.env[TOKEN_ENV]
  await assert.rejects(backend.imi_backend_start({}, context()), /missing bot token in env "DSH_IMI_DISCORD_BOT_TOKEN"/)
  process.env[TOKEN_ENV] = 'has a space in it'
  await assert.rejects(backend.imi_backend_start({}, context()), /invalid bot token in env "DSH_IMI_DISCORD_BOT_TOKEN"/)
  process.env[TOKEN_ENV] = TOKEN
  await assert.rejects(backend.imi_backend_start({ allowedUsers: 'all' }, context()), /"allowedUsers"/)
  assert.equal(platform.fetchCalls(), 0)
  assert.equal(platform.sockets.length, 0)
})

test('send returns false before start and after stop; stop before start does not fail', async () => {
  assert.equal(await backend.imi_backend_send(textBubble('x')), false)
  // The main module instance is spent after this; the lifecycle tests below
  // import fresh instances.
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send(textBubble('x')), false)
  await assert.rejects(backend.imi_backend_start({}, context()), /already started or stopped/)
})

test('a rejected token fails the plugin load before the Gateway is opened', async (t) => {
  const platform = installPlatform(t, () => new Response(JSON.stringify({ message: '401: Unauthorized', code: 0 }), { status: 401 }))
  const fresh = await freshBackend('rejected-token')
  await assert.rejects(fresh.imi_backend_start({}, context()), /the bot token was rejected \(401\)/)
  assert.equal(platform.sockets.length, 0)
  assert.equal(await fresh.imi_backend_send(textBubble('x')), false)
})

test('a full lifecycle: start connects, READY enables input, a second start is refused, stop closes with 1000', async (t) => {
  const platform = installPlatform(t, me)
  const inputs: string[] = []
  const fresh = await freshBackend('full')
  await fresh.imi_backend_start({}, { logger, stage: async () => '', input: (bubble: Bubble) => void inputs.push(bubbleToText(bubble)) })
  await settle()
  assert.equal(platform.fetchCalls(), 1, 'getMe once')
  assert.equal(platform.sockets.length, 1)
  const socket = platform.sockets[0]!
  socket.hello()
  assert.equal(socket.sent[0]?.op, 2, 'IDENTIFY')
  socket.serverFrame({ op: 0, s: 1, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://r.example', user: BOT } })
  socket.serverFrame({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { id: '1', channel_id: 'c', author: { id: 'u' }, content: 'ping', type: 0 } })
  await settle()
  assert.deepEqual(inputs, ['ping'])

  await assert.rejects(fresh.imi_backend_start({}, context()), /already started or stopped/)
  await fresh.imi_backend_stop()
  assert.equal(socket.closed?.code, 1000)
  assert.equal(await fresh.imi_backend_send(textBubble('x')), false)
  await fresh.imi_backend_stop() // idempotent
})

test('a network error while verifying the token does not fail the load', async (t) => {
  const platform = installPlatform(t, () => Promise.reject(new TypeError('fetch failed')))
  const warns: string[] = []
  const fresh = await freshBackend('network')
  await fresh.imi_backend_start({}, { logger: { info(): void {}, warn: (message: string) => warns.push(message) }, input: () => {}, stage: async () => '' })
  assert.equal(platform.sockets.length, 1, 'the Gateway connects regardless')
  assert.match(warns.join('\n'), /could not verify the bot token/)
  await fresh.imi_backend_stop()
  assert.equal(platform.sockets[0]?.closed?.code, 1000)
})

test('a full upload: imi_backend_send streams an image part as multipart/form-data through the real api client', async (t) => {
  const inits: RequestInit[] = []
  const platform = installPlatform(t, (_url, init) => {
    inits.push(init ?? {})
    return me()
  })
  const fresh = await freshBackend('upload')
  const bubbles: Bubble[] = []
  await fresh.imi_backend_start({}, { logger, stage: async () => '', input: (bubble: Bubble) => void bubbles.push(bubble) })
  await settle()
  const socket = platform.sockets[0]!
  socket.hello()
  socket.serverFrame({ op: 0, s: 1, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://r.example', user: BOT } })
  socket.serverFrame({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { id: '1', channel_id: 'c', author: { id: 'u' }, content: 'ping', type: 0 } })
  await settle()
  assert.equal(bubbles.length, 1)
  assert.equal(await fresh.imi_backend_send('not a bubble' as unknown as Bubble), false)

  const self = fileURLToPath(new URL('./helpers.ts', import.meta.url))
  assert.equal(await fresh.imi_backend_send([{ type: 'text', text: 'see' }, { type: 'file', path: self, name: 'helpers.ts' }]), true)
  const [getMe, text, upload] = inits
  assert.equal(getMe?.method, 'GET')
  assert.equal(text?.method, 'POST')
  assert.equal(JSON.parse(String(text?.body)).content, 'see')
  assert.equal(upload?.method, 'POST')
  assert.equal(upload?.duplex, 'half')
  assert.equal(upload?.redirect, 'error')
  const headers = new Headers(upload?.headers)
  assert.match(headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/)
  const response = new Response(upload?.body as NonNullable<RequestInit['body']>, { headers })
  assert.equal(headers.get('content-length'), String((await response.clone().arrayBuffer()).byteLength))
  const form = await response.formData()
  assert.deepEqual(JSON.parse(String(form.get('payload_json'))), { allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: 'helpers.ts' }] })
  const part = form.get('files[0]')
  assert.ok(part instanceof File)
  assert.equal(part.size, (await stat(self)).size, 'the whole file was streamed')
  await fresh.imi_backend_stop()
})

test('stop while start is still verifying the token: the connection is closed and start fails', async (t) => {
  let release: () => void = () => {}
  const platform = installPlatform(t, () => new Promise<Response>((resolve) => {
    release = () => resolve(me())
  }))
  const fresh = await freshBackend('stop-during-start')
  const starting = fresh.imi_backend_start({}, context())
  await settle()
  await fresh.imi_backend_stop()
  release()
  await assert.rejects(starting, /stopped during start/)
  await settle()
  assert.equal(platform.sockets.length, 1)
  assert.equal(platform.sockets[0]?.closed?.code, 1000, 'the socket opened by start is closed again')
  assert.equal(await fresh.imi_backend_send(textBubble('x')), false)
})
