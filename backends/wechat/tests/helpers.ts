// Test doubles for the WeChat backend: a scripted fake iLink API, a virtual
// clock, a collecting logger and message builders. Nothing here touches the
// network or a real WeChat account.

import { mkdtemp, rm } from 'node:fs/promises'
import type { TestContext } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IlinkError } from '../src/api.js'
import type { IlinkApi } from '../src/api.js'
import { parseCredentials } from '../src/config.js'
import type { Credentials } from '../src/config.js'
import { createRuntime } from '../src/runtime.js'
import type { Clock, Runtime } from '../src/runtime.js'

export const OWNER = 'owner@im.wechat'
export const BOT_ID = 'bot@im.bot'
export const OTHER = 'other@im.wechat'
export const BASE_URL = 'https://ilinkai.weixin.qq.com/'
/** The virtual clock's first reading: the moment the runtime under test starts. */
export const START_MS = 1_700_000_000_000

/** Let queued promise callbacks (and a few macrotask turns) run. */
export async function settle(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** Wait until `check` passes, polling every 10 ms for at most 2 seconds (for conditions settled on the real clock). */
export async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_000
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('eventually: condition was not met within 2 seconds')
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

export interface VirtualClock extends Clock {
  /** Move time forward, firing every sleep that comes due along the way. */
  advance(ms: number): Promise<void>
}

interface Timer {
  due: number
  resolve: () => void
  signal?: AbortSignal
  onAbort?: () => void
}

/** A clock the test controls: `sleep` resolves only when `advance` passes its due time (or its signal aborts). */
export function createClock(): VirtualClock {
  let current = START_MS
  const timers: Timer[] = []

  const fire = async (timer: Timer): Promise<void> => {
    if (timer.signal && timer.onAbort) timer.signal.removeEventListener('abort', timer.onAbort)
    timer.resolve()
    await settle(2)
  }

  return {
    now: () => current,
    sleep(ms, signal) {
      return new Promise<void>((resolveSleep) => {
        if (signal?.aborted) {
          resolveSleep()
          return
        }
        const timer: Timer = { due: current + ms, resolve: resolveSleep, signal }
        timer.onAbort = () => {
          const index = timers.indexOf(timer)
          if (index >= 0) timers.splice(index, 1)
          resolveSleep()
        }
        timers.push(timer)
        signal?.addEventListener('abort', timer.onAbort, { once: true })
      })
    },
    async advance(ms) {
      const target = current + ms
      for (;;) {
        timers.sort((a, b) => a.due - b.due)
        const next = timers[0]
        if (next === undefined || next.due > target) break
        timers.shift()
        current = next.due
        await fire(next)
      }
      current = target
      await settle()
    },
  }
}

export function createLogger(): { logger: { info(message: string): void; warn(message: string): void }; info: string[]; warn: string[] } {
  const info: string[] = []
  const warn: string[] = []
  return {
    logger: {
      info: (message) => {
        info.push(message)
      },
      warn: (message) => {
        warn.push(message)
      },
    },
    info,
    warn,
  }
}

export interface SentCall {
  baseUrl: string
  token: string
  toUserId: string
  text: string
  contextToken?: string
  signal: AbortSignal
  timeoutMs: number
}

export type SendHandler = (call: SentCall) => Promise<{ messageId?: string }>

type Batch = { msgs: unknown[]; cursor: string }

interface PollWaiter {
  resolve: (batch: Batch) => void
  reject: (error: unknown) => void
  signal: AbortSignal
  onAbort: () => void
}

/** Scripted errors, shaped like the ones the real client throws. */
export const errors = {
  rejected: (providerCode: string): IlinkError => new IlinkError('rejected', `rejected (${providerCode})`, { providerCode }),
  stale: (): IlinkError => new IlinkError('stale', 'rejected (-14)', { providerCode: '-14' }),
  http: (status: number): IlinkError => new IlinkError('http', `HTTP ${status}`, { status }),
  network: (): IlinkError => new IlinkError('network', 'network request failed'),
  timeout: (): IlinkError => new IlinkError('timeout', 'request timed out'),
  aborted: (): IlinkError => new IlinkError('aborted', 'request aborted'),
  invalid: (): IlinkError => new IlinkError('invalid', 'response is not JSON'),
}

/** A `sendText` handler that never answers until its signal aborts. */
export const hangs: SendHandler = (call) => new Promise((_, reject) => {
  call.signal.addEventListener('abort', () => reject(errors.aborted()), { once: true })
})

export function createFakeApi(): {
  api: Pick<IlinkApi, 'getUpdates' | 'sendText' | 'notifyStart' | 'notifyStop'>
  /** Make the next `getUpdates` return these messages; the cursor advances automatically. */
  push(msgs: unknown[]): void
  /** Make the next `getUpdates` fail with this error. */
  pushError(error: unknown): void
  setSend(handler: SendHandler): void
  setNotifyStart(handler: () => Promise<void>): void
  setNotifyStop(handler: () => Promise<void>): void
  readonly sent: SentCall[]
  readonly polls: string[]
  /** The `baseUrl` and `token` of every `getUpdates` call, in order. */
  readonly pollAuth: Array<{ baseUrl: string; token: string }>
  notifyStartCalls: number
  notifyStopCalls: number
} {
  const sent: SentCall[] = []
  const polls: string[] = []
  const pollAuth: Array<{ baseUrl: string; token: string }> = []
  const queue: Array<Batch | { error: unknown }> = []
  const waiters: PollWaiter[] = []
  let counter = 0
  let notifyStartCalls = 0
  let notifyStopCalls = 0
  let sendHandler: SendHandler = async () => ({})
  let notifyStartHandler: () => Promise<void> = async () => {}
  let notifyStopHandler: () => Promise<void> = async () => {}

  const deliver = (item: Batch | { error: unknown }): void => {
    const waiter = waiters.shift()
    if (waiter === undefined) {
      queue.push(item)
      return
    }
    waiter.signal.removeEventListener('abort', waiter.onAbort)
    if ('error' in item) waiter.reject(item.error)
    else waiter.resolve(item)
  }

  const api: Pick<IlinkApi, 'getUpdates' | 'sendText' | 'notifyStart' | 'notifyStop'> = {
    getUpdates({ baseUrl, token, cursor, signal }) {
      polls.push(cursor)
      pollAuth.push({ baseUrl, token })
      const next = queue.shift()
      if (next !== undefined) {
        return 'error' in next ? Promise.reject(next.error) : Promise.resolve(next)
      }
      return new Promise<Batch>((resolve, reject) => {
        if (signal.aborted) {
          reject(errors.aborted())
          return
        }
        const waiter: PollWaiter = {
          resolve,
          reject,
          signal,
          onAbort: () => {
            const index = waiters.indexOf(waiter)
            if (index >= 0) waiters.splice(index, 1)
            reject(errors.aborted())
          },
        }
        waiters.push(waiter)
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      })
    },
    sendText(call) {
      sent.push(call)
      return sendHandler(call)
    },
    notifyStart() {
      notifyStartCalls += 1
      return notifyStartHandler()
    },
    notifyStop() {
      notifyStopCalls += 1
      return notifyStopHandler()
    },
  }

  return {
    api,
    push(msgs) {
      counter += 1
      deliver({ msgs, cursor: `cursor-${counter}` })
    },
    pushError(error) {
      deliver({ error })
    },
    setSend(handler) {
      sendHandler = handler
    },
    setNotifyStart(handler) {
      notifyStartHandler = handler
    },
    setNotifyStop(handler) {
      notifyStopHandler = handler
    },
    sent,
    polls,
    pollAuth,
    get notifyStartCalls() {
      return notifyStartCalls
    },
    get notifyStopCalls() {
      return notifyStopCalls
    },
  }
}

export interface MessageOptions {
  from?: string
  text?: string
  /** `null` omits the field. */
  contextToken?: string | null
  messageId?: string | number
  messageType?: number
  groupId?: string
  items?: unknown[]
  /** A `ref_msg` object attached as its own item. */
  refMsg?: unknown
  voiceText?: string
  seq?: number
  /** `create_time_ms`: the runtime's start moment by default; `null` omits the field. */
  createTimeMs?: number | null
}

let messageCounter = 0

/** A private user message as `getupdates` delivers it. */
export function userMessage(options: MessageOptions = {}): Record<string, unknown> {
  messageCounter += 1
  const items: unknown[] = options.items === undefined ? [] : [...options.items]
  if (options.text !== undefined) items.push({ type: 1, text_item: { text: options.text } })
  if (options.voiceText !== undefined) items.push({ type: 3, voice_item: { text: options.voiceText } })
  if (options.refMsg !== undefined) items.push({ type: 1, ref_msg: options.refMsg })
  const message: Record<string, unknown> = {
    message_id: options.messageId ?? `m-${messageCounter}`,
    message_type: options.messageType ?? 1,
    message_state: 2,
    from_user_id: options.from ?? OWNER,
    to_user_id: BOT_ID,
    item_list: items,
  }
  if (options.contextToken !== null) message.context_token = options.contextToken ?? `ctx-${messageCounter}`
  if (options.groupId !== undefined) message.group_id = options.groupId
  if (options.seq !== undefined) message.seq = options.seq
  if (options.createTimeMs !== null) message.create_time_ms = options.createTimeMs ?? START_MS
  return message
}

export interface TestRuntime {
  runtime: Runtime
  fake: ReturnType<typeof createFakeApi>
  clock: VirtualClock
  inputs: string[]
  info: string[]
  warn: string[]
  credentials: Credentials
}

export interface TestRuntimeOptions {
  allowedUsers?: string[]
  ownerUserId?: string
  /** Wraps the collecting input: its return value is what the runtime sees. */
  input?: (text: string) => void | Promise<void>
}

/** A fresh temp directory, removed with everything inside it when the test ends. */
export async function tempDirFor(t: Pick<TestContext, 'after'>, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** The credentials of the test account, as the login script prints them. */
export function credentialsJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    bot_token: 'test-bot-token',
    ilink_bot_id: BOT_ID,
    ilink_user_id: OWNER,
    baseurl: BASE_URL,
    ...overrides,
  })
}

/** A runtime wired to the fake API and the virtual clock; the credentials come from the environment-variable JSON. */
export async function createTestRuntime(t: Pick<TestContext, 'after'>, options: TestRuntimeOptions = {}): Promise<TestRuntime> {
  t.after(() => runtime.stop().catch(() => {}))
  const credentials = parseCredentials(credentialsJson({ ilink_user_id: options.ownerUserId ?? OWNER }))
  const fake = createFakeApi()
  const clock = createClock()
  const { logger, info, warn } = createLogger()
  const inputs: string[] = []
  const runtime = createRuntime({
    config: { allowedUsers: options.allowedUsers ?? [] },
    credentials,
    logger,
    input: (text) => {
      inputs.push(text)
      return options.input?.(text)
    },
    api: fake.api,
    clock,
  })
  return { runtime, fake, clock, inputs, info, warn, credentials }
}
