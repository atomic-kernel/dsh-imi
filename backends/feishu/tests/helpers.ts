// feishu backend 测试共用的替身与工具。所有测试都注入 fake SDK，不访问真实平台。
//
// fake SDK 的形状与 runtime.ts 声明的 LarkSdk 一致：Client 记录机器人信息请求与
// im.v1.message 的 create / reply / get 调用（含调用时刻），EventDispatcher 保存 handler，
// WSClient 保存构造参数并在 start() 后触发 onReady。

import type { TestContext } from 'node:test'

import type { BackendConfig } from '../src/config.js'
import { createRuntime } from '../src/runtime.js'
import type { Input, LarkSdk, LarkWsParams, Logger, Runtime } from '../src/runtime.js'

/** 测试用的配置：超时都是 1 秒，不做节奏间隔。 */
export function fakeConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return Object.freeze({
    appId: 'cli_0123456789abcdef',
    appSecret: 'test-secret',
    domain: 'feishu',
    allowedUsers: Object.freeze([] as string[]),
    connectTimeoutMs: 1_000,
    sendTimeoutMs: 1_000,
    sendIntervalMs: 0,
    markdown: false,
    ...overrides,
  })
}

export interface SendArgs {
  params?: { receive_id_type?: string }
  path?: { message_id?: string }
  data: { receive_id?: string; msg_type: string; content: string; reply_in_thread?: boolean }
}

/** 一次平台调用的参数与（模拟时钟下的）时刻。 */
export interface Call {
  readonly args: SendArgs
  readonly at: number
}

export interface FakeOptions {
  /** 第 n 次（从 1 起）机器人信息请求的返回值；默认返回 ou_bot。可以返回挂起的 Promise。 */
  botInfo?: (call: number) => unknown
  onCreate?: (call: number) => unknown
  onReply?: (call: number) => unknown
  onGet?: (call: number) => unknown
  /** 为 false 时 start() 后不触发 onReady。 */
  autoReady?: boolean
}

export interface FakeState {
  clientOptions: Record<string, unknown> | null
  dispatcherOptions: Record<string, unknown> | null
  wsOptions: LarkWsParams | null
  readonly requests: Call[]
  readonly creates: Call[]
  readonly replies: Call[]
  readonly gets: Call[]
  readonly closes: unknown[]
  handler: ((event: unknown) => unknown) | null
  wsStarted: boolean
}

/** 永不结束的 Promise，用来模拟挂起的平台调用。 */
export function hang(): Promise<never> {
  return new Promise<never>(() => {})
}

function run(fn: ((call: number) => unknown) | undefined, call: number, fallback: unknown): Promise<unknown> {
  if (fn === undefined) return Promise.resolve(fallback)
  return new Promise((resolve, reject) => {
    try {
      resolve(fn(call))
    } catch (error) {
      reject(error)
    }
  })
}

const OK = { code: 0, msg: 'ok', data: { message_id: 'om_sent' } }

export function createFakeSdk(options: FakeOptions = {}): { sdk: LarkSdk; state: FakeState } {
  const state: FakeState = {
    clientOptions: null,
    dispatcherOptions: null,
    wsOptions: null,
    requests: [],
    creates: [],
    replies: [],
    gets: [],
    closes: [],
    handler: null,
    wsStarted: false,
  }
  const record = (calls: Call[], args: SendArgs): number => {
    calls.push({ args, at: Date.now() })
    return calls.length
  }
  const textContent = (text: string): string => JSON.stringify({ text })

  class Client {
    readonly im = {
      v1: {
        message: {
          create: (args: SendArgs): Promise<unknown> =>
            run(options.onCreate, record(state.creates, args), OK),
          reply: (args: SendArgs): Promise<unknown> => run(options.onReply, record(state.replies, args), OK),
          get: (args: SendArgs): Promise<unknown> =>
            run(
              options.onGet,
              record(state.gets, args),
              { code: 0, msg: 'ok', data: { items: [{ body: { content: textContent('quoted') } }] } },
            ),
        },
      },
    }

    constructor(params: Record<string, unknown>) {
      state.clientOptions = params
    }

    request(args: SendArgs): Promise<unknown> {
      return run(options.botInfo, record(state.requests, args), {
        code: 0,
        msg: 'ok',
        bot: { open_id: 'ou_bot', app_name: 'Test Bot' },
      })
    }
  }

  class EventDispatcher {
    constructor(params: Record<string, unknown>) {
      state.dispatcherOptions = params
    }

    register(handles: Record<string, (event: unknown) => unknown>): EventDispatcher {
      state.handler = handles['im.message.receive_v1'] ?? null
      return this
    }
  }

  class WSClient {
    constructor(params: LarkWsParams) {
      state.wsOptions = params
    }

    start(): undefined {
      state.wsStarted = true
      if (options.autoReady !== false) {
        queueMicrotask(() => state.wsOptions?.onReady?.())
      }
      return undefined
    }

    close(args?: unknown): void {
      state.closes.push(args)
    }
  }

  const sdk = {
    Domain: { Feishu: 'Domain.Feishu', Lark: 'Domain.Lark' },
    Client,
    EventDispatcher,
    WSClient,
  } as unknown as LarkSdk
  return { sdk, state }
}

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

export interface Harness {
  readonly runtime: Runtime
  readonly fake: FakeState
  readonly logger: MemoryLogger
  readonly inputs: string[]
}

/** 创建并启动 runtime（使用 fake SDK），在测试结束时自动 stop()。 */
export function startHarness(
  t: TestContext,
  options: { config?: Partial<BackendConfig>; fake?: FakeOptions; input?: Input } = {},
): Harness {
  const { sdk, state } = createFakeSdk(options.fake)
  const logger = createLogger()
  const inputs: string[] = []
  const input: Input = options.input ?? ((text) => void inputs.push(text))
  const runtime = createRuntime({ config: fakeConfig(options.config), logger, input, sdk })
  t.after(() => runtime.stop())
  runtime.start()
  return { runtime, fake: state, logger, inputs }
}

/** 把一条事件交给已注册的 handler，返回 handler 的返回值。 */
export function emit(fake: FakeState, event: unknown): unknown {
  const handler = fake.handler
  if (handler === null) throw new Error('fake SDK 没有注册 im.message.receive_v1 的 handler')
  return handler(event)
}

/** 等待若干轮事件循环，让保序管道里的微任务跑完。 */
export async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

export interface Mention {
  readonly key: string
  readonly name: string
  readonly id: { readonly open_id: string }
}

export function mention(openId = 'ou_bot', key = '@_user_1', name = 'Bot'): Mention {
  return { key, name, id: { open_id: openId } }
}

export interface EventInit {
  messageId?: string
  chatId?: string
  chatType?: string
  text?: string
  mentions?: unknown[]
  senderId?: string
  senderType?: string
  messageType?: string
  threadId?: string
  parentId?: string
  rootId?: string
}

/** 构造一条 SDK 交给 handler 的事件（header 与 event 扁平合并后的形状）。 */
export function receiveEvent(init: EventInit = {}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    message_id: init.messageId ?? 'om_1',
    chat_id: init.chatId ?? 'oc_chat',
    chat_type: init.chatType ?? 'p2p',
    message_type: init.messageType ?? 'text',
    content: JSON.stringify({ text: init.text ?? 'hello' }),
  }
  if (init.mentions !== undefined) message.mentions = init.mentions
  if (init.threadId !== undefined) message.thread_id = init.threadId
  if (init.parentId !== undefined) message.parent_id = init.parentId
  if (init.rootId !== undefined) message.root_id = init.rootId
  return {
    event_id: 'evt_1',
    event_type: 'im.message.receive_v1',
    sender: { sender_type: init.senderType ?? 'user', sender_id: { open_id: init.senderId ?? 'ou_user' } },
    message,
  }
}

/** 群里 @ 机器人的事件；默认 mention 机器人（ou_bot，占位符 @_user_1）。 */
export function groupEvent(init: EventInit = {}): Record<string, unknown> {
  const mentions = init.mentions ?? [mention()]
  const text = init.text ?? '@_user_1 hello'
  return receiveEvent({ ...init, chatType: 'group', mentions, text })
}
