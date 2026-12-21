// Shared QQ backend test helpers. Every test injects a fake bot, a fake
// `stage` and a fake `fetch`; nothing touches the network, the real SDK or the
// disk (the outbound-upload tests only read this file).

import type { Bubble, StageFn } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import type { TestContext } from 'node:test'

import type { QqConfig } from '../src/config.js'
import type { QqMessage } from '../src/inbound.js'
import type { QqBot, QqBotEvent, QqLogger, QqTarget } from '../src/platform.js'
import { createRuntime, type FetchLike, type Runtime } from '../src/runtime.js'

export type Level = 'info' | 'warn'
export interface LogEntry {
  level: Level
  message: string
}

export type FakeLogger = QqLogger & { entries: LogEntry[] }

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

/** Short timeouts keep the timeout tests fast; the defaults are for production. */
export function baseConfig(overrides: Partial<QqConfig> = {}): QqConfig {
  return {
    appId: 'app-1',
    appSecret: 'test-secret',
    allowedUsers: [],
    sendTimeoutMs: 30,
    markdown: false,
    ...overrides,
  }
}

/** One call the runtime made to the bot: text / markdown message, upload (content = local path) or media message (fileInfo). */
export interface SendCall {
  api: 'text' | 'markdown' | 'upload' | 'media'
  target: QqTarget
  content: string
  fileType?: 1 | 4
  fileName?: string
  fileInfo?: string
  /** The between-chunks hook of an upload, as the SDK would call it after every chunk. */
  onProgress?: () => void
}

/** Decides what a fake send returns: a value, a rejected promise, or a promise that never settles. */
export type Responder = (call: SendCall, index: number) => unknown

export interface FakeBot extends QqBot {
  handlers: Map<string, (...args: unknown[]) => void>
  sends: SendCall[]
  respond: Responder
  state: { startCalls: number; stopped: boolean; signal?: AbortSignal }
}

export interface FakeBotOptions {
  respond?: Responder
  /** Lets a test settle `start()`; by default it resolves when the signal is aborted, like the SDK. */
  onStart?: (settle: { resolve: () => void; reject: (error: unknown) => void }, signal: AbortSignal | undefined, call: number) => void
}

export function createFakeBot(options: FakeBotOptions = {}): FakeBot {
  const bot: FakeBot = {
    handlers: new Map(),
    sends: [],
    respond: options.respond ?? (() => ({ id: 'sent' })),
    state: { startCalls: 0, stopped: false },
    on(event, handler) {
      bot.handlers.set(event, handler as (...args: unknown[]) => void)
      return bot
    },
    start(signal) {
      bot.state.startCalls += 1
      bot.state.signal = signal
      return new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => resolve(), { once: true })
        options.onStart?.({ resolve, reject }, signal, bot.state.startCalls)
      })
    },
    stop() {
      bot.state.stopped = true
    },
    sendText: (target, content) => Promise.resolve(bot.respond(record(bot, { api: 'text', target: { ...target }, content }), bot.sends.length)),
    sendMarkdown: (target, content) => Promise.resolve(bot.respond(record(bot, { api: 'markdown', target: { ...target }, content }), bot.sends.length)),
    uploadMedia: async (target, fileType, localPath, fileName, onProgress) => {
      const call = record(bot, { api: 'upload', target: { scope: target.scope, targetId: target.targetId }, content: localPath, fileType, fileName, onProgress })
      await bot.respond(call, bot.sends.length)
      return { fileInfo: 'file_fake', ttl: 300 }
    },
    sendMedia: (target, fileInfo) => Promise.resolve(bot.respond(record(bot, { api: 'media', target: { ...target }, content: '', fileInfo }), bot.sends.length)),
  }
  return bot
}

function record(bot: FakeBot, call: SendCall): SendCall {
  bot.sends.push(call)
  return call
}

/** An error shaped like the SDK's `ApiError` for a platform business code. */
export function apiError(code: number, message = `API Error: rejected (${code})`): Error {
  return Object.assign(new Error(message), { bizCode: code })
}

export function emit(bot: FakeBot, event: QqBotEvent, ...args: unknown[]): void {
  const handler = bot.handlers.get(event)
  if (!handler) throw new Error(`fake bot has no handler for "${event}"`)
  handler(...args)
}

/** Lets every microtask of the runtime's inbound chain run; the fake fetch and stage settle on microtasks only. */
export function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Pushes one message through the `message` handler and waits until the inbound chain dealt with it. */
export async function emitMessage(bot: FakeBot, msg: QqMessage): Promise<void> {
  emit(bot, 'message', {}, msg)
  await drain()
}

export function c2c(overrides: Partial<QqMessage> = {}): QqMessage {
  return {
    kind: 'c2c',
    rawEventType: 'C2C_MESSAGE_CREATE',
    author: { id: 'user-1', isBot: false },
    messageId: 'm-1',
    content: 'hello',
    ...overrides,
  }
}

export function group(overrides: Partial<QqMessage> = {}): QqMessage {
  return {
    kind: 'group',
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    author: { id: 'user-1', isBot: false },
    messageId: 'gm-1',
    groupOpenid: 'group-1',
    content: ' /今日天气 上海',
    ...overrides,
  }
}

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const IMAGE_URL = 'https://download.test/a.png'
export const FILE_URL = 'https://download.test/x.pdf'

export type DownloadAnswer = Uint8Array | Response | Error

export interface StageCall {
  name: string
  chunks: Uint8Array[]
}

export interface Started {
  runtime: Runtime
  bot: FakeBot
  /** Text form of every bubble `input` received (media parts become `[图片 未发送]` / `[文件 … 未发送]`). */
  core: string[]
  /** Text form of every quote `input` received; `undefined` when there was none. */
  quotes: Array<string | undefined>
  /** The raw bubbles and quotes `input` received. */
  bubbles: Bubble[]
  quoteBubbles: Array<Bubble | undefined>
  /** Resolves once `input` is called again (create it before emitting). */
  nextInput(): Promise<void>
  logger: FakeLogger
  createBotCalls: unknown[][]
  /** What the fake `fetch` answers per URL; filled in before a message is emitted. Unknown URLs get `PNG`. */
  downloads: Record<string, DownloadAnswer>
  /** Every download request, with the signal the runtime passed (aborted by `stop()` and by the timeout). */
  fetchCalls: Array<{ url: string; signal: AbortSignal | undefined }>
  /** Every `stage` call with the chunks the download stream yielded. */
  stageCalls: StageCall[]
}

export async function startRuntime(
  t: TestContext,
  options: {
    config?: Partial<QqConfig>
    bot?: FakeBotOptions
    input?: (bubble: Bubble, quote?: Bubble) => unknown
    stage?: StageFn
    fetch?: FetchLike
    restartDelayMs?: number
    downloadTimeoutMs?: number
    uploadTimeoutMs?: number
  } = {},
): Promise<Started> {
  const core: string[] = []
  const quotes: Array<string | undefined> = []
  const bubbles: Bubble[] = []
  const quoteBubbles: Array<Bubble | undefined> = []
  const inputWaiters: Array<() => void> = []
  const logger = makeLogger()
  const bot = createFakeBot(options.bot)
  const createBotCalls: unknown[][] = []
  const downloads: Record<string, DownloadAnswer> = {}
  const fetchCalls: Started['fetchCalls'] = []
  const stageCalls: StageCall[] = []

  // Default fetch: bytes (two chunks, so a file is seen to stream through stage), a ready Response, or an error.
  const defaultFetch: FetchLike = async (url, init) => {
    fetchCalls.push({ url, signal: init?.signal ?? undefined })
    const answer = downloads[url] ?? PNG
    if (answer instanceof Error) throw answer
    if (answer instanceof Response) return answer
    const half = Math.ceil(answer.byteLength / 2)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(answer.slice(0, half))
        controller.enqueue(answer.slice(half))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
  }
  const defaultStage: StageFn = async (name, data) => {
    const call: StageCall = { name, chunks: [] }
    stageCalls.push(call)
    for await (const chunk of data) call.chunks.push(chunk)
    return `/fake/inbound/${stageCalls.length}-${name}`
  }

  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger,
    input:
      options.input ??
      ((bubble, quote) => {
        bubbles.push(bubble)
        quoteBubbles.push(quote)
        core.push(bubbleToText(bubble))
        quotes.push(quote === undefined ? undefined : bubbleToText(quote))
        for (const resolve of inputWaiters.splice(0)) resolve()
      }),
    stage: options.stage ?? defaultStage,
    fetch: options.fetch ?? defaultFetch,
    createBot: async (...args: unknown[]) => {
      createBotCalls.push(args)
      return bot
    },
    restartDelayMs: options.restartDelayMs,
    downloadTimeoutMs: options.downloadTimeoutMs,
    uploadTimeoutMs: options.uploadTimeoutMs,
  })
  await runtime.start()
  t.after(() => runtime.stop())
  return {
    runtime,
    bot,
    core,
    quotes,
    bubbles,
    quoteBubbles,
    nextInput: () => new Promise<void>((resolve) => inputWaiters.push(resolve)),
    logger,
    createBotCalls,
    downloads,
    fetchCalls,
    stageCalls,
  }
}

export async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}
