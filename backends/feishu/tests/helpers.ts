// feishu backend 测试共用的替身与工具。所有测试都注入 fake SDK，不访问真实平台，也不写磁盘。
//
// fake SDK 的形状与 runtime.ts 声明的 LarkSdk 一致：Client 记录机器人信息请求、im.v1.message 的
// create / reply / get 调用与 im.v1.messageResource.get 的资源请求（含调用时刻）；image / file 的
// create 会消费传入的流并统计字节数与 chunk 数（证明是流式而非整读）。EventDispatcher 保存 handler，
// WSClient 保存构造参数并在 start() 后触发 onReady。

import { Readable } from 'node:stream'
import type { TestContext } from 'node:test'

import type { Bubble, StageFn } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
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

export interface ResourceArgs {
  path: { message_id: string; file_key: string }
  params: { type: string }
}

export interface UploadArgs {
  data: {
    image_type?: string
    image?: Readable | Buffer
    file_type?: string
    file_name?: string
    file?: Readable | Buffer
  }
}

/** 一次上传在 fake 里消费到的内容。 */
export interface UploadCall {
  readonly kind: 'image' | 'file'
  readonly imageType?: string
  readonly fileType?: string
  readonly fileName?: string
  /** data.image / data.file 是不是流（真流式）；false 表示传了 Buffer（整读）。 */
  readonly stream: boolean
  bytes: number
  chunks: number
  readonly source: Readable | Buffer
}

/**
 * 脚本化的资源：chunks 是数组（逐块产出），或一个现成的 Readable（模拟挂起的正文，见 stallingStream）。
 */
export type FakeResource = { chunks: Uint8Array[] | Readable; contentType?: string } | Error

/**
 * 一个先产出 first、等 gate resolve 后才结束的下载正文。用普通 Readable 而不是 Readable.from(async generator)：
 * 后者被 destroy(带 Error) 时会等 generator.return()，挂起中的 generator 让 'error' 永远发不出来。
 */
export function gatedStream(first: Uint8Array, gate: Promise<void>): Readable {
  let pending: Uint8Array | undefined = first
  return new Readable({
    async read() {
      if (pending !== undefined) {
        this.push(pending)
        pending = undefined
        return
      }
      await gate
      if (!this.destroyed) this.push(null)
    },
  })
}

/** 一个产出第一块后再也不结束的下载正文（模拟挂起的正文）。 */
export function stallingStream(first: Uint8Array = Buffer.from('first-chunk')): Readable {
  return gatedStream(first, hang())
}

export interface FakeOptions {
  /** 第 n 次（从 1 起）机器人信息请求的返回值；默认返回 ou_bot。可以返回挂起的 Promise。 */
  botInfo?: (call: number) => unknown
  onCreate?: (call: number) => unknown
  onReply?: (call: number) => unknown
  onGet?: (call: number) => unknown
  /** 为 false 时 start() 后不触发 onReady。 */
  autoReady?: boolean
  /** 按 `<message_id>/<file_key>` 脚本化资源下载（Error 表示平台拒绝）；缺省返回两个 chunk 的 image/png。 */
  resources?: Record<string, FakeResource>
  /** 第 n 次上传的返回值（真实 SDK 的形状：{ image_key } / { file_key }）；可以返回挂起的 Promise 或抛错。 */
  onUpload?: (call: number) => unknown
}

export interface FakeState {
  clientOptions: Record<string, unknown> | null
  dispatcherOptions: Record<string, unknown> | null
  wsOptions: LarkWsParams | null
  readonly requests: Call[]
  readonly creates: Call[]
  readonly replies: Call[]
  readonly gets: Call[]
  readonly resources: Array<ResourceArgs & { readonly at: number }>
  readonly uploads: UploadCall[]
  /** 交给 runtime 的每个下载流（可以据此断言 stop / 超时时被 destroy）。 */
  readonly downloadStreams: Readable[]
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
/** 缺省资源：两个 chunk，证明下载流是逐块透传、不是整读。 */
const PNG_CHUNKS: Uint8Array[] = [Buffer.from('\x89PNG-first-'), Buffer.from('second-chunk')]

export function createFakeSdk(options: FakeOptions = {}): { sdk: LarkSdk; state: FakeState } {
  const state: FakeState = {
    clientOptions: null,
    dispatcherOptions: null,
    wsOptions: null,
    requests: [],
    creates: [],
    replies: [],
    gets: [],
    resources: [],
    uploads: [],
    downloadStreams: [],
    closes: [],
    handler: null,
    wsStarted: false,
  }
  const record = (calls: Call[], args: SendArgs): number => {
    calls.push({ args, at: Date.now() })
    return calls.length
  }
  const textContent = (text: string): string => JSON.stringify({ text })

  const consume = async (call: UploadCall): Promise<void> => {
    if (!(call.source instanceof Readable)) {
      call.bytes = call.source.byteLength
      call.chunks = 1
      return
    }
    for await (const chunk of call.source as AsyncIterable<Uint8Array>) {
      call.bytes += chunk.byteLength
      call.chunks += 1
    }
  }
  /** 真实 SDK 在整个 multipart 正文发完后才 resolve；这里先按脚本决定结果、再消费流，结果同样在流读完后才返回。 */
  const upload = async (kind: 'image' | 'file', args: UploadArgs, fallback: unknown): Promise<unknown> => {
    const source = args.data.image ?? args.data.file ?? Buffer.alloc(0)
    const call: UploadCall = {
      kind,
      imageType: args.data.image_type,
      fileType: args.data.file_type,
      fileName: args.data.file_name,
      stream: source instanceof Readable,
      bytes: 0,
      chunks: 0,
      source,
    }
    state.uploads.push(call)
    const outcome = await run(options.onUpload, state.uploads.length, fallback)
    await consume(call)
    return outcome
  }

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
              { code: 0, msg: 'ok', data: { items: [{ msg_type: 'text', deleted: false, body: { content: textContent('quoted') } }] } },
            ),
        },
        messageResource: {
          get: (args: ResourceArgs): Promise<unknown> => {
            state.resources.push({ ...args, at: Date.now() })
            const scripted = options.resources?.[`${args.path.message_id}/${args.path.file_key}`]
            if (scripted instanceof Error) return Promise.reject(scripted)
            const resource = scripted ?? { chunks: PNG_CHUNKS, contentType: 'image/png' }
            const stream = resource.chunks instanceof Readable ? resource.chunks : Readable.from(resource.chunks)
            state.downloadStreams.push(stream)
            return Promise.resolve({
              getReadableStream: () => stream,
              headers: { 'content-type': resource.contentType ?? 'application/octet-stream' },
            })
          },
        },
        image: { create: (args: UploadArgs): Promise<unknown> => upload('image', args, { image_key: 'img_fake' }) },
        file: { create: (args: UploadArgs): Promise<unknown> => upload('file', args, { file_key: 'file_fake' }) },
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

export interface StageCall {
  readonly name: string
  readonly chunks: Uint8Array[]
}

export interface Harness {
  readonly runtime: Runtime
  readonly fake: FakeState
  readonly logger: MemoryLogger
  /** 核心收到的原始气泡（合同 §16）与每条气泡的引用气泡（没有引用时 undefined）。 */
  readonly bubbles: Bubble[]
  readonly quotes: Array<Bubble | undefined>
  /** 它们的文本形式（经 bubbleToText 派生），便于断言。 */
  readonly inputs: string[]
  readonly quoteTexts: Array<string | undefined>
  /** fake stage 收到的每次暂存。 */
  readonly stageCalls: StageCall[]
  /** 在 emit 之后、flush 之前调用：下一次 input 被调用时 resolve。 */
  nextInput(): Promise<void>
}

/** 创建并启动 runtime（使用 fake SDK 与 fake stage），在测试结束时自动 stop()。 */
export function startHarness(
  t: TestContext,
  options: { config?: Partial<BackendConfig>; fake?: FakeOptions; input?: Input; stage?: StageFn } = {},
): Harness {
  const { sdk, state } = createFakeSdk(options.fake)
  const logger = createLogger()
  const bubbles: Bubble[] = []
  const quotes: Array<Bubble | undefined> = []
  const inputs: string[] = []
  const quoteTexts: Array<string | undefined> = []
  const stageCalls: StageCall[] = []
  const waiters: Array<() => void> = []
  const input: Input = options.input ?? ((bubble, quote) => {
    bubbles.push(bubble)
    quotes.push(quote)
    inputs.push(bubbleToText(bubble))
    quoteTexts.push(quote === undefined ? undefined : bubbleToText(quote))
    waiters.shift()?.()
  })
  const stage: StageFn = options.stage ?? (async (name, data) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of data) chunks.push(chunk)
    stageCalls.push({ name, chunks })
    return `/fake/inbound/${stageCalls.length}-${name}`
  })
  const runtime = createRuntime({ config: fakeConfig(options.config), logger, input, stage, sdk })
  t.after(() => runtime.stop())
  runtime.start()
  return {
    runtime,
    fake: state,
    logger,
    bubbles,
    quotes,
    inputs,
    quoteTexts,
    stageCalls,
    nextInput: () => new Promise<void>((resolve) => waiters.push(resolve)),
  }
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

/**
 * 反复让出事件循环直到 `condition` 成立。真实 I/O（出站上传的 stat 与文件流）不受 flush 的固定轮数保证，
 * 全量测试并行跑时更要等条件而不是等轮数；用 setImmediate 轮询，不受 mock 的 setTimeout / Date 影响。
 */
export async function waitFor(condition: () => boolean, rounds = 20_000): Promise<void> {
  for (let i = 0; i < rounds && !condition(); i += 1) {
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
  /** 直接给出 message.content（JSON 字符串或对象）；缺省按 text 构造。 */
  content?: unknown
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
    content: init.content ?? JSON.stringify({ text: init.text ?? 'hello' }),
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

/** 私聊里的一条图片消息（image_key 缺省 img_1）。 */
export function imageEvent(init: EventInit & { imageKey?: string } = {}): Record<string, unknown> {
  return receiveEvent({ ...init, messageType: 'image', content: { image_key: init.imageKey ?? 'img_1' } })
}

/** 私聊里的一条文件消息（file_key 缺省 file_1，file_name 缺省 report.pdf）。 */
export function fileEvent(init: EventInit & { fileKey?: string; fileName?: string } = {}): Record<string, unknown> {
  return receiveEvent({
    ...init,
    messageType: 'file',
    content: { file_key: init.fileKey ?? 'file_1', file_name: init.fileName ?? 'report.pdf' },
  })
}

/** post（富文本）里的一个节点；字段按 tag 取用。 */
export interface PostNode {
  readonly tag: string
  readonly text?: string
  readonly href?: string
  readonly user_id?: string
  readonly image_key?: string
  readonly [key: string]: unknown
}

/** 一条富文本消息：content 的每一项是一个段落（节点数组），title 可选。 */
export function postEvent(init: EventInit & { paragraphs?: PostNode[][]; title?: string } = {}): Record<string, unknown> {
  return receiveEvent({
    ...init,
    messageType: 'post',
    content: { ...(init.title === undefined ? {} : { title: init.title }), content: init.paragraphs ?? [] },
  })
}
