// feishu backend 的有状态部分（设计 §4、§5）：连接、事件 handler、保序管道、机器人身份、
// 固定窗口、去重、发送节奏与超时、固定回执。
//
// SDK 由调用方注入（index.ts 传入动态导入的真实 SDK，测试传入 fake）；本文件不导入 SDK，
// 只依赖下面按用到的部分声明的结构类型。

import { segmentText, utf8ByteLength } from '../../shared/src/segment.js'
import type { BackendConfig } from './config.js'
import { parseInbound, quoteBlock } from './inbound.js'
import type { Inbound } from './inbound.js'
import { CHUNK_MAX_BYTES, classifyFailure, describeFailure, hintFor, messageBody } from './outbound.js'
import type { Failure } from './outbound.js'
import { isRecord, nonEmpty, numOf, prop, reasonOf } from './util.js'

/** 核心注入的 logger（合同 §1：只有 info 与 warn 两级）。 */
export interface Logger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}

/** 核心注入的入站回调：同步入队、永不 reject。 */
export type Input = (text: string) => void | Promise<void>

export interface Runtime {
  /** 构造 SDK 对象并开始连接；不等待任何网络结果。 */
  start(): void
  /** 断开连接；之后不再调用 input，在途的发送以 false 结束。 */
  stop(): void
  /** 发送一条逻辑消息：分段后逐条发往固定窗口。 */
  send(text: unknown): Promise<boolean>
}

// ---- backend 用到的 SDK 表面（结构类型；真实 SDK 与测试替身都满足）----

type SdkLogger = Record<'error' | 'warn' | 'info' | 'debug' | 'trace', (...args: unknown[]) => void>

export interface LarkMessageApi {
  create(args: unknown): Promise<unknown>
  reply(args: unknown): Promise<unknown>
  get(args: unknown): Promise<unknown>
}

export interface LarkClient {
  request(payload: { url: string; method: string }): Promise<unknown>
  im: { v1: { message: LarkMessageApi } }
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
  readonly call: (chunk: string) => Promise<unknown>
}

/**
 * 创建 runtime。不做任何网络操作；调用 start() 后才开始连接。
 * @param params.config - 已解析的 backend 配置。
 * @param params.logger - 核心注入的 logger。
 * @param params.input - 核心注入的入站回调。
 * @param params.sdk - 已加载的 SDK 模块（或测试替身）。
 */
export function createRuntime(params: {
  config: BackendConfig
  logger: Logger
  input: Input
  sdk: LarkSdk
}): Runtime {
  const { config, logger, input, sdk } = params
  // logger 与 input 的校验只在 index.ts 的 imi_backend_start 里做一次（合同 §1）。
  if (!isRecord(sdk)) throw new TypeError(`${ERROR_PREFIX}createRuntime: sdk is required`)

  function log(level: 'info' | 'warn', message: string): void {
    try {
      logger[level](`${TAG} ${message}`)
    } catch {
      // 日志不能打断 backend。
    }
  }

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

  // stop() 时中止所有在途等待。
  const stopController = new AbortController()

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

  // ---- 机器人身份（设计 §4.3）----

  async function identity(): Promise<string | null> {
    if (botOpenId === null) await loadIdentity()
    return botOpenId
  }

  function reportIdentityFailure(detail: string): void {
    log(
      'warn',
      `读取机器人身份失败：${detail}。请运行 node backends/feishu/login/check.js `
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

  // ---- 入站（设计 §4.2、§4.3、§4.6）----

  function rememberSeen(messageId: string): boolean {
    if (seen.has(messageId)) return false
    seen.add(messageId)
    if (seen.size > SEEN_MAX) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    return true
  }

  function callCore(text: string): void {
    try {
      const result = input(text)
      if (result instanceof Promise) void result.catch((error) => log('warn', `核心 input 失败：${reasonOf(error)}`))
    } catch (error) {
      log('warn', `核心 input 抛出异常：${reasonOf(error)}`)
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
        .catch((error: unknown) => log('warn', `处理消息失败：${reasonOf(error)}`))
    } catch (error) {
      log('warn', `处理事件失败：${reasonOf(error)}`)
    }
    return undefined
  }

  async function deliver(event: unknown): Promise<void> {
    const openId = await identity()
    if (openId === null || stopped) return
    const parsed = parseInbound(event, openId, config.allowedUsers)
    if (!parsed.ok) {
      if (parsed.reason === 'not-allowed') log('info', `忽略白名单外的消息（open_id: ${parsed.senderId ?? 'unknown'}）`)
      return
    }
    const inbound = parsed.inbound
    // 命令用不上引用块，跳过回读，回执也就不会被回读拖延。
    const quote = inbound.quoteId !== null && inbound.text !== SET_WINDOW_HERE ? await loadQuote(inbound.quoteId) : ''
    dispatch(inbound, quote)
  }

  function messageApi(): LarkMessageApi {
    if (client === null) throw new Error('SDK client 尚未创建')
    return client.im.v1.message
  }

  function logQuoteFailure(detail: string): void {
    log('warn', `引用回读失败（${detail}），只发送正文。回读被引用消息需要读消息权限，参考实现申请的是 im:message:readonly`)
  }

  /** 回读被引用消息并拼成引用块；读不到、超时或被引用消息不是文本时返回空串。 */
  async function loadQuote(messageId: string): Promise<string> {
    let body: unknown
    try {
      body = await bounded(messageApi().get({ path: { message_id: messageId } }), QUOTE_TIMEOUT_MS)
    } catch (error) {
      if (!(error instanceof WaitAbort && error.reason === 'stopped')) {
        logQuoteFailure(error instanceof WaitAbort ? `超过 ${QUOTE_TIMEOUT_MS} 毫秒未返回` : describeFailure(classifyFailure(error)))
      }
      return ''
    }
    if (numOf(prop(body, 'code')) !== 0) {
      logQuoteFailure(describeFailure(classifyFailure(body)))
      return ''
    }
    const items = prop(prop(body, 'data'), 'items')
    return quoteBlock(Array.isArray(items) ? items[0] : undefined)
  }

  function dispatch(inbound: Inbound, quote: string): void {
    if (stopped) return
    const target: Window = { chatId: inbound.chatId, threadId: inbound.threadId }

    // backend 自有的唯一命令：在 allowedUsers 过滤之后、引用拼装之前识别，不调用 input。
    if (inbound.text === SET_WINDOW_HERE) {
      pin = target
      routeMessageId = anchorOf(inbound)
      log('info', '窗口已由 /set-window-here 固定')
      sendReceipt(target, routeMessageId)
      return
    }

    if (pin !== null && !sameWindow(pin, target)) return // 其它聊天：静默忽略
    if (pin === null) pin = target // 首条有效输入自动固定，不发回执
    routeMessageId = anchorOf(inbound)
    callCore(`${quote}${inbound.text}`)
  }

  // ---- 出站（设计 §5.2～§5.4）----

  function routesFor(target: Target, chunk: string, withFallback: boolean): Route[] {
    const create: Route = {
      label: 'create',
      call: (text) => messageApi().create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target.chatId, ...messageBody(text, config.markdown) },
      }),
    }
    if (target.threadId === null) return [create]
    const reply: Route = {
      label: 'reply',
      call: (text) => messageApi().reply({
        path: { message_id: target.routeMessageId },
        data: { ...messageBody(text, config.markdown), reply_in_thread: true },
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
    log('warn', `${label}：${route} ${detail}`)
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
    chunk: string,
    deadline: number,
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
            const body = await bounded(route.call(chunk), remaining)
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
          log('warn', `话题内回复失败（${describeFailure(failure)}），改发到群主时间线`)
          break
        }
      }
      return false
    } catch (error) {
      if (error instanceof WaitAbort && error.reason === 'deadline') {
        log('warn', `${label}：超过 ${config.sendTimeoutMs} 毫秒仍未完成`)
      } else if (!(error instanceof WaitAbort)) {
        log('warn', `${label}：${reasonOf(error)}`)
      }
      return false
    }
  }

  async function send(text: unknown): Promise<boolean> {
    if (!started || stopped || pin === null || typeof text !== 'string') return false
    const chunks = segmentText(text, CHUNK_MAX_BYTES, utf8ByteLength)
    // 空字符串没有分片：一条都不发，按「全部发出」返回 true。
    if (chunks.length === 0) return true
    // 输出点只在开始时读取一次：之后重新固定不影响本次发送的目标。
    const target: Target = { chatId: pin.chatId, threadId: pin.threadId, routeMessageId }
    const deadline = Date.now() + config.sendTimeoutMs
    for (const chunk of chunks) {
      if (stopped) return false
      if (!(await deliverChunk(target.chatId, routesFor(target, chunk, true), chunk, deadline, SEND_ATTEMPTS, '发送失败'))) {
        return false
      }
    }
    return true
  }

  /** 固定回执：只发一次，不重试、不回退；失败或超时只记日志，不回滚固定（设计 §5.6）。 */
  function sendReceipt(target: Window, replyTo: string): void {
    const routes = routesFor({ ...target, routeMessageId: replyTo }, WINDOW_REPLY_TEXT, false)
    const deadline = Date.now() + config.sendTimeoutMs
    void deliverChunk(target.chatId, routes, WINDOW_REPLY_TEXT, deadline, RECEIPT_ATTEMPTS, '固定回执未能送达，窗口已固定')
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
      onReconnecting: () => log('warn', '飞书长连接已断开，SDK 正在重连'),
      onReconnected: () => log('info', '飞书长连接已恢复'),
      onError: (error) => log('warn', `飞书长连接已停止重连：${reasonOf(error)}；请重启 dsh`),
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
    const closing = ws
    ws = null
    try {
      closing?.close({ force: true })
    } catch (error) {
      log('warn', `关闭长连接失败：${reasonOf(error)}`)
    }
  }

  return { start, stop, send }
}
