// Shared WeCom backend test helpers. Every test injects a fake SDK client,
// a fake `fetch`, a fake `stage` and a fake clock; nothing touches the
// network, the real SDK, the disk or real timers.

import type { Bubble, StageFn } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import type { TestContext } from 'node:test'

import type { WecomConfig } from '../src/config.js'
import type { Clock, WecomClient, WecomEvent, WecomFrame, WecomLogger } from '../src/platform.js'
import { createRuntime, type Runtime } from '../src/runtime.js'

export type Level = 'info' | 'warn'
export interface LogEntry {
  level: Level
  message: string
}

export type FakeLogger = WecomLogger & { entries: LogEntry[] }

export function makeLogger(): FakeLogger {
  const entries: LogEntry[] = []
  return {
    entries,
    info: (message) => {
      entries.push({ level: 'info', message })
    },
    warn: (message) => {
      entries.push({ level: 'warn', message })
    },
  }
}

export function baseConfig(overrides: Partial<WecomConfig> = {}): WecomConfig {
  return {
    botId: 'bot-1',
    secret: 'test-secret',
    allowedUsers: [],
    botName: null,
    wsUrl: null,
    ...overrides,
  }
}

/** One `sendMessage` call as the fake client recorded it. */
export interface SendCall {
  chatId: string
  body: Record<string, unknown>
}

/** One `uploadMedia` call as the fake client recorded it. */
export interface UploadCall {
  type: 'image' | 'file'
  filename: string
  bytes: Buffer
}

/** Decides what a fake `sendMessage` returns: a value, a thrown reason, or a promise that never settles. */
export type Responder = (call: SendCall, index: number) => unknown
export type UploadResponder = (call: UploadCall, index: number) => unknown

export const ackFrame = (): Record<string, unknown> => ({ headers: { req_id: 'r' }, errcode: 0, errmsg: 'ok' })

/** A responder that refuses every send the way the SDK does: the promise rejects with the ack frame. */
export function refusesWith(errcode: number, errmsg = 'refused'): Responder {
  return () => {
    throw { headers: { req_id: 'r' }, errcode, errmsg }
  }
}

export interface FakeClient extends WecomClient {
  handlers: Map<WecomEvent, (...args: unknown[]) => void>
  sends: SendCall[]
  uploads: UploadCall[]
  state: { connectCalls: number; disconnectCalls: number }
}

export interface FakeClientOptions {
  respond?: Responder
  uploadRespond?: UploadResponder
}

export function createFakeClient(options: FakeClientOptions = {}): FakeClient {
  const client: FakeClient = {
    handlers: new Map(),
    sends: [],
    uploads: [],
    state: { connectCalls: 0, disconnectCalls: 0 },
    on(event, handler) {
      client.handlers.set(event, handler as (...args: unknown[]) => void)
      return client
    },
    connect() {
      client.state.connectCalls += 1
    },
    disconnect() {
      client.state.disconnectCalls += 1
    },
    sendMessage(chatId, body) {
      const call = { chatId, body }
      client.sends.push(call)
      // Like the SDK: the outcome arrives through the promise, never as a synchronous throw.
      return Promise.resolve().then(() => (options.respond ?? ((): unknown => ackFrame()))(call, client.sends.length))
    },
    uploadMedia(bytes, upload) {
      const call: UploadCall = { type: upload.type, filename: upload.filename, bytes }
      client.uploads.push(call)
      // Like the SDK: a missing media_id is an Error, a refused upload is the ack frame.
      return Promise.resolve().then(
        (): { media_id?: unknown } => (options.uploadRespond ?? ((): unknown => ({ type: upload.type, media_id: 'media-fake', created_at: 'now' })))(call, client.uploads.length) as { media_id?: unknown },
      )
    },
  }
  return client
}

export function emit(client: FakeClient, event: WecomEvent, ...args: unknown[]): void {
  const handler = client.handlers.get(event)
  if (!handler) throw new Error(`fake client has no handler for "${event}"`)
  handler(...args)
}

export function pushMessage(client: FakeClient, body: Record<string, unknown>): void {
  emit(client, 'message', { cmd: 'aibot_msg_callback', headers: { req_id: 'req-1' }, body } satisfies WecomFrame)
}

const AIBOT_ID = 'bot-1'

/** A single-chat text frame. */
export function singleFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    msgid: 'm-1',
    aibotid: AIBOT_ID,
    chattype: 'single',
    from: { userid: 'user-1' },
    msgtype: 'text',
    text: { content: 'hello' },
    ...overrides,
  }
}

/** A group text frame that mentions the bot. */
export function groupFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    msgid: 'g-1',
    aibotid: AIBOT_ID,
    chattype: 'group',
    chatid: 'chat-1',
    from: { userid: 'user-1' },
    msgtype: 'text',
    text: { content: '@RobotA hello' },
    ...overrides,
  }
}

/** The AES key every fake download is encrypted with; tests build ciphertexts with `encryptCbc(plain, TEST_KEY)`. */
export const TEST_KEY = Buffer.alloc(32, 7)
export const TEST_KEY_B64 = TEST_KEY.toString('base64')
export const TEST_IMAGE_URL = 'https://cos.example.com/image?sign=q-sign'
export const TEST_FILE_URL = 'https://cos.example.com/file.pdf?sign=q-sign'

/** A single-chat image frame. */
export function imageFrame(image: Record<string, unknown> = { url: TEST_IMAGE_URL, aeskey: TEST_KEY_B64 }, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return singleFrame({ msgtype: 'image', text: undefined, image, ...overrides })
}

/** A single-chat file frame. */
export function fileFrame(file: Record<string, unknown> = { url: TEST_FILE_URL, aeskey: TEST_KEY_B64 }, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return singleFrame({ msgtype: 'file', text: undefined, file, ...overrides })
}

/** A single-chat voice frame (the transcript is the text). */
export function voiceFrame(content = 'hello voice', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return singleFrame({ msgtype: 'voice', text: undefined, voice: { content }, ...overrides })
}

/** A `mixed` frame: text items and image items in the given order. */
export function mixedFrame(items: Record<string, unknown>[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return singleFrame({ msgtype: 'mixed', text: undefined, mixed: { msg_item: items }, ...overrides })
}

export function textItem(content: string): Record<string, unknown> {
  return { msgtype: 'text', text: { content } }
}

export function imageItem(url = TEST_IMAGE_URL, aeskey = TEST_KEY_B64): Record<string, unknown> {
  return { msgtype: 'image', image: { url, aeskey } }
}

export interface FakeClock extends Clock {
  /** Move time forward and let everything scheduled up to the new time run. */
  advance(ms: number): Promise<void>
  /** Number of sleeps that have not been resolved or cancelled yet. */
  pending(): number
}

interface Sleeper {
  due: number
  resolve: () => void
}

export function createClock(start = 1_000_000): FakeClock {
  let now = start
  let sleepers: Sleeper[] = []
  const clock: FakeClock = {
    now: () => now,
    sleep(ms) {
      let resolve!: () => void
      const promise = new Promise<void>((done) => {
        resolve = done
      })
      const sleeper: Sleeper = { due: now + ms, resolve }
      sleepers.push(sleeper)
      return { promise, cancel: () => (sleepers = sleepers.filter((entry) => entry !== sleeper)) }
    },
    async advance(ms) {
      now += ms
      // Sleepers may schedule more sleepers that are already due; drain them in due order.
      for (let round = 0; round < 20; round += 1) {
        const due = sleepers.filter((entry) => entry.due <= now).sort((a, b) => a.due - b.due)
        if (due.length === 0) break
        sleepers = sleepers.filter((entry) => entry.due > now)
        for (const sleeper of due) sleeper.resolve()
        await settle()
      }
    },
    pending: () => sleepers.length,
  }
  return clock
}

/** Let queued microtasks run. */
export async function settle(rounds = 6): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await Promise.resolve()
}

/** A `Response` whose body arrives in two chunks, like a real download; proves the stream is passed through unbuffered. */
export function chunkedResponse(bytes: Uint8Array, headers: Record<string, string> = {}, status = 200): Response {
  const cut = Math.ceil(bytes.length / 2)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (cut > 0) controller.enqueue(bytes.subarray(0, cut))
      if (bytes.length > cut) controller.enqueue(bytes.subarray(cut))
      controller.close()
    },
  })
  return new Response(stream, { status, headers })
}

/** A `Response` whose body starts but never ends, until the request's signal aborts: for download timeouts and `stop()`. */
export function hangingResponse(init: RequestInit | undefined): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(16))
      init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true })
      // never closes
    },
  })
  return new Response(stream, { status: 200 })
}

/** One `stage` call as the fake recorded it, with the whole stream concatenated. */
export interface StageCall {
  name: string
  chunks: Uint8Array[]
}

/** What the fake `fetch` serves for a URL: plaintext bytes (chunked), a ready `Response`, or an error to reject with. */
export type Download = Uint8Array | Response | Error
export type FakeFetch = (url: string, init?: RequestInit) => Promise<Response>

export interface Started {
  runtime: Runtime
  client: FakeClient
  /** Texts handed to `input`, in order. */
  core: string[]
  /** 每条气泡的引用文本；没有引用时 undefined。 */
  quotes: Array<string | undefined>
  /** The raw bubbles handed to `input`, and their quote bubbles. */
  bubbles: Bubble[]
  quoteBubbles: Array<Bubble | undefined>
  stageCalls: StageCall[]
  fetchCalls: Array<{ url: string; init: RequestInit | undefined }>
  uploads: UploadCall[]
  logger: FakeLogger
  clock: FakeClock
  createClientCalls: unknown[][]
}

export interface StartOptions {
  config?: Partial<WecomConfig>
  client?: FakeClientOptions
  input?: (bubble: Bubble, quote?: Bubble) => unknown
  stage?: StageFn
  fetch?: FakeFetch
  /** Plain bytes to serve per URL through the default fake `fetch`. */
  downloads?: Record<string, Download>
  downloadTimeoutMs?: number
  mediaBudgetMs?: number
  uploadTimeoutMs?: number
}

export async function startRuntime(t: TestContext, options: StartOptions = {}): Promise<Started> {
  const core: string[] = []
  const quotes: Array<string | undefined> = []
  const bubbles: Bubble[] = []
  const quoteBubbles: Array<Bubble | undefined> = []
  const stageCalls: StageCall[] = []
  const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = []
  const logger = makeLogger()
  const client = createFakeClient(options.client)
  const clock = createClock()
  const createClientCalls: unknown[][] = []
  const stage: StageFn = options.stage ?? (async (name, data) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of data) chunks.push(chunk)
    stageCalls.push({ name, chunks })
    return `/fake/inbound/${stageCalls.length}-${name}`
  })
  const fetch: FakeFetch = options.fetch ?? (async (url, init) => {
    const download = options.downloads?.[url] ?? new Error(`no fake download for ${url}`)
    if (download instanceof Error) throw download
    return download instanceof Response ? download : chunkedResponse(download)
  })
  const record = options.input ?? ((bubble: Bubble, quote?: Bubble): void => {
    bubbles.push(bubble)
    quoteBubbles.push(quote)
    core.push(bubbleToText(bubble))
    quotes.push(quote === undefined ? undefined : bubbleToText(quote))
  })
  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger,
    input: (bubble, quote) => {
      return record(bubble, quote)
    },
    stage,
    fetch: (url, init) => {
      fetchCalls.push({ url, init })
      return fetch(url, init)
    },
    createClient: async (...args: unknown[]) => {
      createClientCalls.push(args)
      return client
    },
    clock,
    downloadTimeoutMs: options.downloadTimeoutMs,
    mediaBudgetMs: options.mediaBudgetMs,
    uploadTimeoutMs: options.uploadTimeoutMs,
  })
  await runtime.start()
  t.after(() => runtime.stop())
  return {
    runtime,
    client,
    core,
    quotes,
    bubbles,
    quoteBubbles,
    stageCalls,
    fetchCalls,
    uploads: client.uploads,
    logger,
    clock,
    createClientCalls,
  }
}

export function warnMessages(logger: FakeLogger): string[] {
  return logger.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.message)
}

export function infoMessages(logger: FakeLogger): string[] {
  return logger.entries.filter((entry) => entry.level === 'info').map((entry) => entry.message)
}

/** Text of `content` of the i-th recorded markdown send. */
export function contentOf(call: SendCall): string {
  const markdown = call.body.markdown as { content: string }
  return markdown.content
}

/** The media_id of a recorded image / file send. */
export function mediaIdOf(call: SendCall): unknown {
  const type = call.body.msgtype as 'image' | 'file'
  return (call.body[type] as { media_id: unknown }).media_id
}
