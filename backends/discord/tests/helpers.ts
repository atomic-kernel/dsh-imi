// Shared Discord backend test helpers. Every test injects a fake REST api, a
// fake Gateway (or a fake WebSocket) and a fake clock; nothing touches the
// network or the real platform.

import type { Bubble, StageFn } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import type { UploadFile } from '../../shared/src/multipart.js'
import type { DiscordApi, DiscordUser } from '../src/api.js'
import type { BackendConfig } from '../src/config.js'
import type { Gateway, GatewayHandlers, GatewayTimers, WebSocketLike } from '../src/gateway.js'
import type { DiscordMessage } from '../src/inbound.js'
import type { Logger } from '../src/log.js'
import { createRuntime, type Clock, type FetchLike, type Runtime } from '../src/runtime.js'

export const BOT_ID = '900000000000000001'
export const BOT_NAME = 'dsh_test_bot'
export const USER_ID = '100000000000000002'
export const OTHER_USER_ID = '100000000000000003'
export const TOKEN = 'TESTTOKEN_abcdefghijklmnopqrstuvwxyz.0123456789.ABCDEFGHIJKLMNOPQRSTUVWXYZ'

export const BOT: DiscordUser = Object.freeze({ id: BOT_ID, username: BOT_NAME, bot: true })

export interface SendCall {
  channelId: string
  content: string
  signal: AbortSignal | undefined
  timeoutMs: number | undefined
}

/** What the fake createMessage does for one call. */
export type SendAction = (call: SendCall, index: number) => Promise<void>

export function ok(): Promise<void> {
  return Promise.resolve()
}

/** An error shaped like the client's DiscordApiError. */
export function apiError(status: number | undefined, extra: { retryAfterMs?: number; code?: number } = {}, message?: string): Error {
  return Object.assign(new Error(message ?? `discord createMessage failed (HTTP ${status})`), {
    name: 'DiscordApiError',
    ...(status === undefined ? {} : { status }),
    ...extra,
  })
}

export function fail(status: number, extra: { retryAfterMs?: number; code?: number } = {}): Promise<never> {
  return Promise.reject(apiError(status, extra))
}

export function rateLimited(retryAfterMs: number): Promise<never> {
  return Promise.reject(apiError(429, { retryAfterMs }, 'discord createMessage failed (HTTP 429)'))
}

export function networkError(): Promise<never> {
  return Promise.reject(apiError(undefined, {}, 'discord createMessage network request failed'))
}

/** Never settles and ignores the abort signal: the worst-case platform. */
export function hang(): Promise<never> {
  return new Promise<never>(() => {})
}

/** Settles only when the request is aborted. */
export function hangUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(apiError(undefined, {}, 'discord createMessage aborted'))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface MediaCall {
  channelId: string
  file: UploadFile
  signal: AbortSignal | undefined
  timeoutMs: number | undefined
}

/** What the fake createMessageWithFile does for one call. */
export type MediaAction = (call: MediaCall, index: number) => Promise<void>

export interface FakeApi {
  api: DiscordApi
  state: { getMeCalls: number; sendCalls: SendCall[]; mediaCalls: MediaCall[] }
}

export function createFakeApi(options: {
  /** Defaults to a bot account. */
  getMe?: (call: number) => Promise<DiscordUser>
  send?: SendAction
  /** Defaults to ok(); scripts may drain `call.file.open()` to count bytes and opens. */
  media?: MediaAction
} = {}): FakeApi {
  const state: FakeApi['state'] = { getMeCalls: 0, sendCalls: [], mediaCalls: [] }
  const api: DiscordApi = {
    async getMe() {
      state.getMeCalls += 1
      return options.getMe ? options.getMe(state.getMeCalls) : Promise.resolve(BOT)
    },
    async createMessage(params) {
      const call: SendCall = Object.freeze({
        channelId: params.channelId,
        content: params.content,
        signal: params.signal,
        timeoutMs: params.timeoutMs,
      })
      state.sendCalls.push(call)
      return (options.send ?? ok)(call, state.sendCalls.length - 1)
    },
    async createMessageWithFile(params) {
      const call: MediaCall = Object.freeze({
        channelId: params.channelId,
        file: params.file,
        signal: params.signal,
        timeoutMs: params.timeoutMs,
      })
      state.mediaCalls.push(call)
      return (options.media ?? ok)(call, state.mediaCalls.length - 1)
    },
  }
  return { api, state }
}

export interface FakeGateway {
  gateway: Gateway
  state: { started: boolean; stopped: number; handlers: GatewayHandlers | null }
  /** Deliver READY to the runtime. */
  ready(user?: Partial<DiscordUser>): void
  /** Deliver a MESSAGE_CREATE payload to the runtime. */
  message(payload: DiscordMessage): void
}

export function createFakeGateway(): FakeGateway {
  const state: FakeGateway['state'] = { started: false, stopped: 0, handlers: null }
  const gateway: Gateway = {
    start() {
      state.started = true
    },
    stop() {
      state.stopped += 1
    },
    setHandlers(handlers) {
      state.handlers = handlers
    },
  }
  return {
    gateway,
    state,
    ready(user = BOT) {
      state.handlers?.onReady(user as Record<string, unknown>)
    },
    message(payload) {
      state.handlers?.onMessage(payload)
    },
  }
}

export interface FakeClock extends Clock {
  /** Move time forward and let everything scheduled up to the new time run. */
  advance(ms: number): Promise<void>
  /** Number of sleeps that have not resolved yet. */
  pending(): number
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
  }
  return clock
}

/** Let queued microtasks and immediates run. */
export async function settle(rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** Keep yielding until `condition` holds (real I/O under a fake clock needs more than settle()); fails loudly after ~1000 rounds. */
export async function waitFor(condition: () => boolean): Promise<void> {
  // Wall-clock bound, not a turn count: under a loaded machine the fs thread pool can take many turns.
  const deadline = Date.now() + 5_000
  for (; !condition(); ) {
    if (Date.now() > deadline) throw new Error('waitFor: condition never became true')
    await settle(1)
  }
}

/** The Gateway's timers under test control: nothing fires until `advance`. */
export interface FakeTimers extends GatewayTimers {
  /** Move time forward, firing every timer that comes due, in order. */
  advance(ms: number): Promise<void>
  /** Number of timers that have not fired yet. */
  pending(): number
  now(): number
}

interface ScheduledTimer {
  due: number
  callback: () => void
}

export function createTimers(): FakeTimers {
  let now = 0
  let scheduled: ScheduledTimer[] = []
  const timers: FakeTimers = {
    setTimeout(callback, ms) {
      const entry: ScheduledTimer = { due: now + ms, callback }
      scheduled.push(entry)
      return entry
    },
    clearTimeout(handle) {
      scheduled = scheduled.filter((entry) => entry !== handle)
    },
    async advance(ms) {
      const target = now + ms
      for (;;) {
        scheduled.sort((a, b) => a.due - b.due)
        const next = scheduled[0]
        if (next === undefined || next.due > target) break
        scheduled.shift()
        now = next.due
        next.callback()
      }
      now = target
      await settle()
    },
    pending: () => scheduled.length,
    now: () => now,
  }
  return timers
}

export interface LogEntry {
  level: 'info' | 'warn'
  message: string
}

export function silentLogger(): Logger & { entries: LogEntry[]; warns(): string[]; infos(): string[] } {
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
  return { token: TOKEN, allowedUsers: [], ...overrides }
}

export interface StageCall {
  name: string
  chunks: Uint8Array[]
}

export interface FetchCall {
  url: string
  init: RequestInit | undefined
}

/** What the default fake fetch serves for a URL: bytes (streamed in two chunks), a Response, or an error to throw. */
export type Download = Uint8Array | Response | Error

/** Serves `downloads` by URL; an unknown URL is a 404. Records every request. */
export function createFakeFetch(downloads: Record<string, Download>, calls: FetchCall[]): FetchLike {
  return async (url, init) => {
    calls.push({ url, init })
    const found = downloads[url]
    if (found instanceof Error) throw found
    if (found instanceof Response) return found
    if (found === undefined) return new Response('not found', { status: 404 })
    const half = Math.ceil(found.byteLength / 2)
    // Two chunks: the stream must reach stage as it comes, not buffered whole.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(found.slice(0, half))
        controller.enqueue(found.slice(half))
        controller.close()
      },
    })
    return new Response(body, { status: 200 })
  }
}

/** Collects the chunks of every staged stream; the returned path is `/fake/inbound/<n>-<name>`. */
export function createFakeStage(calls: StageCall[]): StageFn {
  return async (name, data) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of data) chunks.push(chunk)
    calls.push({ name, chunks })
    return `/fake/inbound/${calls.length}-${name}`
  }
}

export interface Fixture {
  runtime: Runtime
  api: FakeApi
  gateway: FakeGateway
  clock: FakeClock
  logger: ReturnType<typeof silentLogger>
  /** Every bubble handed to input, raw. */
  bubbles: Bubble[]
  /** The quote bubble of each input; undefined when there was none. */
  quoteBubbles: Array<Bubble | undefined>
  /** The text form of `bubbles` (media as placeholders). */
  inputs: string[]
  /** The text form of `quoteBubbles`; undefined when there was no quote. */
  quotes: Array<string | undefined>
  stageCalls: StageCall[]
  fetchCalls: FetchCall[]
}

export function makeFixture(options: {
  config?: Partial<BackendConfig>
  apiOptions?: Parameters<typeof createFakeApi>[0]
  clock?: FakeClock
  logger?: ReturnType<typeof silentLogger>
  input?: (bubble: Bubble, quote?: Bubble) => unknown
  /** Replaces the recording fake stage. */
  stage?: StageFn
  /** Replaces the fake fetch that serves `downloads`. */
  fetch?: FetchLike
  downloads?: Record<string, Download>
  downloadTimeoutMs?: number
} = {}): Fixture {
  const bubbles: Bubble[] = []
  const quoteBubbles: Array<Bubble | undefined> = []
  const stageCalls: StageCall[] = []
  const fetchCalls: FetchCall[] = []
  const recordFetch = (impl: FetchLike): FetchLike => async (url, init) => {
    fetchCalls.push({ url, init })
    return impl(url, init)
  }
  const api = createFakeApi(options.apiOptions)
  const gateway = createFakeGateway()
  const clock = options.clock ?? createClock()
  const logger = options.logger ?? silentLogger()
  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger,
    input: (bubble: Bubble, quote?: Bubble) => {
      bubbles.push(bubble)
      quoteBubbles.push(quote)
      options.input?.(bubble, quote)
    },
    stage: options.stage ?? createFakeStage(stageCalls),
    api: api.api,
    gateway: gateway.gateway,
    clock,
    fetch: options.fetch === undefined ? createFakeFetch(options.downloads ?? {}, fetchCalls) : recordFetch(options.fetch),
    downloadTimeoutMs: options.downloadTimeoutMs,
  })
  return {
    runtime,
    api,
    gateway,
    clock,
    logger,
    bubbles,
    quoteBubbles,
    stageCalls,
    fetchCalls,
    get inputs(): string[] {
      return bubbles.map(bubbleToText)
    },
    get quotes(): Array<string | undefined> {
      return quoteBubbles.map((quote) => (quote === undefined ? undefined : bubbleToText(quote)))
    },
  }
}

/** The subset of the node:test context the fixtures need. */
export interface TestHooks {
  after(fn: () => unknown): unknown
}

/** A started runtime whose Gateway is READY. */
export async function startFixture(t: TestHooks, options: Parameters<typeof makeFixture>[0] = {}): Promise<Fixture> {
  const fixture = makeFixture(options)
  await fixture.runtime.start()
  fixture.gateway.ready()
  t.after(() => fixture.runtime.stop())
  return fixture
}

/** A DM channel id; each user gets their own. */
export function dmChannel(userId = USER_ID): string {
  return `dm-${userId}`
}

export function dmMessage({
  id = 'm1',
  channelId = dmChannel(),
  userId = USER_ID,
  content = 'hello',
  message = {},
}: {
  id?: string
  channelId?: string
  userId?: string
  content?: string
  message?: Partial<DiscordMessage>
} = {}): DiscordMessage {
  return { id, channel_id: channelId, author: { id: userId }, content, type: 0, ...message }
}

export function guildMessage({
  id = 'g1',
  channelId = 'guild-channel',
  userId = USER_ID,
  content = `<@${BOT_ID}> hello`,
  mentions = [{ id: BOT_ID }],
  message = {},
}: {
  id?: string
  channelId?: string
  userId?: string
  content?: string
  mentions?: unknown[]
  message?: Partial<DiscordMessage>
} = {}): DiscordMessage {
  return { id, channel_id: channelId, guild_id: '600', author: { id: userId }, content, mentions, type: 0, ...message }
}

/** The signed CDN URL shape of an attachment (research §9.2). */
export const CDN_URL = 'https://cdn.discordapp.com/attachments/1/2/x.png'

/** One `attachments[]` entry: a small PNG by default; any field is overridden by `entry`. */
export function attachment(entry: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'a1', url: CDN_URL, filename: 'x.png', content_type: 'image/png', size: 3, ...entry }
}

export function replyMessage({
  id = 'r1',
  channelId = dmChannel(),
  userId = USER_ID,
  content = 'answer',
  quoted = 'question',
  referenced,
  message = {},
}: {
  id?: string
  channelId?: string
  userId?: string
  content?: string
  quoted?: string
  /** Overrides the whole referenced_message field (e.g. null to mean "deleted"). */
  referenced?: unknown
  message?: Partial<DiscordMessage>
} = {}): DiscordMessage {
  return dmMessage({
    id,
    channelId,
    userId,
    content,
    message: {
      type: 19,
      message_reference: { message_id: 'q1', channel_id: channelId },
      referenced_message: referenced === undefined ? { id: 'q1', channel_id: channelId, author: { id: OTHER_USER_ID }, content: quoted } : referenced,
      ...message,
    },
  })
}

/** A stand-in for the Gateway WebSocket: records what the client sends and lets the test play the server. */
export class FakeSocket implements WebSocketLike {
  readonly url: string
  /** Frames sent by the client, parsed. */
  readonly sent: Record<string, unknown>[] = []
  closed: { code: number | undefined; reason: string | undefined } | null = null
  /** When true the server acknowledges every client heartbeat at once (op 11). */
  autoAck = false
  /** The close code the client used, once it closed the connection. */
  closeCode(): number | undefined {
    return this.closed?.code
  }
  private listeners: { message: Array<(event: { data: unknown }) => void>; close: Array<(event: { code: number }) => void>; error: Array<() => void> } = {
    message: [],
    close: [],
    error: [],
  }

  constructor(url: string) {
    this.url = url
  }

  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number }) => void): void
  addEventListener(type: 'error', listener: () => void): void
  addEventListener(type: 'message' | 'close' | 'error', listener: never): void {
    this.listeners[type].push(listener)
  }

  send(data: string): void {
    const frame = JSON.parse(data) as Record<string, unknown>
    this.sent.push(frame)
    if (this.autoAck && frame.op === 1) this.serverFrame({ op: 11, d: null })
  }

  /** Closes and delivers the close event at once, as a local close does. */
  close(code?: number, reason?: string): void {
    if (this.closed !== null) return
    this.closed = { code, reason }
    for (const listener of [...this.listeners.close]) listener({ code: code ?? 1005 })
  }

  /** The server sends a frame. */
  serverFrame(frame: Record<string, unknown>): void {
    for (const listener of [...this.listeners.message]) listener({ data: JSON.stringify(frame) })
  }

  /** The server sends a raw frame (e.g. malformed JSON). */
  serverRaw(raw: string): void {
    for (const listener of [...this.listeners.message]) listener({ data: raw })
  }

  /** The server closes the connection. */
  serverClose(code: number): void {
    for (const listener of [...this.listeners.close]) listener({ code })
  }

  serverError(): void {
    for (const listener of [...this.listeners.error]) listener()
  }

  /** The HELLO handshake step: answer with a HELLO frame. */
  hello(heartbeatIntervalMs = 60_000): void {
    this.serverFrame({ op: 10, d: { heartbeat_interval: heartbeatIntervalMs } })
  }

  /** Frames the client sent with the given opcode. */
  ops(op: number): Record<string, unknown>[] {
    return this.sent.filter((frame) => frame.op === op)
  }
}

export function createSocketFactory(): { sockets: FakeSocket[]; createWebSocket: (url: string) => WebSocketLike } {
  const sockets: FakeSocket[] = []
  return {
    sockets,
    createWebSocket(url) {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
  }
}

export const READY = (sessionId = 'session-1', resumeUrl = 'wss://resume.example'): Record<string, unknown> => ({
  op: 0,
  s: 1,
  t: 'READY',
  d: { session_id: sessionId, resume_gateway_url: resumeUrl, user: { id: BOT_ID, username: BOT_NAME, bot: true } },
})
export const RESUMED: Record<string, unknown> = { op: 0, s: 2, t: 'RESUMED', d: {} }
