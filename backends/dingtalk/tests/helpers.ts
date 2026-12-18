// dingtalk backend 测试共用的替身与工具。所有测试都注入 fake SDK 与 fake fetch，不访问真实平台。
//
// fake SDK 的形状与 runtime.ts 声明的 StreamSdk 一致：DWClient 记录构造参数与 ACK、disconnect 调用，
// 保存监听器；connect() 按脚本立即结束、挂起或抛错。fake fetch 记录请求并按脚本返回响应。

import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'

import type { BackendConfig } from '../src/config.js'
import { createRuntime } from '../src/runtime.js'
import type { Input, Logger, Runtime, StreamClient, StreamClientOptions, StreamSdk } from '../src/runtime.js'

/** 测试用的配置：超时都是 1 秒。 */
export function fakeConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return Object.freeze({
    clientId: 'dingtest1234',
    clientSecret: 'test-secret',
    botName: null,
    allowedUsers: Object.freeze([] as string[]),
    connectTimeoutMs: 1_000,
    sendTimeoutMs: 1_000,
    markdown: false,
    ...overrides,
  })
}

export const TOPIC_ROBOT = '/v1.0/im/bot/messages/get'
export const WEBHOOK = 'https://oapi.dingtalk.com/robot/sendBySession?session=s1'
export const OTHER_WEBHOOK = 'https://oapi.dingtalk.com/robot/sendBySession?session=s2'

/** 永不结束的 Promise，用来模拟挂起的平台调用。 */
export function hang(): Promise<never> {
  return new Promise<never>(() => {})
}

/** 可由测试决定何时结束的 Promise。 */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// ---- fake SDK ----

export interface FakeOptions {
  /** 第 n 次连接尝试（从 1 起，跨 client 计数）的 connect() 行为：返回 undefined 立即成功，返回 Promise 则等待它，抛出则失败。 */
  onConnect?: (client: FakeClient, call: number) => unknown
  /** 为 true 时 disconnect() 抛错。 */
  throwOnDisconnect?: boolean
  /** 为 true 时 registerCallbackListener 抛错。 */
  throwOnRegister?: boolean
}

export interface FakeState {
  readonly clients: FakeClient[]
}

export class FakeClient implements StreamClient {
  connected = false
  listener: ((message: unknown) => void) | null = null
  topic: string | null = null
  readonly acks: { messageId: string; result: unknown }[] = []
  disconnects = 0
  connectCalls = 0

  constructor(
    readonly options: StreamClientOptions,
    private readonly behavior: FakeOptions,
    /** 第几次连接尝试（从 0 起）。 */
    readonly index: number,
  ) {}

  registerCallbackListener(topic: string, listener: (message: unknown) => void): unknown {
    if (this.behavior.throwOnRegister) throw new Error('register failed')
    this.topic = topic
    this.listener = listener
    return this
  }

  connect(): Promise<void> {
    this.connectCalls += 1
    return new Promise<void>((resolve, reject) => {
      try {
        const result = this.behavior.onConnect?.(this, this.index + 1)
        if (result instanceof Promise) result.then(() => resolve(), (error: unknown) => reject(error))
        else resolve()
      } catch (error) {
        reject(error)
      }
    })
  }

  disconnect(): void {
    if (this.behavior.throwOnDisconnect) throw new Error('disconnect failed')
    this.disconnects += 1
    this.connected = false
  }

  socketCallBackResponse(messageId: string, result: unknown): void {
    this.acks.push({ messageId, result })
  }

  /** 测试用：让这个 client 变为已连接。 */
  open(): void {
    this.connected = true
  }

  /** 测试用：用保存的监听器投递一条回调（SDK 的 CALLBACK 帧形状）。 */
  emit(data: unknown, messageId = 'stream-1'): unknown {
    if (this.listener === null) throw new Error('fake SDK 没有注册监听器')
    return this.listener({ headers: { messageId }, data })
  }
}

export function createFakeSdk(options: FakeOptions = {}): { sdk: StreamSdk; state: FakeState } {
  const clients: FakeClient[] = []
  class DWClient extends FakeClient {
    constructor(clientOptions: StreamClientOptions) {
      super(clientOptions, options, clients.length)
      clients.push(this)
    }
  }
  return { sdk: { DWClient: DWClient as unknown as StreamSdk['DWClient'], TOPIC_ROBOT }, state: { clients } }
}

/** 最新一次尝试的 client。 */
export function latest(fake: FakeState): FakeClient {
  const client = fake.clients[fake.clients.length - 1]
  if (client === undefined) throw new Error('fake SDK 还没有创建 client')
  return client
}

// ---- fake fetch ----

export interface FetchCall {
  readonly url: string
  readonly init: RequestInit
  readonly body: Record<string, unknown>
  readonly at: number
}

export interface Reply {
  status: number
  /** 字符串按原样返回，其它值序列化为 JSON；undefined 表示空响应体。 */
  body?: unknown
}

export type FetchHandler = (call: FetchCall, index: number) => Reply | Promise<Reply>

export interface FakeFetch {
  readonly fetchImpl: typeof fetch
  readonly calls: FetchCall[]
}

/** 记录请求的 fetch 替身；handler 抛出即网络错误，返回挂起的 Promise 即请求挂起（会响应 abort）。 */
export function createFakeFetch(handler: FetchHandler = () => ({ status: 200, body: { errcode: 0, errmsg: 'ok' } })): FakeFetch {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      init: init ?? {},
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      at: Date.now(),
    }
    calls.push(call)
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal
      const onAbort = (): void => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      signal?.addEventListener('abort', onAbort, { once: true })
      const settle = (fn: () => void): void => {
        signal?.removeEventListener('abort', onAbort)
        fn()
      }
      Promise.resolve()
        .then(() => handler(call, calls.length - 1))
        .then(
          (reply) => settle(() => resolve({
            ok: reply.status >= 200 && reply.status < 300,
            status: reply.status,
            text: async () => (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? '')),
          } as unknown as Response)),
          (error: unknown) => settle(() => reject(error)),
        )
    })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

/** 一个物理消息的文字内容（text 与 markdown 两种请求体都支持）。 */
export function textOf(call: FetchCall): string {
  const text = call.body.text as { content?: unknown } | undefined
  const markdown = call.body.markdown as { text?: unknown } | undefined
  const value = text?.content ?? markdown?.text
  assert.ok(typeof value === 'string', '请求体里应有文字内容')
  return value
}

// ---- logger、回调载荷、harness ----

export interface LogEntry {
  readonly level: 'info' | 'warn'
  readonly message: string
}

export type MemoryLogger = Logger & { readonly entries: LogEntry[] }

export function createLogger(): MemoryLogger {
  const entries: LogEntry[] = []
  return {
    entries,
    info: (message) => void entries.push({ level: 'info', message }),
    warn: (message) => void entries.push({ level: 'warn', message }),
  }
}

export function warnings(logger: MemoryLogger): string[] {
  return logger.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.message)
}

export function infos(logger: MemoryLogger): string[] {
  return logger.entries.filter((entry) => entry.level === 'info').map((entry) => entry.message)
}

let messageCounter = 0

export interface PayloadInit {
  msgId?: string
  conversationType?: string | number
  conversationId?: string
  senderStaffId?: string
  senderId?: string
  chatbotUserId?: string
  isInAtList?: boolean
  msgtype?: string
  content?: string
  /** 覆盖整个 text 对象（例如带 isReplyMsg / repliedMsg）。 */
  text?: Record<string, unknown>
  sessionWebhook?: string
  expiresAt?: number | string | null
  errorMessage?: string
  [key: string]: unknown
}

/** 构造一条机器人回调的 data（私聊文本，默认可被接受）。msgId 默认每次不同。 */
export function payload(init: PayloadInit = {}): Record<string, unknown> {
  messageCounter += 1
  const { content, text, expiresAt, ...rest } = init
  const record: Record<string, unknown> = {
    msgId: `msg_${messageCounter}`,
    conversationType: '1',
    conversationId: 'cid_dm',
    senderStaffId: 'staff_1',
    senderId: 'u_1',
    chatbotUserId: 'bot_1',
    msgtype: 'text',
    text: text ?? { content: content ?? 'hello' },
    sessionWebhook: WEBHOOK,
    sessionWebhookExpiredTime: Date.now() + 3_600_000,
  }
  if (expiresAt === null) delete record.sessionWebhookExpiredTime
  else if (expiresAt !== undefined) record.sessionWebhookExpiredTime = expiresAt
  // 显式传 undefined 表示「回调里没有这个字段」。
  for (const [key, value] of Object.entries(rest)) {
    if (value === undefined) delete record[key]
    else record[key] = value
  }
  return record
}

/** 群里 @机器人 的一条回调。 */
export function groupPayload(init: PayloadInit = {}): Record<string, unknown> {
  return payload({ conversationType: '2', conversationId: 'cid_group', isInAtList: true, ...init })
}

export interface Harness {
  readonly runtime: Runtime
  readonly fake: FakeState
  readonly fetch: FakeFetch
  readonly logger: MemoryLogger
  readonly inputs: string[]
}

export interface HarnessOptions {
  config?: Partial<BackendConfig>
  fake?: FakeOptions
  fetch?: FetchHandler
  input?: Input
}

/** 创建并启动 runtime（使用 fake SDK 与 fake fetch），在测试结束时自动 stop()。 */
export function startHarness(t: TestContext, options: HarnessOptions = {}): Harness {
  const { sdk, state } = createFakeSdk(options.fake)
  const fetch = createFakeFetch(options.fetch)
  const logger = createLogger()
  const inputs: string[] = []
  const input: Input = options.input ?? ((text) => void inputs.push(text))
  const runtime = createRuntime({ config: fakeConfig(options.config), logger, input, sdk, fetchImpl: fetch.fetchImpl })
  t.after(() => runtime.stop())
  runtime.start()
  return { runtime, fake: state, fetch, logger, inputs }
}

/** 让一条消息把窗口固定下来，并清空记录的 input。 */
export function pinWindow(h: Harness, init: PayloadInit = {}): void {
  latest(h.fake).emit(payload(init))
  h.inputs.length = 0
}

/** 等待若干轮事件循环，让微任务跑完。 */
export async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** 先让微任务跑完（等待用的定时器这时才排上），再用模拟时钟推进时间，再让微任务跑完。 */
export async function advance(t: TestContext, ms: number): Promise<void> {
  await flush()
  t.mock.timers.tick(ms)
  await flush()
}

/** 启用假计时器：必须在 startHarness() 之前调用，runtime 的定时器才会被接管。 */
export function useTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
}

/** 记录测试期间未处理的 rejection。 */
export function guardRejections(t: TestContext): unknown[] {
  const seen: unknown[] = []
  const handler = (reason: unknown): void => void seen.push(reason)
  process.on('unhandledRejection', handler)
  t.after(() => process.off('unhandledRejection', handler))
  return seen
}
