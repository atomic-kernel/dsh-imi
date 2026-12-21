// Shared helpers for the fake-tui tests: a recording logger, a temporary fake
// chat server, a fake ChatClient for runtime tests, and event builders.

import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { createChatServer, type ChatServer } from '../app/chat-server/src/server.js'
import type { BackendConfig } from '../src/config.js'
import type { ChatClient, ChatClientOptions } from '../src/client.js'
import { ChatConnection } from '../src/protocol/connection.js'
import {
  ChatError,
  type Account,
  type DirectConversation,
  type DirectMessage,
  type GroupMessage,
} from '../src/protocol/index.js'
import type { Bubble } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import { createRuntime, type Runtime } from '../src/runtime.js'

export interface LogEntry {
  level: 'info' | 'warn'
  message: string
}

export interface TestLogger {
  entries: LogEntry[]
  info(message: string): void
  warn(message: string): void
}

export function silentLogger(): TestLogger {
  const entries: LogEntry[] = []
  const push = (level: LogEntry['level']) => (message: string) => {
    entries.push({ level, message })
  }
  return { entries, info: push('info'), warn: push('warn') }
}

export const quiet: { info(): void; warn(): void; error(): void } = { info() {}, warn() {}, error() {} }

export async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-fake-tui-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** A fake chat server on a free port with a private data directory. */
export async function startServer(t: TestContext): Promise<ChatServer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-imi-fake-tui-'))
  const server = await createChatServer({ port: 0, dataDir, logger: quiet })
  t.after(async () => {
    await server.stop() // flushes the writes before the directory disappears
    await rm(dataDir, { recursive: true, force: true })
  })
  return server
}

/** Polls `check` with setImmediate (real timers stay untouched), so it works under mock timers too. */
export async function waitFor<T>(check: () => T, timeoutMs = 4000): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value) return value as Exclude<T, false | null | undefined>
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

// ---- talking to a real server from tests --------------------------------

/** A TCP port that was free a moment ago: useful for "nothing is listening" cases. */
export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0))
    })
  })
}

export interface TestPeer {
  connection: ChatConnection
  account: Account
  events: { event: string; data: unknown }[]
  /** Resolves the first unconsumed event matching `event`, waiting for it if needed. */
  next(event: string): Promise<unknown>
}

/** Registers `username` over a fresh connection and keeps it open. */
export async function registerPeer(server: ChatServer, username: string, password = 'pass1234'): Promise<TestPeer> {
  return openPeer(server, 'auth.register', { username, displayName: username, password })
}

/** Logs `username` in over a fresh connection and keeps it open. */
export async function loginPeer(server: ChatServer, username: string, password = 'pass1234'): Promise<TestPeer> {
  return openPeer(server, 'auth.login', { username, password })
}

async function openPeer(server: ChatServer, type: string, data: unknown): Promise<TestPeer> {
  const events: TestPeer['events'] = []
  const waiters: { event: string; resolve: (data: unknown) => void }[] = []
  const connection = new ChatConnection(server.host, server.port, {
    onEvent: (event, data) => {
      events.push({ event, data })
      const waiter = waiters.find((entry) => entry.event === event)
      if (waiter !== undefined) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve(data)
      }
    },
    onClose: () => {},
  })
  await connection.connect()
  const { account } = await connection.request<{ account: Account }>(type, data)
  return {
    connection,
    account,
    events,
    next(event) {
      const index = events.findIndex((entry) => entry.event === event)
      if (index !== -1) return Promise.resolve(events.splice(index, 1)[0]?.data)
      return new Promise((resolve) => waiters.push({ event, resolve }))
    },
  }
}

// ---- fake chat client for runtime tests ----------------------------------

export interface RequestCall {
  type: string
  data: unknown
  timeoutMs: number | undefined
}

/** Decides what a fake request does: resolve, reject, or never settle. */
export type RequestScript = (call: RequestCall) => unknown | Promise<unknown>

export interface FakeClient {
  /** The runtime's view of the client. */
  client: ChatClient
  /** Pass to `createRuntime` as `createClient`. */
  createClient(options: ChatClientOptions): ChatClient
  state: { started: boolean; stopped: boolean; requests: RequestCall[] }
  /** What the runtime passed in; available after `start()`. */
  options(): ChatClientOptions
  login(account?: Account | null): void
  emit(event: string, data: unknown): void
}

export function createFakeClient(script: RequestScript = () => ({})): FakeClient {
  const state = { started: false, stopped: false, requests: [] as RequestCall[] }
  const pending = new Set<(error: Error) => void>()
  let captured: ChatClientOptions | null = null
  let account: Account | null = null
  const client: ChatClient = {
    start() {
      state.started = true
    },
    stop() {
      // Like the real client: closing the connection fails in-flight requests at once.
      state.stopped = true
      account = null
      for (const fail of [...pending]) fail(new ChatError('CLOSED', 'stopped'))
      pending.clear()
    },
    get account() {
      return account
    },
    request<T = unknown>(type: string, data?: unknown, timeoutMs?: number): Promise<T> {
      if (state.stopped) return Promise.reject(new ChatError('CLOSED', 'stopped'))
      if (account === null) return Promise.reject(new ChatError('NOT_READY', '尚未登录'))
      const call = { type, data, timeoutMs }
      state.requests.push(call)
      return new Promise<unknown>((resolve, reject) => {
        const fail = (error: Error) => {
          clearTimeout(timer)
          pending.delete(fail)
          reject(error)
        }
        // Like the real client: a request that is not answered within timeoutMs fails with TIMEOUT.
        const timer = setTimeout(() => fail(new ChatError('TIMEOUT', `请求超时：${type}`)), timeoutMs ?? 10_000)
        pending.add(fail)
        Promise.resolve()
          .then(() => script(call))
          .then(
            (value) => {
              clearTimeout(timer)
              pending.delete(fail)
              resolve(value)
            },
            (error: unknown) => fail(error instanceof Error ? error : new Error(String(error))),
          )
      }) as Promise<T>
    },
  }
  return {
    client,
    state,
    createClient(options) {
      captured = options
      return client
    },
    options() {
      if (captured === null) throw new Error('createClient was not called')
      return captured
    },
    login(next: Account | null = BOT) {
      account = next
    },
    emit(event, data) {
      captured?.onEvent(event, data)
    },
  }
}

// ---- runtime harness --------------------------------------------------------

export const BOT: Account = { id: 'bot-1', username: 'dshbot', displayName: '机器人' }

export interface Harness {
  runtime: Runtime
  fake: FakeClient
  core: string[]
  /** 每条气泡的引用文本；没有引用时 undefined。 */
  quotes: Array<string | undefined>
  logger: TestLogger
}

export interface HarnessOptions {
  config?: Partial<BackendConfig>
  script?: RequestScript
  input?: (bubble: Bubble, quote?: Bubble) => unknown
  sendTimeoutMs?: number
  /** Log the bot in right away (default true). */
  login?: boolean
}

export async function setupRuntime(options: HarnessOptions = {}): Promise<Harness> {
  const fake = createFakeClient(options.script)
  const logger = silentLogger()
  const core: string[] = []
  const quotes: Array<string | undefined> = []
  const runtime = createRuntime({
    config: { host: '127.0.0.1', port: 7474, username: 'dshbot', password: 'botpass1234', allowedUsers: [], ...options.config },
    logger,
    input: options.input ?? ((bubble: Bubble, quote?: Bubble) => {
      core.push(bubbleToText(bubble))
      quotes.push(quote === undefined ? undefined : bubbleToText(quote))
    }),
    createClient: fake.createClient,
    sendTimeoutMs: options.sendTimeoutMs,
  })
  await runtime.start()
  if (options.login !== false) fake.login()
  return { runtime, fake, core, quotes, logger }
}

export function groupMessage(overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    id: 'm1',
    groupId: 'g1',
    senderId: 'u1',
    senderUsername: 'alice',
    senderName: '爱丽丝',
    text: '@dshbot hi',
    mentions: [BOT.id],
    replyTo: null,
    ...overrides,
  }
}

export function directEvent(overrides: { conversation?: Partial<DirectConversation>; message?: Partial<DirectMessage> } = {}): {
  conversation: DirectConversation
  message: DirectMessage
} {
  const conversation: DirectConversation = {
    id: 'dm_bot-1_u2',
    peer: { id: 'u2', username: 'bob', displayName: '鲍勃' },
    ...overrides.conversation,
  }
  return {
    conversation,
    message: {
      id: 'd1',
      conversationId: conversation.id,
      senderId: 'u2',
      senderUsername: 'bob',
      senderName: '鲍勃',
      text: 'hello',
      replyTo: null,
      ...overrides.message,
    },
  }
}

/** A group message addressed to the bot, as the server would deliver it. */
export function emitGroup(fake: FakeClient, overrides: Partial<GroupMessage> = {}): void {
  fake.emit('message.new', { message: groupMessage(overrides) })
}

/** A direct message from bob, as the server would deliver it. */
export function emitDirect(fake: FakeClient, overrides: Parameters<typeof directEvent>[0] = {}): void {
  fake.emit('dm.message', directEvent(overrides))
}

/** The `[group id or conversation id, text]` pairs of every send the runtime made. */
export function sentTo(fake: FakeClient): [string, string][] {
  return fake.state.requests.map((call) => {
    const data = call.data as { groupId?: string; conversationId?: string; text: string }
    return [data.groupId ?? data.conversationId ?? '', data.text]
  })
}
