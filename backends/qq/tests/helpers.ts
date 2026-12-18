// Shared QQ backend test helpers. Every test injects a fake bot and never
// touches the network or the real SDK.

import type { TestContext } from 'node:test'

import type { QqConfig } from '../src/config.js'
import type { QqMessage } from '../src/inbound.js'
import type { QqBot, QqBotEvent, QqLogger, QqTarget } from '../src/platform.js'
import { createRuntime, type Runtime } from '../src/runtime.js'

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

export interface SendCall {
  api: 'text' | 'markdown'
  target: QqTarget
  content: string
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
    sendText: (target, content) => Promise.resolve(bot.respond(record(bot, 'text', target, content), bot.sends.length)),
    sendMarkdown: (target, content) => Promise.resolve(bot.respond(record(bot, 'markdown', target, content), bot.sends.length)),
  }
  return bot
}

function record(bot: FakeBot, api: 'text' | 'markdown', target: QqTarget, content: string): SendCall {
  const call = { api, target: { ...target }, content }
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

export function emitMessage(bot: FakeBot, msg: QqMessage): void {
  emit(bot, 'message', {}, msg)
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

export interface Started {
  runtime: Runtime
  bot: FakeBot
  core: string[]
  logger: FakeLogger
  createBotCalls: unknown[][]
}

export async function startRuntime(
  t: TestContext,
  options: { config?: Partial<QqConfig>; bot?: FakeBotOptions; input?: (text: string) => unknown; restartDelayMs?: number } = {},
): Promise<Started> {
  const core: string[] = []
  const logger = makeLogger()
  const bot = createFakeBot(options.bot)
  const createBotCalls: unknown[][] = []
  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger,
    input: options.input ?? ((text) => core.push(text)),
    createBot: async (...args: unknown[]) => {
      createBotCalls.push(args)
      return bot
    },
    restartDelayMs: options.restartDelayMs,
  })
  await runtime.start()
  t.after(() => runtime.stop())
  return { runtime, bot, core, logger, createBotCalls }
}

export async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}
