// dingtalk backend 测试共用的替身与工具。所有测试都注入 fake SDK 与 fake fetch，不访问真实平台。
//
// fake SDK 的形状与 runtime.ts 声明的 StreamSdk 一致：DWClient 记录构造参数与 ACK、disconnect 调用，
// 保存监听器；connect() 按脚本立即结束、挂起或抛错。fake fetch 记录请求并按脚本返回响应：
// 默认按 URL 路由成钉钉平台（token、下载地址、下载字节、上传、接口方式发送、sessionWebhook）。

import { bubbleToText } from '../../shared/src/bubble.js'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'

import type { Bubble, StageFn } from '../../../src/backends.js'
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

// ---- fake fetch：按 URL 路由成钉钉平台 ----

export const TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
export const DOWNLOAD_URL_PATH = 'https://api.dingtalk.com/v1.0/robot/messageFiles/download'
export const UPLOAD_URL = 'https://oapi.dingtalk.com/media/upload'
export const GROUP_SEND_PATH = 'https://api.dingtalk.com/v1.0/robot/groupMessages/send'
export const OTO_SEND_PATH = 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'

/** 带 PNG 魔数的图片字节与一份 PDF 字节；下载地址按下载码区分（`http://dl.test/<downloadCode>`）。 */
export const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52])
export const FILE_BYTES = new TextEncoder().encode('%PDF-1.4 fake file content\n%%EOF')

export interface FetchCall {
  readonly url: string
  readonly init: RequestInit
  /** 请求体原样：JSON 字符串、multipart 流或 undefined（GET）。 */
  readonly rawBody: RequestInit['body']
  /** content-type 是 JSON 时的解析结果；其它请求体为 {}。 */
  readonly body: Record<string, unknown>
  readonly at: number
}

export interface Reply {
  status: number
  /** 字符串按原样返回；其它值序列化为 JSON；undefined 表示空响应体。 */
  body?: unknown
  /** 二进制正文，按块流式给出（证明下载是流式透传）；给出时忽略 body。 */
  chunks?: Uint8Array[]
}

export type FetchHandler = (call: FetchCall, index: number) => Reply | Promise<Reply>

export interface FakeFetch {
  readonly fetchImpl: typeof fetch
  readonly calls: FetchCall[]
}

/** 默认的平台替身：token → 下载地址 → 下载字节（两块）→ 上传 → 接口方式发送 → sessionWebhook，全部成功。 */
export function platformReply(call: FetchCall): Reply {
  const url = new URL(call.url)
  if (call.url === TOKEN_URL) return { status: 200, body: { accessToken: 'tok_fake', expireIn: 7200 } }
  if (call.url === DOWNLOAD_URL_PATH) return { status: 200, body: { downloadUrl: downloadUrlFor(String(call.body.downloadCode)) } }
  if (url.hostname === 'dl.test') {
    const chunks = url.pathname.includes('img') ? [IMAGE_BYTES.slice(0, 4), IMAGE_BYTES.slice(4)] : [FILE_BYTES.slice(0, 5), FILE_BYTES.slice(5)]
    return { status: 200, chunks }
  }
  if (call.url.startsWith(UPLOAD_URL)) return { status: 200, body: { errcode: 0, errmsg: 'ok', media_id: 'media-fake', type: 'file' } }
  if (call.url === GROUP_SEND_PATH || call.url === OTO_SEND_PATH) return { status: 200, body: { processQueryKey: 'query-fake' } }
  return { status: 200, body: { errcode: 0, errmsg: 'ok' } } // sessionWebhook
}

/** 平台替身给某个下载码返回的下载地址（http，runtime 会升级为 https）。 */
export function downloadUrlFor(downloadCode: string): string {
  return `http://dl.test/${downloadCode}`
}

function headersOf(init: RequestInit): Record<string, string> {
  const headers = init.headers
  if (headers instanceof Headers) return Object.fromEntries(headers.entries())
  return (headers ?? {}) as Record<string, string>
}

function toResponse(reply: Reply): Response {
  if (reply.chunks !== undefined) return new Response(ReadableStream.from(reply.chunks), { status: reply.status })
  if (reply.body === undefined) return new Response(null, { status: reply.status })
  if (reply.body instanceof Uint8Array) return new Response(reply.body, { status: reply.status })
  return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), {
    status: reply.status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 记录请求的 fetch 替身；handler 抛出即网络错误，返回挂起的 Promise 即请求挂起（会响应 abort）。 */
export function createFakeFetch(handler: FetchHandler = platformReply): FakeFetch {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawBody = init?.body
    let body: Record<string, unknown> = {}
    if (typeof rawBody === 'string' && (headersOf(init ?? {})['content-type'] ?? '').includes('application/json')) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>
      } catch {
        body = {}
      }
    }
    const call: FetchCall = { url: String(input), init: init ?? {}, rawBody, body, at: Date.now() }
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
          (reply) => settle(() => resolve(toResponse(reply))),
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

/** 请求头（runtime 发出的都是普通对象）。 */
export function requestHeaders(call: FetchCall): Record<string, string> {
  return headersOf(call.init)
}

/** 解析一次 multipart 上传的表单。 */
export async function multipartOf(call: FetchCall): Promise<FormData> {
  return new Response(call.rawBody as RequestInit['body'], { headers: requestHeaders(call) }).formData()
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
    robotCode: 'dingtest1234',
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

/** 把一条 text 载荷改成带顶层 `content` 的媒体载荷（官方形状：content 与 msgtype 同级）。 */
function mediaPayload(msgtype: string, content: unknown, init: PayloadInit): Record<string, unknown> {
  const record = payload(init)
  delete record.text
  record.msgtype = msgtype
  if (content !== undefined) record.content = content
  return record
}

/** 私聊原生图片；`downloadCode` 为 undefined 时回调里没有 content。 */
export function picturePayload(init: PayloadInit & { downloadCode?: string } = {}): Record<string, unknown> {
  const { downloadCode, ...rest } = init
  return mediaPayload('picture', downloadCode === undefined ? undefined : { downloadCode }, rest)
}

/** 富文本：`entries` 就是官方的 richText 数组。 */
export function richTextPayload(entries: unknown[], init: PayloadInit = {}): Record<string, unknown> {
  return mediaPayload('richText', { richText: entries }, init)
}

/** 私聊原生文件；`asJsonString` 模拟 dsh-im 夹具里 content 是 JSON 字符串的形态。 */
export function filePayload(
  init: PayloadInit & { downloadCode?: string; fileName?: string; asJsonString?: boolean } = {},
): Record<string, unknown> {
  const { downloadCode, fileName, asJsonString, ...rest } = init
  const content = { spaceId: 'space_1', fileId: 'file_1', fileName, downloadCode }
  return mediaPayload('file', asJsonString ? JSON.stringify(content) : content, rest)
}

/** 语音；`recognition` 为 undefined 时回调里没有识别文本。 */
export function audioPayload(init: PayloadInit & { recognition?: string } = {}): Record<string, unknown> {
  const { recognition, ...rest } = init
  return mediaPayload('audio', { duration: 1200, downloadCode: 'voice_1', recognition }, rest)
}

/** 把任意载荷改成群里 @机器人 的回调（媒体载荷不能经 groupPayload 组合：content 会被当成文字）。 */
export function asGroup(record: Record<string, unknown>, init: PayloadInit = {}): Record<string, unknown> {
  return { ...record, conversationType: '2', conversationId: 'cid_group', isInAtList: true, ...init }
}

/** 一次入站文件暂存：名字与逐块收到的字节。 */
export interface StageCall {
  readonly name: string
  readonly chunks: Uint8Array[]
}

export interface Harness {
  readonly runtime: Runtime
  readonly fake: FakeState
  readonly fetch: FakeFetch
  readonly logger: MemoryLogger
  /** 每条气泡的文本形态（媒体部件为占位文本）；由 bubbles 派生，方便沿用纯文字断言。 */
  readonly inputs: string[]
  /** 每条气泡的引用文本；没有引用时 undefined。 */
  readonly quotes: Array<string | undefined>
  /** 原始气泡。 */
  readonly bubbles: Bubble[]
  readonly quoteBubbles: Array<Bubble | undefined>
  readonly stageCalls: StageCall[]
  /** 等到下一次 input 被调用（emit 之后用它等链上的那条消息处理完）。 */
  nextInput(): Promise<void>
}

export interface HarnessOptions {
  config?: Partial<BackendConfig>
  fake?: FakeOptions
  fetch?: FetchHandler
  input?: Input
  stage?: StageFn
  apiTimeoutMs?: number
  downloadTimeoutMs?: number
  mediaBudgetMs?: number
}

/** 创建并启动 runtime（使用 fake SDK 与 fake fetch），在测试结束时自动 stop()。 */
export function startHarness(t: TestContext, options: HarnessOptions = {}): Harness {
  const { sdk, state } = createFakeSdk(options.fake)
  const fetch = createFakeFetch(options.fetch)
  const logger = createLogger()
  const inputs: string[] = []
  const quotes: Array<string | undefined> = []
  const bubbles: Bubble[] = []
  const quoteBubbles: Array<Bubble | undefined> = []
  const waiting: Array<() => void> = []
  const input: Input = (bubble, quote) => {
    bubbles.push(bubble)
    quoteBubbles.push(quote)
    inputs.push(bubbleToText(bubble))
    quotes.push(quote === undefined ? undefined : bubbleToText(quote))
    for (const wake of waiting.splice(0)) wake()
    return options.input?.(bubble, quote)
  }
  const stageCalls: StageCall[] = []
  let staged = 0
  const stage: StageFn = options.stage ?? (async (name, data) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of data) chunks.push(chunk)
    stageCalls.push({ name, chunks })
    staged += 1
    return `/fake/inbound/${staged}-${name}`
  })
  const runtime = createRuntime({
    config: fakeConfig(options.config),
    logger,
    input,
    stage,
    sdk,
    fetchImpl: fetch.fetchImpl,
    apiTimeoutMs: options.apiTimeoutMs,
    downloadTimeoutMs: options.downloadTimeoutMs,
    mediaBudgetMs: options.mediaBudgetMs,
  })
  t.after(() => runtime.stop())
  runtime.start()
  return {
    runtime,
    fake: state,
    fetch,
    logger,
    inputs,
    quotes,
    bubbles,
    quoteBubbles,
    stageCalls,
    nextInput: () => new Promise<void>((resolve) => waiting.push(resolve)),
  }
}

/** 让一条消息把窗口固定下来，并清空记录的 input。 */
export async function pinWindow(h: Harness, init: PayloadInit = {}): Promise<void> {
  latest(h.fake).emit(payload(init))
  await flush()
  h.inputs.length = 0
  h.quotes.length = 0
  h.bubbles.length = 0
  h.quoteBubbles.length = 0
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
