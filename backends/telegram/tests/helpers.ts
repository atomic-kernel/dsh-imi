// Shared Telegram backend test helpers. Every test injects a fake Bot API and
// a fake clock; nothing touches the network or the real timers.

import type { BotApi, TelegramEntity, TelegramMessage, TelegramUpdate, TelegramUser } from '../src/api.js'
import type { BackendConfig } from '../src/config.js'
import type { Clock, RuntimeLogger } from '../src/runtime.js'
import { createRuntime, type Runtime } from '../src/runtime.js'

export const BOT_NAME = 'dsh_test_bot'

export const BOT: TelegramUser = Object.freeze({
  id: 777000,
  is_bot: true,
  username: BOT_NAME,
  first_name: 'Dsh',
})

export const TOKEN = '123456:TESTTOKEN_abcdefghijklmnopqrstuvwxyz'

export interface SendCall {
  chatId: number
  text: string
  messageThreadId: number | null
  replyToMessageId: number | null
  signal: AbortSignal | undefined
}

export interface PollCall {
  offset: number | undefined
  timeout: number
}

/** What the fake sendMessage does for one call. */
export type SendAction = (call: SendCall, index: number) => Promise<TelegramMessage>

export function ok(_call: SendCall, index: number): Promise<TelegramMessage> {
  return Promise.resolve({ message_id: index + 1, chat: { id: 0, type: 'private' } })
}

/** An error shaped like the client's BotApiError. */
export function apiError(status: number | undefined, retryAfter?: number, message = `telegram sendMessage failed (HTTP ${status})`): Error {
  return Object.assign(new Error(message), status === undefined ? {} : { status }, retryAfter === undefined ? {} : { retryAfter })
}

export function fail(status: number, retryAfter?: number): Promise<never> {
  return Promise.reject(apiError(status, retryAfter))
}

export function networkError(): Promise<never> {
  return Promise.reject(new Error('telegram sendMessage network request failed'))
}

/** Never settles and ignores the abort signal: the worst-case platform. */
export function hang(): Promise<never> {
  return new Promise<never>(() => {})
}

/** Settles only when the request is aborted. */
export function hangUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(apiError(undefined, undefined, 'telegram sendMessage request aborted'))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface FakeApi {
  api: BotApi
  state: {
    getMeCalls: number
    pollCalls: PollCall[]
    sendCalls: SendCall[]
    pollSignal: AbortSignal | undefined
  }
  /** Deliver a batch of updates to the running poll loop. */
  push(updates: TelegramUpdate | TelegramUpdate[]): void
}

export function createFakeApi(options: {
  getMe?: (call: number) => Promise<TelegramUser>
  getUpdatesError?: (call: PollCall) => Error | null
  send?: SendAction
  /** Updates already queued at startup; the bootstrap call returns the last one. */
  backlog?: TelegramUpdate[]
} = {}): FakeApi {
  const state: FakeApi['state'] = { getMeCalls: 0, pollCalls: [], sendCalls: [], pollSignal: undefined }
  const queue: TelegramUpdate[][] = []
  let waiter: {
    resolve: (batch: TelegramUpdate[]) => void
    reject: (error: Error) => void
    signal: AbortSignal | undefined
    onAbort: (() => void) | null
  } | null = null

  /** Hand a batch to the pending poll and detach it from its signal. */
  function release(entry: NonNullable<typeof waiter>, batch: TelegramUpdate[]): void {
    if (waiter === entry) waiter = null
    if (entry.onAbort !== null) entry.signal?.removeEventListener('abort', entry.onAbort)
    entry.resolve(batch)
  }

  const api: BotApi = {
    async getMe() {
      state.getMeCalls += 1
      return options.getMe ? options.getMe(state.getMeCalls) : Promise.resolve(BOT)
    },

    async getUpdates({ offset, timeout, signal }) {
      const call = { offset, timeout }
      state.pollCalls.push(call)
      const error = options.getUpdatesError?.(call)
      if (error) throw error
      if (offset === -1) {
        const backlog = options.backlog ?? []
        return backlog.length > 0 ? [backlog[backlog.length - 1]!] : []
      }
      if (queue.length > 0) return queue.shift()!
      return new Promise<TelegramUpdate[]>((resolve, reject) => {
        const entry: NonNullable<typeof waiter> = { resolve, reject, signal, onAbort: null }
        entry.onAbort = () => {
          if (waiter === entry) waiter = null
          reject(apiError(undefined, undefined, 'telegram getUpdates request aborted'))
        }
        waiter = entry
        state.pollSignal = signal
        signal?.addEventListener('abort', entry.onAbort, { once: true })
      })
    },

    async sendMessage(params) {
      const call: SendCall = Object.freeze({
        chatId: params.chatId,
        text: params.text,
        messageThreadId: params.messageThreadId ?? null,
        replyToMessageId: params.replyToMessageId ?? null,
        signal: params.signal,
      })
      state.sendCalls.push(call)
      return (options.send ?? ok)(call, state.sendCalls.length - 1)
    },
  }

  return {
    api,
    state,
    push(updates) {
      const batch = Array.isArray(updates) ? updates : [updates]
      if (waiter !== null) release(waiter, batch)
      else queue.push(batch)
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
  return { token: TOKEN, allowedUsers: [], outboundQuote: 'none', ...overrides }
}

export interface Fixture {
  runtime: Runtime
  api: FakeApi
  clock: FakeClock
  logger: ReturnType<typeof silentLogger>
  inputs: string[]
}

export function makeFixture(options: {
  config?: Partial<BackendConfig>
  api?: FakeApi
  apiOptions?: Parameters<typeof createFakeApi>[0]
  clock?: FakeClock
  logger?: ReturnType<typeof silentLogger>
  input?: (text: string) => unknown
} = {}): Fixture {
  const inputs: string[] = []
  const api = options.api ?? createFakeApi(options.apiOptions)
  const clock = options.clock ?? createClock()
  const logger = options.logger ?? silentLogger()
  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger,
    input: options.input ?? ((text: string) => {
      inputs.push(text)
    }),
    api: api.api,
    clock,
  })
  return { runtime, api, clock, logger, inputs }
}

/** The subset of the node:test context the fixtures need. */
export interface TestHooks {
  after(fn: () => unknown): unknown
}

export async function startFixture(t: TestHooks, options: Parameters<typeof makeFixture>[0] = {}): Promise<Fixture> {
  const fixture = makeFixture(options)
  await fixture.runtime.start()
  await settle()
  t.after(() => fixture.runtime.stop())
  return fixture
}

export function mentionEntity(text: string, username = BOT.username): TelegramEntity {
  const token = `@${username}`
  const offset = text.toLowerCase().indexOf(token.toLowerCase())
  if (offset === -1) throw new Error(`mentionEntity: "${token}" not found in "${text}"`)
  return { type: 'mention', offset, length: token.length }
}

/** Entity covering the whole text, e.g. a bot command. */
export function commandEntity(text: string): TelegramEntity {
  return { type: 'bot_command', offset: 0, length: text.length }
}

export function textMentionEntity(text: string, name: string, user: TelegramUser): TelegramEntity {
  const offset = text.indexOf(name)
  if (offset === -1) throw new Error(`textMentionEntity: "${name}" not found in "${text}"`)
  return { type: 'text_mention', offset, length: name.length, user }
}

export function privateUpdate({
  updateId = 1,
  messageId = updateId,
  chatId = 500,
  fromId = 1001,
  text = 'hello',
  entities,
  message = {},
}: {
  updateId?: number
  messageId?: number
  chatId?: number
  fromId?: number
  text?: string | null
  entities?: TelegramEntity[] | null
  message?: Partial<TelegramMessage>
} = {}): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: fromId, is_bot: false, first_name: 'User' },
      ...(text === null ? {} : { text }),
      ...(entities === undefined || entities === null ? {} : { entities }),
      ...message,
    },
  }
}

export function groupUpdate({
  updateId = 2,
  messageId = updateId,
  chatId = -100500,
  chatType = 'supergroup',
  fromId = 2001,
  text = `@${BOT.username} hi`,
  entities,
  message = {},
}: {
  updateId?: number
  messageId?: number
  chatId?: number
  chatType?: string
  fromId?: number
  text?: string | null
  entities?: TelegramEntity[] | null
  message?: Partial<TelegramMessage>
} = {}): TelegramUpdate {
  const chosenText = message.text ?? text
  const chosenEntities = message.entities ?? entities
    ?? (typeof chosenText === 'string' && chosenText.toLowerCase().includes(`@${BOT.username}`.toLowerCase())
      ? [mentionEntity(chosenText)]
      : [])
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: 0,
      chat: { id: chatId, type: chatType },
      from: { id: fromId, is_bot: false, first_name: 'Group User' },
      ...(chosenText === null ? {} : { text: chosenText }),
      entities: chosenEntities,
      ...message,
    },
  }
}
