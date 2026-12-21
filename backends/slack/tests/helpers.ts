// Shared Slack backend test helpers: a fake Web API, a fake WebSocket, a
// virtual clock and event builders. Nothing touches the network or the real
// timers.

import {
  SlackApiError,
  type AuthTestResult,
  type CompleteUploadParams,
  type GetUploadUrlParams,
  type PostMessageParams,
  type SlackApi,
  type UploadBytesParams,
} from '../src/api.js'
import type { Bubble, StageFn } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import type { BackendConfig } from '../src/config.js'
import { createRuntime, type Clock, type Runtime, type RuntimeLogger } from '../src/runtime.js'
import type { WebSocketLike } from '../src/socket.js'

export const BOT_USER_ID = 'UBOT0001'
export const TEAM_ID = 'T12345678'
export const WSS_URL = 'wss://slack.com/link/?ticket=ticket-1'
export const BOT_TOKEN = 'xoxb-1234567890123-abcdefghijklmn'
export const APP_TOKEN = 'xapp-1-234567890123-abcdefghijklmno'
export const USER_ID = 'U100ALICE'
export const OTHER_USER_ID = 'U200BOB'

export const HELLO = { type: 'hello', connection_info: { app_id: 'A123ABC' }, num_connections: 1 }

// ---------------------------------------------------------------------------
// Fake Web API

export type AuthAction = (call: number, signal?: AbortSignal) => Promise<AuthTestResult>
export type OpenAction = (call: number) => Promise<string>
export type SendAction = (params: PostMessageParams, call: number) => Promise<void>
export type UploadUrlAction = (params: GetUploadUrlParams, call: number) => Promise<{ uploadUrl: string; fileId: string }>
export type UploadBytesAction = (params: UploadBytesParams, call: number) => Promise<void>
export type CompleteUploadAction = (params: CompleteUploadParams, call: number) => Promise<void>
export type DownloadAction = (url: string, call: number, signal: AbortSignal) => Promise<Response>

export interface FakeApiState {
  authCalls: number
  openCalls: number
  sends: PostMessageParams[]
  uploadUrls: GetUploadUrlParams[]
  uploads: UploadBytesParams[]
  completes: CompleteUploadParams[]
  downloads: string[]
}

export const authOk: AuthAction = () => Promise.resolve({ userId: BOT_USER_ID, teamId: TEAM_ID, scopes: [] })
export const openOk: OpenAction = () => Promise.resolve(WSS_URL)
export const sendOk: SendAction = () => Promise.resolve()
export const UPLOAD_URL = 'https://files.slack.com/upload/v1/F1/ticket-1'
export const uploadOk: UploadUrlAction = () => Promise.resolve({ uploadUrl: UPLOAD_URL, fileId: 'F1' })
/** Reads the whole body (as the real endpoint does), so no stream is left dangling. */
export const uploadBytesOk: UploadBytesAction = async (params) => {
  await new Response(params.body).arrayBuffer()
}
export const completeOk: CompleteUploadAction = () => Promise.resolve()
export const downloadOk: DownloadAction = () => Promise.resolve(byteResponse(new Uint8Array([1, 2]), new Uint8Array([3])))

/** A response whose body arrives as the given chunks: the runtime must hand the stream through, not buffer it. */
export function byteResponse(...chunks: Uint8Array[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

export function rateLimited(retryAfterMs = 1_000): Promise<never> {
  return Promise.reject(new SlackApiError('ratelimited', 'slack chat.postMessage rate limited', { status: 429, retryAfterMs }))
}

export function apiError(status: number | undefined, code: string): Promise<never> {
  return Promise.reject(new SlackApiError(code, `slack chat.postMessage failed (HTTP ${status ?? 'network'}): ${code}`, { status }))
}

export function networkError(): Promise<never> {
  return Promise.reject(new SlackApiError('network', 'slack chat.postMessage network request failed'))
}

/** Never settles and ignores the abort signal: the worst-case platform. */
export function hang(): Promise<never> {
  return new Promise<never>(() => {})
}

/** Settles only when the request is aborted. */
export function hangUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => {
      reject(new SlackApiError('aborted', 'slack chat.postMessage request aborted'))
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface FakeApiOptions {
  auth?: AuthAction
  open?: OpenAction
  send?: SendAction
  uploadUrl?: UploadUrlAction
  uploadBytes?: UploadBytesAction
  complete?: CompleteUploadAction
  download?: DownloadAction
}

export function createFakeApi(options: FakeApiOptions = {}): { api: SlackApi; state: FakeApiState } {
  const state: FakeApiState = { authCalls: 0, openCalls: 0, sends: [], uploadUrls: [], uploads: [], completes: [], downloads: [] }
  const api: SlackApi = {
    async authTest(request) {
      state.authCalls += 1
      return (options.auth ?? authOk)(state.authCalls, request?.signal)
    },
    async openConnection() {
      state.openCalls += 1
      return (options.open ?? openOk)(state.openCalls)
    },
    async postMessage(params) {
      state.sends.push(params)
      await (options.send ?? sendOk)(params, state.sends.length)
    },
    async getUploadUrl(params) {
      state.uploadUrls.push(params)
      return (options.uploadUrl ?? uploadOk)(params, state.uploadUrls.length)
    },
    async uploadBytes(params) {
      state.uploads.push(params)
      await (options.uploadBytes ?? uploadBytesOk)(params, state.uploads.length)
    },
    async completeUpload(params) {
      state.completes.push(params)
      await (options.complete ?? completeOk)(params, state.completes.length)
    },
    async openDownload(url, signal) {
      state.downloads.push(url)
      return (options.download ?? downloadOk)(url, state.downloads.length, signal)
    },
  }
  return { api, state }
}

// ---------------------------------------------------------------------------
// Fake WebSocket

type Listener = (event: unknown) => void

/** A Socket Mode connection the test drives: push frames, close from either side. */
export class FakeSocket implements WebSocketLike {
  readyState = 1
  readonly sent: string[] = []
  readonly closeCalls: { code: number | undefined; reason: string | undefined }[] = []
  private readonly listeners = new Map<string, Listener[]>()

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    if (this.readyState >= 2) return
    this.closeCalls.push({ code, reason })
    this.readyState = 3
    // Like a real socket, the close event arrives on a later tick.
    queueMicrotask(() => this.emit('close', { code: code ?? 1005, reason: reason ?? '' }))
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  /** Push a server frame. */
  frame(packet: unknown): void {
    this.emit('message', { data: typeof packet === 'string' ? packet : JSON.stringify(packet) })
  }

  /** The server closes the connection (no disconnect frame). */
  serverClose(code = 1006, reason = ''): void {
    if (this.readyState >= 2) return
    this.readyState = 3
    queueMicrotask(() => this.emit('close', { code, reason }))
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

export function createFakeWebSocket(): { sockets: FakeSocket[]; createWebSocket: (url: string) => WebSocketLike } {
  const sockets: FakeSocket[] = []
  const createWebSocket = (url: string): WebSocketLike => {
    const socket = new FakeSocket(url)
    sockets.push(socket)
    return socket
  }
  return { sockets, createWebSocket }
}

// ---------------------------------------------------------------------------
// Virtual clock

export interface FakeClock extends Clock {
  /** Move time forward and let everything scheduled up to the new time run. */
  advance(ms: number): Promise<void>
  /** Number of sleeps that have not resolved yet. */
  pending(): number
  /** Milliseconds until the nearest pending sleep is due (Infinity when none is pending). */
  nextDelay(): number
}

interface Sleeper {
  due: number
  resolve: () => void
  abort: (() => void) | null
}

export function createClock(start = 1_000_000): FakeClock {
  let now = start
  let sleepers: Sleeper[] = []
  const clock: FakeClock = {
    now: () => now,
    sleep(ms, signal) {
      return new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve()
          return
        }
        const sleeper: Sleeper = { due: now + ms, resolve, abort: null }
        sleeper.abort = () => {
          sleepers = sleepers.filter((entry) => entry !== sleeper)
          resolve()
        }
        sleepers.push(sleeper)
        signal?.addEventListener('abort', sleeper.abort, { once: true })
      })
    },
    async advance(ms) {
      now += ms
      for (const sleeper of sleepers.filter((entry) => entry.due <= now)) sleeper.abort?.()
      await settle()
    },
    pending: () => sleepers.length,
    nextDelay: () => (sleepers.length === 0 ? Infinity : Math.max(0, Math.min(...sleepers.map((entry) => entry.due)) - now)),
  }
  return clock
}

/** Let queued microtasks and immediates run. */
export async function settle(rounds = 6): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

// ---------------------------------------------------------------------------
// Logging, config and events

export interface LogEntry {
  level: 'info' | 'warn'
  message: string
}

export function silentLogger(): RuntimeLogger & { entries: LogEntry[]; warns(): string[]; infos(): string[] } {
  const entries: LogEntry[] = []
  const push = (level: LogEntry['level']) => (message: string) => {
    entries.push({ level, message })
  }
  return {
    entries,
    info: push('info'),
    warn: push('warn'),
    warns: () => entries.filter((entry) => entry.level === 'warn').map((entry) => entry.message),
    infos: () => entries.filter((entry) => entry.level === 'info').map((entry) => entry.message),
  }
}

export function baseConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return { botToken: BOT_TOKEN, appToken: APP_TOKEN, allowedUsers: [], markdown: false, ...overrides }
}

let eventCounter = 0

/** A Socket Mode envelope wrapping an event_callback payload. */
export function envelope(payload: Record<string, unknown>, envelopeId?: string): Record<string, unknown> {
  eventCounter += 1
  return { envelope_id: envelopeId ?? `env-${eventCounter}`, type: 'events_api', accepts_response_payload: false, payload }
}

interface EventOptions {
  eventId?: string
  channel?: string
  user?: string
  ts?: string
  threadTs?: string | null
  text?: string | null
  event?: Record<string, unknown>
}

/** event_callback payload for a DM message. */
export function dm(options: EventOptions = {}): Record<string, unknown> {
  const { eventId, channel = 'D100DM', user = USER_ID, ts = '1000.000100', threadTs = null, text = 'hello', event = {} } = options
  eventCounter += 1
  return {
    type: 'event_callback',
    event_id: eventId ?? `Ev${eventCounter}`,
    event: {
      type: 'message',
      channel,
      channel_type: 'im',
      user,
      ...(text === null ? {} : { text }),
      ts,
      ...(threadTs === null ? {} : { thread_ts: threadTs }),
      ...event,
    },
  }
}

/** event_callback payload for an app_mention in a channel. */
export function mention(options: EventOptions = {}): Record<string, unknown> {
  const { channel = 'C100CHAN', user = USER_ID, ts = '1000.000200', text, event = {} } = options
  return dm({
    ...options,
    channel,
    user,
    ts,
    text: text ?? `<@${BOT_USER_ID}> hello`,
    event: { type: 'app_mention', channel_type: 'channel', ...event },
  })
}

export const PNG_DOWNLOAD_URL = 'https://files.slack.com/files-pri/T1-F1/download/a.png'

/** A file object as Slack sends it in event.files (research §9.2): a hosted PNG unless overridden. */
export function file(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'F1',
    name: 'a.png',
    mimetype: 'image/png',
    size: 3,
    mode: 'hosted',
    is_external: false,
    filetype: 'png',
    url_private: 'https://files.slack.com/files-pri/T1-F1/a.png',
    url_private_download: PNG_DOWNLOAD_URL,
    ...overrides,
  }
}

/**
 * A download that never answers until its signal aborts, like a stuck
 * transfer. The ref'd timer only keeps the event loop alive while it waits:
 * the runtime's own timeout signal is unref'd and would let a test process exit early.
 */
export function hangUntilAbortedResponse(signal: AbortSignal): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 60_000)
    signal.addEventListener('abort', () => {
      clearTimeout(keepAlive)
      reject(new SlackApiError('aborted', 'slack download request aborted'))
    }, { once: true })
  })
}

// ---------------------------------------------------------------------------
// Fixture

/** What the fake stage received: the name and the stream's chunks, as given (nothing is buffered by the runtime). */
export interface StageCall {
  name: string
  chunks: Uint8Array[]
}

export interface Fixture {
  runtime: Runtime
  state: FakeApiState
  sockets: FakeSocket[]
  clock: FakeClock
  logger: ReturnType<typeof silentLogger>
  /** Every bubble input received, as text (media as placeholders). */
  inputs: string[]
  /** The same bubbles, raw. */
  bubbles: Bubble[]
  stageCalls: StageCall[]
  /** Resolves once input has been called once more; only await it for a message that will be accepted. */
  nextInput(): Promise<void>
}

export function makeFixture(options: {
  config?: Partial<BackendConfig>
  api?: { api: SlackApi; state: FakeApiState }
  apiOptions?: Parameters<typeof createFakeApi>[0]
  clock?: FakeClock
  logger?: ReturnType<typeof silentLogger>
  input?: (bubble: Bubble, quote?: Bubble) => unknown
  /** The core's staging; the default collects `{ name, chunks }` into `stageCalls` and returns `/fake/inbound/<n>-<name>`. */
  stage?: StageFn
  createWebSocket?: (url: string) => WebSocketLike
  reconnectDelaysMs?: readonly number[]
  helloTimeoutMs?: number
  downloadTimeoutMs?: number
  uploadTimeoutMs?: number
  mediaBudgetMs?: number
} = {}): Fixture {
  const inputs: string[] = []
  const bubbles: Bubble[] = []
  const stageCalls: StageCall[] = []
  const waiters: Array<() => void> = []
  const fakeApi = options.api ?? createFakeApi(options.apiOptions)
  const clock = options.clock ?? createClock()
  const logger = options.logger ?? silentLogger()
  const sockets = createFakeWebSocket()
  const stage: StageFn = options.stage ?? (async (name, data) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of data) chunks.push(chunk)
    stageCalls.push({ name, chunks })
    return `/fake/inbound/${stageCalls.length}-${name}`
  })
  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger,
    input: (bubble: Bubble, quote?: Bubble) => {
      inputs.push(bubbleToText(bubble))
      bubbles.push(bubble)
      waiters.shift()?.()
      return options.input?.(bubble, quote)
    },
    stage,
    api: fakeApi.api,
    createWebSocket: options.createWebSocket ?? sockets.createWebSocket,
    clock,
    reconnectDelaysMs: options.reconnectDelaysMs ?? [5, 10],
    helloTimeoutMs: options.helloTimeoutMs ?? 1_000,
    downloadTimeoutMs: options.downloadTimeoutMs,
    uploadTimeoutMs: options.uploadTimeoutMs,
    mediaBudgetMs: options.mediaBudgetMs,
  })
  return {
    runtime,
    state: fakeApi.state,
    sockets: sockets.sockets,
    clock,
    logger,
    inputs,
    bubbles,
    stageCalls,
    nextInput: () => new Promise<void>((resolve) => {
      waiters.push(resolve)
    }),
  }
}

/** The subset of the node:test context the fixtures need. */
export interface TestHooks {
  after(fn: () => unknown): unknown
}

/** Start the runtime and complete the Socket Mode handshake (hello). */
export async function startFixture(t: TestHooks, options: Parameters<typeof makeFixture>[0] = {}): Promise<Fixture> {
  const fixture = makeFixture(options)
  await fixture.runtime.start()
  await settle()
  fixture.sockets[0]?.frame(HELLO)
  await settle()
  t.after(() => fixture.runtime.stop())
  return fixture
}
