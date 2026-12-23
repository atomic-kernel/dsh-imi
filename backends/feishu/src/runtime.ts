// feishu backend 的有状态部分（设计 §4、§5、§13.4～§13.7）：连接、事件 handler、保序管道、机器人身份、
// 固定窗口、去重、入站媒体下载、发送节奏与超时、出站媒体上传、固定回执。
//
// SDK 由调用方注入（index.ts 传入动态导入的真实 SDK，测试传入 fake）；本文件不导入 SDK，
// 只依赖下面按用到的部分声明的结构类型。

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import { segmentText, utf8ByteLength } from '../../shared/src/segment.js'
import type { BackendConfig } from './config.js'
import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder } from '../../shared/src/bubble.js'
import { parseInbound, quoteSegments } from './inbound.js'
import type { Inbound, MediaRef, Seg } from './inbound.js'
import { CHUNK_MAX_BYTES, classifyFailure, describeFailure, fileTypeFor, hintFor, mediaBody, messageBody } from './outbound.js'
import type { Failure, MessageBody } from './outbound.js'
import { isRecord, nonEmpty, numOf, prop, reasonOf } from './util.js'

/** 核心注入的 logger（合同 §1：只有 info 与 warn 两级）。 */
export interface Logger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}

/** 核心入站回调（合同 §2）：一次用户气泡 = 一次调用；quote 是被引用消息的气泡（不加 `> `），两参必填、`[]` 表示空。 */
export type Input = (bubble: Bubble, quote: Bubble) => void | Promise<void>

export interface Runtime {
  /** 构造 SDK 对象并开始连接；不等待任何网络结果。 */
  start(): void
  /** 断开连接；之后不再调用 input，在途的下载、上传与发送立即结束。 */
  stop(): void
  /** 发送一条逻辑气泡：文字分段、媒体各成一条，按顺序发往固定窗口。 */
  send(bubble: unknown): Promise<boolean>
}

// ---- backend 用到的 SDK 表面（结构类型；真实 SDK 与测试替身都满足）----

type SdkLogger = Record<'error' | 'warn' | 'info' | 'debug' | 'trace', (...args: unknown[]) => void>

export interface LarkMessageApi {
  create(args: unknown): Promise<unknown>
  reply(args: unknown): Promise<unknown>
  get(args: unknown): Promise<unknown>
}

/** `im.messageResource.get` 的返回（SDK lib/index.js:67748-67767）：HTTP 200 的二进制流与响应头。 */
export interface LarkResource {
  getReadableStream(): Readable
  headers: Record<string, unknown>
}

export interface LarkClient {
  request(payload: { url: string; method: string }): Promise<unknown>
  im: {
    v1: {
      message: LarkMessageApi
      messageResource: { get(args: unknown): Promise<LarkResource> }
      image: { create(args: unknown): Promise<unknown> }
      file: { create(args: unknown): Promise<unknown> }
    }
  }
}

export interface LarkEventDispatcher {
  register(handles: Record<string, (event: unknown) => unknown>): LarkEventDispatcher
}

export interface LarkWsClient {
  start(params: { eventDispatcher: LarkEventDispatcher }): unknown
  close(params?: { force?: boolean }): void
}

export interface LarkWsParams {
  appId: string
  appSecret: string
  domain: unknown
  logger: SdkLogger
  handshakeTimeoutMs?: number
  wsConfig?: { pingTimeout?: number }
  onReady?: () => void
  onError?: (error: Error) => void
  onReconnecting?: () => void
  onReconnected?: () => void
}

export interface LarkSdk {
  Domain: { Feishu?: unknown; Lark?: unknown }
  Client: new (params: { appId: string; appSecret: string; domain: unknown; logger: SdkLogger }) => LarkClient
  EventDispatcher: new (params: { logger: SdkLogger }) => LarkEventDispatcher
  WSClient: new (params: LarkWsParams) => LarkWsClient
}

// ---- 常量 ----

const TAG = '[dsh-imi:backend:feishu]'
const ERROR_PREFIX = 'dsh-imi feishu: '
const SET_WINDOW_HERE = '/set-window-here'
/** 固定回执的文本：每个 backend 各自复制一份（backends/README.md §4）。 */
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'
const BOT_INFO_URL = '/open-apis/bot/v3/info'
/** 去重集合最多保留的 message_id 数量。 */
const SEEN_MAX = 1000
const QUOTE_TIMEOUT_MS = 2_000
const RATE_LIMIT_WAIT_MS = 500
/** 普通发送遇到限流时的总尝试次数；固定回执不重试。 */
const SEND_ATTEMPTS = 3
const RECEIPT_ATTEMPTS = 1
/** 发出 ping 后多久收不到任何帧就判定连接已死（秒）。 */
const PING_TIMEOUT_SEC = 10
/** 一个入站资源的「响应头 + 正文流」总上界（毫秒）。 */
const DOWNLOAD_TIMEOUT_MS = 60_000
/** 平台上限（研究 §9.4）：图片 10 MB、文件 30 MB；stat 超限直接占位，不发请求。 */
const UPLOAD_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const UPLOAD_FILE_MAX_BYTES = 30 * 1024 * 1024
/** 单次上传的 bounded 上界（毫秒），取 min(剩余预算, 本值)。 */
const MEDIA_TIMEOUT_MS = 60_000
/** 每个媒体部件给本次 send 追加的预算（毫秒，拍板点 1）。 */
const MEDIA_BUDGET_MS = 60_000
/** `responseType: 'stream'` 的 4xx 错误体最多读这么多来取 code / msg。 */
const ERROR_BODY_MAX_BYTES = 16 * 1024
/**
 * 交给 SDK 的静默 logger。必须是带五个空方法的对象：SDK 的构造函数会直接调用
 * `this.logger.info(...)`，传 `{}` 会抛 TypeError（设计 §2）。
 */
const SILENT_LOGGER: SdkLogger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} }

/** 一次等待被提前结束：stop() 或预算到期。 */
class WaitAbort extends Error {
  constructor(readonly reason: 'stopped' | 'deadline') {
    super(reason)
    this.name = 'WaitAbort'
  }
}

/** 平台明确返回的失败（HTTP 2xx 但 code ≠ 0，或 4xx/429 的错误体）：message 带错误码与排查提示。 */
class PlatformFailure extends Error {
  constructor(readonly failure: Failure) {
    super(`${describeFailure(failure)}${hintFor(failure)}`)
    this.name = 'PlatformFailure'
  }
}

/** 固定窗口：输出点。话题与它所在的群主时间线是两个窗口。 */
interface Window {
  readonly chatId: string
  readonly threadId: string | null
}

/** 一次 send 开始时读取的输出点快照。 */
interface Target extends Window {
  /** 话题的路由锚点（话题根消息的 id）；普通聊天不使用。 */
  readonly routeMessageId: string
}

/** 一条发送路由：label 用于日志，call 发出一个物理消息。 */
interface Route {
  readonly label: string
  readonly call: () => Promise<unknown>
}

/** 出站媒体部件：入站 image 的 data 变体不会出现在出站（合同 §16）。 */
type MediaPart = Extract<BubblePart, { path: string }>

/**
 * 创建 runtime。不做任何网络操作；调用 start() 后才开始连接。
 * @param params.config - 已解析的 backend 配置。
 * @param params.logger - 核心注入的 logger。
 * @param params.input - 核心注入的入站回调。
 * @param params.stage - 核心注入的入站媒体暂存（合同 §16）。
 * @param params.sdk - 已加载的 SDK 模块（或测试替身）。
 */
export function createRuntime(params: {
  config: BackendConfig
  logger: Logger
  input: Input
  stage: StageFn
  sdk: LarkSdk
}): Runtime {
  const { config, logger, input, stage, sdk } = params
  // logger / input / stage 的校验只在 index.ts 的 imi_backend_start 里做一次（合同 §1）。
  if (!isRecord(sdk)) throw new TypeError(`${ERROR_PREFIX}createRuntime: sdk is required`)

  function log(level: 'info' | 'warn', message: string): void {
    try {
      logger[level](`${TAG} ${message}`)
    } catch {
      // 日志不能打断 backend。
    }
  }
  const warn = (message: string): void => log('warn', message)

  let client: LarkClient | null = null
  let ws: LarkWsClient | null = null
  let started = false
  let stopped = false

  // 机器人身份：第一次需要时读取，成功后缓存；失败的读取不做定时重试，下一条消息再试。
  // 入站消息在保序管道里逐条处理，所以读取不会并发，不需要合并正在进行的读取。
  let botOpenId: string | null = null

  // 固定窗口与话题路由锚点：只有 bootstrap 与 /set-window-here 写入 pin。
  let pin: Window | null = null
  // 话题的路由锚点：固定窗口里最新一条进入 input 的消息（或固定时的命令消息）的 root_id，没有则为其消息 id。
  // 只有话题窗口会用到，窗口固定之前没有意义。
  let routeMessageId = ''

  // 入站：去重集合与保序管道。
  const seen = new Set<string>()
  let chain: Promise<void> = Promise.resolve()

  // 发送节奏：每个聊天下一个预留的发送时刻。
  const reservedAt = new Map<string, number>()

  // stop() 时中止所有在途等待，并销毁在途的下载流 / 上传流。
  const stopController = new AbortController()
  const active = new Set<Readable>()

  // ---- 等待 primitives ----

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms).unref?.()
    })
  }

  /**
   * 等待 `promise`，最多 `ms` 毫秒；stop() 时立即结束。
   * 超时以 WaitAbort('deadline') 结束，stop 以 WaitAbort('stopped') 结束。
   */
  function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const signal = stopController.signal
      if (signal.aborted) {
        reject(new WaitAbort('stopped'))
        promise.catch(() => {})
        return
      }
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (settle: () => void): void => {
        if (timer !== null) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        settle()
      }
      const onAbort = (): void => finish(() => reject(new WaitAbort('stopped')))
      signal.addEventListener('abort', onAbort)
      timer = setTimeout(() => finish(() => reject(new WaitAbort('deadline'))), Math.max(0, ms))
      timer.unref?.()
      promise.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      )
    })
  }

  function v1(): LarkClient['im']['v1'] {
    if (client === null) throw new Error('SDK client 尚未创建')
    return client.im.v1
  }

  function messageApi(): LarkMessageApi {
    return v1().message
  }

  // ---- 平台失败的归一 ----

  /**
   * 把一次平台调用的失败归一成日志用的 Error：有平台错误码时是 PlatformFailure（message 带 code 与排查提示），
   * 否则原样返回。`responseType: 'stream'` 的 4xx（资源下载）里 `error.response.data` 是一个未消费的流，
   * 要读完（最多 16 KiB）才能拿到 code；读完或 destroy 也释放了连接（研究 §9.3）。
   */
  async function failureOf(error: unknown): Promise<Error> {
    const original = error instanceof Error ? error : new Error(reasonOf(error))
    const response = prop(error, 'response')
    if (!isRecord(response)) return original
    let data = prop(response, 'data')
    if (data instanceof Readable) {
      let text = ''
      try {
        for await (const chunk of data as AsyncIterable<Uint8Array>) {
          text += Buffer.from(chunk).toString('utf8')
          if (text.length > ERROR_BODY_MAX_BYTES) {
            data.destroy()
            break
          }
        }
      } catch {
        // 错误体读不到也一样是失败。
      }
      try {
        data = JSON.parse(text)
      } catch {
        return original
      }
    }
    const failure = classifyFailure({ response: { ...response, data } })
    return failure.code === null ? original : new PlatformFailure(failure)
  }

  // ---- 机器人身份（设计 §4.3）----

  async function identity(): Promise<string | null> {
    if (botOpenId === null) await loadIdentity()
    return botOpenId
  }

  function reportIdentityFailure(detail: string): void {
    warn(
      `读取机器人身份失败：${detail}。请运行 node dist/backends/feishu/login/check.js `
        + '检查 App ID / App Secret、应用是否已发布、是否已添加机器人能力',
    )
  }

  async function loadIdentity(): Promise<string | null> {
    if (client === null) return null
    try {
      const body = await bounded(client.request({ url: BOT_INFO_URL, method: 'GET' }), config.connectTimeoutMs)
      const bot = prop(body, 'bot') ?? prop(prop(body, 'data'), 'bot')
      const openId = nonEmpty(prop(bot, 'open_id'))
      if (numOf(prop(body, 'code')) !== 0) {
        reportIdentityFailure(describeFailure(classifyFailure(body)))
        return null
      }
      if (openId === null) {
        reportIdentityFailure('响应里没有 bot.open_id')
        return null
      }
      botOpenId = openId
      log('info', `机器人身份已读取（${nonEmpty(prop(bot, 'app_name')) ?? '未命名'}）`)
      return openId
    } catch (error) {
      if (error instanceof WaitAbort && error.reason === 'stopped') return null
      const detail = error instanceof WaitAbort ? `超过 ${config.connectTimeoutMs} 毫秒未返回` : describeFailure(classifyFailure(error))
      reportIdentityFailure(detail)
      return null
    }
  }

  // ---- 入站（设计 §4.2、§4.3、§4.6、§13.4、§13.5）----

  function rememberSeen(messageId: string): boolean {
    if (seen.has(messageId)) return false
    seen.add(messageId)
    if (seen.size > SEEN_MAX) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    return true
  }

  function callCore(bubble: Bubble, quote: Bubble): void {
    try {
      const result = input(bubble, quote)
      if (result instanceof Promise) void result.catch((error) => warn(`核心 input 失败：${reasonOf(error)}`))
    } catch (error) {
      warn(`核心 input 抛出异常：${reasonOf(error)}`)
    }
  }

  function sameWindow(a: Window, b: Window): boolean {
    return a.chatId === b.chatId && a.threadId === b.threadId
  }

  /** 话题的路由锚点：话题根消息（事件带 root_id 时），否则消息本身。 */
  function anchorOf(inbound: Inbound): string {
    return inbound.rootId ?? inbound.messageId
  }

  /**
   * 事件 handler。必须同步返回：SDK 在它返回的 Promise 结束后才发 ACK（设计 §4.2），
   * 所以这里只做去重和入队，其余工作都在 deliver 里。
   */
  function onReceive(event: unknown): undefined {
    try {
      if (!started || stopped) return undefined
      const messageId = nonEmpty(prop(prop(event, 'message'), 'message_id'))
      if (messageId === null || !rememberSeen(messageId)) return undefined
      chain = chain
        .then(() => deliver(event))
        .catch((error: unknown) => warn(`处理消息失败：${reasonOf(error)}`))
    } catch (error) {
      warn(`处理事件失败：${reasonOf(error)}`)
    }
    return undefined
  }

  /**
   * 处理一条通过去重的事件。同步段（命令识别、窗口过滤、固定）全部通过之后才回读引用、下载媒体——
   * 合同 §16：被忽略的消息不能留下暂存文件。
   * 例外：正文为空（只 @bot + 引用）时先把引用回读提前到固定之前（只读 API、不下载、不留暂存文件），
   * 引用也没有内容（含回读失败、已撤回、stopped）就忽略，且不固定窗口。
   */
  async function deliver(event: unknown): Promise<void> {
    const openId = await identity()
    if (openId === null || stopped) return
    const parsed = parseInbound(event, openId, config.allowedUsers)
    if (!parsed.ok) {
      if (parsed.reason === 'not-allowed') log('info', `忽略白名单外的消息（open_id: ${parsed.senderId ?? 'unknown'}）`)
      return
    }
    const inbound = parsed.inbound
    const target: Window = { chatId: inbound.chatId, threadId: inbound.threadId }

    // ---- 同步段：媒体不下载 ----
    if (inbound.text === SET_WINDOW_HERE) {
      // backend 自有的唯一命令：在 allowedUsers 过滤之后识别，不调用 input，媒体也不下载。
      pin = target
      routeMessageId = anchorOf(inbound)
      log('info', '窗口已由 /set-window-here 固定')
      sendReceipt(target, routeMessageId)
      return
    }
    if (pin !== null && !sameWindow(pin, target)) return // 其它聊天：静默忽略
    let quoted: readonly Seg[] | null = null
    if (inbound.segments.length === 0) {
      quoted = inbound.quoteId === null ? null : await loadQuote(inbound.quoteId)
      if (quoted === null) return
    }
    if (pin === null) pin = target // 首条有效输入自动固定，不发回执
    routeMessageId = anchorOf(inbound)

    // ---- 全部过滤通过后才回读、下载（合同 §16）----
    let quote: Bubble = []
    if (inbound.quoteId !== null) {
      const segments = quoted ?? (await loadQuote(inbound.quoteId)) // 正文为空时复用上面回读的结果，不二次回读
      if (segments !== null) quote = await bubbleOf(segments, inbound.quoteId)
    }
    const bubble = await bubbleOf(inbound.segments, inbound.messageId)
    if (stopped) return
    callCore(bubble, quote)
  }

  function logQuoteFailure(detail: string): void {
    warn(`引用回读失败（${detail}），只发送正文。回读被引用消息需要读消息权限，参考实现申请的是 im:message:readonly`)
  }

  /**
   * 回读被引用消息并切成段（文字在前、媒体引用在后）；读不到、超时、被引用消息不是
   * text / post / image / file 或已撤回时返回 null（调用方据此省略 quote）。
   */
  async function loadQuote(messageId: string): Promise<readonly Seg[] | null> {
    let body: unknown
    try {
      body = await bounded(messageApi().get({ path: { message_id: messageId } }), QUOTE_TIMEOUT_MS)
    } catch (error) {
      if (!(error instanceof WaitAbort && error.reason === 'stopped')) {
        logQuoteFailure(error instanceof WaitAbort ? `超过 ${QUOTE_TIMEOUT_MS} 毫秒未返回` : describeFailure(classifyFailure(error)))
      }
      return null
    }
    if (numOf(prop(body, 'code')) !== 0) {
      logQuoteFailure(describeFailure(classifyFailure(body)))
      return null
    }
    const items = prop(prop(body, 'data'), 'items')
    return quoteSegments(Array.isArray(items) ? items[0] : undefined)
  }

  /** 把一段文字接进气泡尾部：与前一个 text 部件合并，保证不出现连续 text（合同 §16）。 */
  function pushText(parts: BubblePart[], text: string): void {
    const last = parts.at(-1)
    if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
    else parts.push({ type: 'text', text })
  }

  /** 下载失败的部件留下的占位文字（合同 §5）；原因只进日志。 */
  function downloadPlaceholder(seg: MediaRef): string {
    return seg.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${seg.name ?? '未命名'}: 平台不支持下载]`
  }

  /**
   * 按段的顺序产部件：文字段原样；媒体段下载；任一失败只让该段变成一行占位文字，与前面的文字合并。
   */
  async function bubbleOf(segments: readonly Seg[], messageId: string): Promise<Bubble> {
    const parts: BubblePart[] = []
    for (const seg of segments) {
      if (stopped) break
      if (seg.kind === 'text') {
        pushText(parts, seg.text)
        continue
      }
      try {
        parts.push(await load(seg, messageId))
      } catch (error) {
        // stop() 以 Error('stopped') 销毁在途流（图片 for-await / 文件 stage 都会这样抛出）：不是故障，不记日志。
        if (stopped) break
        warn(`inbound ${seg.kind} ${seg.key} download failed (${reasonOf(error)})`)
        pushText(parts, downloadPlaceholder(seg))
      }
    }
    return parts
  }

  /** 下载一个媒体段成部件：图片整读成字节（media.md §4.1）；文件的下载流原样交给核心 stage，不聚合。 */
  async function load(ref: MediaRef, messageId: string): Promise<BubblePart> {
    const { stream, contentType } = await openResource(messageId, ref)
    if (ref.kind === 'image') {
      const chunks: Uint8Array[] = []
      for await (const chunk of stream as AsyncIterable<Uint8Array>) chunks.push(chunk)
      return { type: 'image', data: Buffer.concat(chunks), ...(contentType === '' ? {} : { mediaType: contentType }) }
    }
    const path = await stage(ref.name ?? 'file', stream)
    return ref.name === undefined ? { type: 'file', path } : { type: 'file', path, name: ref.name }
  }

  /** 响应头阶段：bounded 盖住；失败归一成带错误码的 Error。 */
  async function fetchResource(messageId: string, ref: MediaRef): Promise<LarkResource> {
    try {
      return await bounded(
        v1().messageResource.get({ path: { message_id: messageId, file_key: ref.key }, params: { type: ref.kind } }),
        DOWNLOAD_TIMEOUT_MS,
      )
    } catch (error) {
      if (error instanceof WaitAbort && error.reason === 'stopped') throw error
      if (error instanceof WaitAbort) throw new Error(`下载超过 ${DOWNLOAD_TIMEOUT_MS} 毫秒未返回`)
      throw await failureOf(error)
    }
  }

  /**
   * 打开一个资源流：bounded 覆盖响应头，计时器覆盖正文（同一个截止时间）。
   * 正文超时与 stop() 都 destroy(带 Error)，让 for await / stage 以错误结束——不带 Error 的 destroy
   * 会让等待方永远悬挂（研究 §9.5）。创建流后立刻挂一个空 error 监听：destroy(带 Error) 不能变成未处理的 error 事件。
   */
  async function openResource(messageId: string, ref: MediaRef): Promise<{ stream: Readable; contentType: string }> {
    const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS
    const resource = await fetchResource(messageId, ref)
    const stream = resource.getReadableStream()
    stream.on('error', () => {})
    active.add(stream)
    const timer = setTimeout(() => stream.destroy(new Error(`下载超过 ${DOWNLOAD_TIMEOUT_MS} 毫秒未完成`)), Math.max(0, deadline - Date.now()))
    timer.unref()
    stream.once('close', () => {
      active.delete(stream)
      clearTimeout(timer)
    })
    const contentType = String(resource.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
    return { stream, contentType }
  }

  // ---- 出站（设计 §5.2～§5.4、§13.6、§13.7）----

  function routesFor(target: Target, body: MessageBody, withFallback: boolean): Route[] {
    const create: Route = {
      label: 'create',
      call: () => messageApi().create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target.chatId, ...body },
      }),
    }
    if (target.threadId === null) return [create]
    const reply: Route = {
      label: 'reply',
      call: () => messageApi().reply({
        path: { message_id: target.routeMessageId },
        data: { ...body, reply_in_thread: true },
      }),
    }
    return withFallback ? [reply, create] : [reply]
  }

  /**
   * 预留发送时段：先同步记下本次的发送时刻，再等待到那一刻。并发进入的两个调用
   * 会拿到不同的时刻，最小间隔不会失效（设计 §5.3）。
   */
  async function pace(chatId: string, deadline: number): Promise<void> {
    const now = Date.now()
    const previous = reservedAt.get(chatId)
    const slot = previous === undefined ? now : Math.max(now, previous + config.sendIntervalMs)
    reservedAt.set(chatId, slot)
    if (slot > now) await bounded(sleep(slot - now), deadline - Date.now())
  }

  /** 记录一次放弃的发送并返回 false：有平台错误码时带上错误码与排查提示，否则说明请求本身失败。 */
  function giveUp(label: string, route: string, failure: Failure): false {
    const detail = failure.code === null
      ? `请求失败（${failure.message}）`
      : `返回 ${describeFailure(failure)}${hintFor(failure)}`
    warn(`${label}：${route} ${detail}`)
    return false
  }

  /**
   * 发送一个物理消息：按顺序尝试路由，每条路由在限流时隔 500 毫秒重试到 maxAttempts 次。
   * 放弃的规则：
   * - 限流：重试耗尽后直接失败，不换路由；
   * - 网络错误（没有平台错误码）或超时：平台可能已经收到，直接失败，不换路由；
   * - 平台明确拒绝（返回了错误码）：换下一条路由。
   */
  async function deliverChunk(
    chatId: string,
    routes: readonly Route[],
    deadline: number,
    budgetMs: number,
    maxAttempts: number,
    label: string,
  ): Promise<boolean> {
    try {
      for (let index = 0; index < routes.length; index += 1) {
        const route = routes[index]!
        for (let attempt = 1; ; attempt += 1) {
          if (stopped) return false
          await pace(chatId, deadline)
          const remaining = deadline - Date.now()
          if (stopped || remaining <= 0) return false
          let failure: Failure
          try {
            const body = await bounded(route.call(), remaining)
            if (numOf(prop(body, 'code')) === 0) return true
            failure = classifyFailure(body)
          } catch (error) {
            if (error instanceof WaitAbort) throw error
            failure = classifyFailure(error)
          }
          if (failure.code === null) return giveUp(label, route.label, failure)
          if (failure.rateLimited) {
            if (attempt >= maxAttempts) return giveUp(label, route.label, failure)
            await bounded(sleep(RATE_LIMIT_WAIT_MS), deadline - Date.now())
            continue
          }
          if (index + 1 >= routes.length) return giveUp(label, route.label, failure)
          warn(`话题内回复失败（${describeFailure(failure)}），改发到群主时间线`)
          break
        }
      }
      return false
    } catch (error) {
      if (error instanceof WaitAbort && error.reason === 'deadline') {
        warn(`${label}：超过 ${budgetMs} 毫秒仍未完成`)
      } else if (!(error instanceof WaitAbort)) {
        warn(`${label}：${reasonOf(error)}`)
      }
      return false
    }
  }

  /** 一个文字部件按 §8.1 分段后逐条发出；false 表示某一段最终失败。 */
  async function deliverText(text: string, target: Target, deadline: number, budgetMs: number, label: string): Promise<boolean> {
    for (const chunk of segmentText(text, CHUNK_MAX_BYTES, utf8ByteLength)) {
      if (stopped) return false
      if (!(await deliverChunk(target.chatId, routesFor(target, messageBody(chunk, config.markdown), true), deadline, budgetMs, SEND_ATTEMPTS, label))) {
        return false
      }
    }
    return true
  }

  /**
   * 一次上传，不重试：data 里直接放 fs.ReadStream（SDK 把它当 multipart 文件部件流式发出；传 Buffer 是整读，
   * 传 form-data 实例会被 Object.assign 拆散——研究 §9.5）。
   */
  async function upload(kind: 'image' | 'file', stream: Readable, name: string, timeoutMs: number): Promise<string> {
    const data = kind === 'image'
      ? { image_type: 'message', image: stream }
      : { file_type: fileTypeFor(name), file_name: name, file: stream }
    let body: unknown
    try {
      body = await bounded((kind === 'image' ? v1().image : v1().file).create({ data }), timeoutMs)
    } catch (error) {
      if (error instanceof WaitAbort && error.reason === 'stopped') throw error
      throw await failureOf(error)
    }
    // SDK 返回响应体的 data（{ image_key } / { file_key }）；2xx 但 code ≠ 0 时没有 data，SDK 返回 null。
    const keyField = kind === 'image' ? 'image_key' : 'file_key'
    const code = numOf(prop(body, 'code'))
    if (code !== null && code !== 0) throw new PlatformFailure(classifyFailure(body))
    const key = nonEmpty(prop(prop(body, 'data'), keyField)) ?? nonEmpty(prop(body, keyField))
    if (key === null) throw new Error(`上传没有返回 ${keyField}`)
    return key
  }

  /**
   * 出站媒体：stat 预检（读不到、0 字节、超平台上限直接占位，不发请求）→ 流式上传 → 发一条 image / file 消息。
   * 上传失败降级为占位继续（合同 §1）；只有 stop 才让整条 send 失败。
   */
  async function sendMedia(part: MediaPart, target: Target, deadline: number, budgetMs: number): Promise<'sent' | 'placeholder' | 'gave-up'> {
    let stream: Readable | null = null
    try {
      const { size } = await stat(part.path)
      const limit = part.type === 'image' ? UPLOAD_IMAGE_MAX_BYTES : UPLOAD_FILE_MAX_BYTES
      if (size === 0) throw new Error('file is empty')
      if (size > limit) throw new Error(`file is ${size} bytes, Feishu accepts at most ${limit}`)
      const name = part.name ?? basename(part.path)
      const opened = createReadStream(part.path)
      stream = opened
      opened.on('error', () => {}) // 见 openResource：destroy(带 Error) 不能变成未处理的 error 事件
      active.add(opened)
      opened.once('close', () => active.delete(opened))
      const key = await upload(part.type, opened, name, Math.min(deadline - Date.now(), MEDIA_TIMEOUT_MS))
      const sent = await deliverChunk(target.chatId, routesFor(target, mediaBody(part.type, key), true), deadline, budgetMs, SEND_ATTEMPTS, '发送失败')
      return sent ? 'sent' : 'gave-up'
    } catch (error) {
      if (error instanceof WaitAbort) {
        if (error.reason === 'stopped') return 'gave-up'
        warn(`send ${part.type} ${part.path}: upload did not finish within ${MEDIA_TIMEOUT_MS} ms; sending a placeholder instead`)
        return 'placeholder'
      }
      warn(`send ${part.type} ${part.path} failed (${reasonOf(error)}); sending a placeholder instead`)
      return 'placeholder'
    } finally {
      // 已结束时是空操作；中途放弃时让请求随之中止（研究 §9.5）。
      if (stream !== null) stream.destroy(new Error('upload finished'))
    }
  }

  /**
   * 一条逻辑气泡按部件顺序发出：文字分段；每个媒体各成一条物理消息（飞书 image / file 消息没有 caption，
   * 不合并）；上传失败的媒体原位换成占位文字继续。文字（含占位）发不出去才返回 false。
   * 预算 = sendTimeoutMs + 每个媒体部件 MEDIA_BUDGET_MS（拍板点 1）。
   */
  async function send(bubble: unknown): Promise<boolean> {
    if (!started || stopped || pin === null || !Array.isArray(bubble)) return false
    const parts = bubble as BubblePart[]
    const budgetMs = config.sendTimeoutMs + MEDIA_BUDGET_MS * parts.filter((part) => part.type !== 'text').length
    // 输出点只在开始时读取一次：之后重新固定不影响本次发送的目标。
    const target: Target = { chatId: pin.chatId, threadId: pin.threadId, routeMessageId }
    const deadline = Date.now() + budgetMs
    for (const part of parts) {
      if (stopped) return false
      if (part.type === 'text') {
        if (!(await deliverText(part.text, target, deadline, budgetMs, '发送失败'))) return false
        continue
      }
      const outcome = await sendMedia(part as MediaPart, target, deadline, budgetMs)
      if (outcome === 'gave-up') return false
      if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(part as MediaPart), target, deadline, budgetMs, '占位发送失败'))) {
        return false
      }
    }
    return true
  }

  /** 固定回执：只发一次，不重试、不回退；失败或超时只记日志，不回滚固定（设计 §5.6）。 */
  function sendReceipt(target: Window, replyTo: string): void {
    const routes = routesFor({ ...target, routeMessageId: replyTo }, messageBody(WINDOW_REPLY_TEXT, config.markdown), false)
    const deadline = Date.now() + config.sendTimeoutMs
    void deliverChunk(target.chatId, routes, deadline, config.sendTimeoutMs, RECEIPT_ATTEMPTS, '固定回执未能送达，窗口已固定')
  }

  // ---- 生命周期（设计 §4.1、§5.5）----

  function start(): void {
    if (started) throw new Error(`${ERROR_PREFIX}backend already started`)
    if (stopped) throw new Error(`${ERROR_PREFIX}backend already stopped`)
    if (typeof sdk.Client !== 'function' || typeof sdk.EventDispatcher !== 'function' || typeof sdk.WSClient !== 'function') {
      throw new Error(`${ERROR_PREFIX}@larksuiteoapi/node-sdk does not export Client / EventDispatcher / WSClient`)
    }
    // SDK 只认它自己的 Domain 枚举值；配置里的 feishu / lark 必须先映射。
    const domainKey = config.domain === 'lark' ? 'Lark' : 'Feishu'
    const domain = sdk.Domain?.[domainKey]
    if (domain === undefined) throw new Error(`${ERROR_PREFIX}@larksuiteoapi/node-sdk does not export Domain.${domainKey}`)

    client = new sdk.Client({ appId: config.appId, appSecret: config.appSecret, domain, logger: SILENT_LOGGER })
    const dispatcher = new sdk.EventDispatcher({ logger: SILENT_LOGGER }).register({
      'im.message.receive_v1': onReceive,
    })
    ws = new sdk.WSClient({
      appId: config.appId,
      appSecret: config.appSecret,
      domain,
      logger: SILENT_LOGGER,
      // 卡住的握手在有限时间内失败后进入 SDK 的重连流程。
      handshakeTimeoutMs: config.connectTimeoutMs,
      // 半开连接在收不到任何帧时被主动断开重连。
      wsConfig: { pingTimeout: PING_TIMEOUT_SEC },
      onReady: () => log('info', '飞书长连接已就绪；收不到消息时请在开发者后台选择「使用长连接接收事件」并订阅 im.message.receive_v1'),
      onReconnecting: () => warn('飞书长连接已断开，SDK 正在重连'),
      onReconnected: () => log('info', '飞书长连接已恢复'),
      onError: (error) => warn(`飞书长连接已停止重连：${reasonOf(error)}；请重启 dsh`),
    })
    started = true
    try {
      // 立即返回，不等待连接；就绪与失败只通过上面的回调记日志。
      ws.start({ eventDispatcher: dispatcher })
    } catch (error) {
      started = false
      throw error
    }
  }

  function stop(): void {
    if (stopped) return
    stopped = true
    started = false
    stopController.abort()
    for (const stream of active) stream.destroy(new Error('stopped'))
    active.clear()
    const closing = ws
    ws = null
    try {
      closing?.close({ force: true })
    } catch (error) {
      warn(`关闭长连接失败：${reasonOf(error)}`)
    }
  }

  return { start, stop, send }
}
