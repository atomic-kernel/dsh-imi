// Shared WeCom backend test helpers. Every test injects a fake SDK client and
// a fake clock; nothing touches the network, the real SDK or real timers.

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

/** Decides what a fake `sendMessage` returns: a value, a thrown reason, or a promise that never settles. */
export type Responder = (call: SendCall, index: number) => unknown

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
  state: { connectCalls: number; disconnectCalls: number }
}

export interface FakeClientOptions {
  respond?: Responder
}

export function createFakeClient(options: FakeClientOptions = {}): FakeClient {
  const client: FakeClient = {
    handlers: new Map(),
    sends: [],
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

export interface Started {
  runtime: Runtime
  client: FakeClient
  /** Texts handed to `input`, in order. */
  core: string[]
  logger: FakeLogger
  clock: FakeClock
  createClientCalls: unknown[][]
}

export interface StartOptions {
  config?: Partial<WecomConfig>
  client?: FakeClientOptions
  input?: (text: string) => unknown
}

export async function startRuntime(t: TestContext, options: StartOptions = {}): Promise<Started> {
  const core: string[] = []
  const logger = makeLogger()
  const client = createFakeClient(options.client)
  const clock = createClock()
  const createClientCalls: unknown[][] = []
  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger,
    input: options.input ?? ((text) => core.push(text)),
    createClient: async (...args: unknown[]) => {
      createClientCalls.push(args)
      return client
    },
    clock,
  })
  await runtime.start()
  t.after(() => runtime.stop())
  return { runtime, client, core, logger, clock, createClientCalls }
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
