// dingtalk backend 的有状态部分（设计 §4、§5）：Stream 连接循环、回调处理（ACK、去重、白名单）、
// 固定窗口、经 sessionWebhook 的发送、固定回执、停止。
//
// SDK 由调用方注入（index.ts 传入动态导入的真实 SDK，测试传入 fake）；本文件不导入 SDK，
// 只依赖下面按用到的部分声明的结构类型。fetch 同样由调用方注入。

import { segmentText } from '../../shared/src/segment.js'
import type { BackendConfig } from './config.js'
import { parseInbound } from './inbound.js'
import type { Inbound } from './inbound.js'
import { CHUNK_MAX, classifyResponse, describeResult, messageBody, normalizeWebhook, safeCode } from './outbound.js'
import type { SendResult } from './outbound.js'
import { isRecord, nonEmpty, numOf, prop, reasonOf } from './util.js'

/** 核心注入的 logger（合同 §1：只有 info 与 warn 两级）。 */
export interface Logger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}

/** 核心注入的入站回调：同步入队、永不 reject。 */
export type Input = (text: string) => void | Promise<void>

export interface Runtime {
  /** 启动后台连接循环；不等待任何网络结果。 */
  start(): void
  /** 断开连接；之后不再调用 input，在途的发送以 false 结束。 */
  stop(): void
  /** 发送一条逻辑消息：分段后逐条发往固定窗口。 */
  send(text: unknown): Promise<boolean>
}

// ---- backend 用到的 SDK 表面（结构类型；真实 SDK 与测试替身都满足）----

export interface StreamClientOptions {
  clientId: string
  clientSecret: string
  autoReconnect: boolean
  keepAlive: boolean
  debug: boolean
}

export interface StreamClient {
  readonly connected: boolean
  registerCallbackListener(topic: string, listener: (message: unknown) => void): unknown
  connect(): Promise<void>
  disconnect(): void
  socketCallBackResponse(messageId: string, result: unknown): void
}

export interface StreamSdk {
  DWClient: new (options: StreamClientOptions) => StreamClient
  TOPIC_ROBOT: string
}

// ---- 常量 ----

const TAG = '[dsh-imi:backend:dingtalk]'
const ERROR_PREFIX = 'dsh-imi dingtalk: '
const SET_WINDOW_HERE = '/set-window-here'
/** 固定回执的文本：每个 backend 各自复制一份（backends/README.md §4）。 */
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'
/** 去重集合最多保留的 msgId 数量。 */
const SEEN_MAX = 1000
/** 轮询 SDK 连接状态的间隔。 */
const POLL_MS = 500
/** 连接失败后的重试间隔；之后固定为最后一项。 */
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000] as const

/** 一次等待被提前结束：stop() 或预算到期。 */
class WaitAbort extends Error {
  constructor(readonly reason: 'stopped' | 'deadline') {
    super(reason)
    this.name = 'WaitAbort'
  }
}

/** 回复目标：固定窗口最新一条被接受的消息所带的 sessionWebhook。 */
interface Target {
  readonly webhook: string
  readonly expiresAt: number | null
}

/** 固定窗口（输出点）：聊天身份 + 回复目标。 */
interface Pin {
  readonly conversationId: string
  target: Target
}

/**
 * 创建 runtime。不做任何网络操作；调用 start() 后才开始连接。
 * @param params.config - 已解析的 backend 配置。
 * @param params.logger - 核心注入的 logger。
 * @param params.input - 核心注入的入站回调。
 * @param params.sdk - 已加载的 SDK 模块（或测试替身）。
 * @param params.fetchImpl - 用来向 sessionWebhook 发请求的 fetch（测试替身可注入）。
 */
export function createRuntime(params: {
  config: BackendConfig
  logger: Logger
  input: Input
  sdk: StreamSdk
  fetchImpl?: typeof fetch
}): Runtime {
  const { config, logger, input, sdk } = params
  const fetchImpl = params.fetchImpl ?? globalThis.fetch
  // logger 与 input 的校验只在 index.ts 的 imi_backend_start 里做一次（合同 §1）。
  if (!isRecord(sdk)) throw new TypeError(`${ERROR_PREFIX}createRuntime: sdk is required`)
  if (typeof fetchImpl !== 'function') throw new TypeError(`${ERROR_PREFIX}createRuntime: fetch is required`)

  function log(level: 'info' | 'warn', message: string): void {
    try {
      logger[level](`${TAG} ${message}`)
    } catch {
      // 日志不能打断 backend。
    }
  }

  let started = false
  let stopped = false
  /** 当前尝试的 client；被放弃的 client 的回调靠它识别。 */
  let current: StreamClient | null = null
  /** 固定窗口：只有自动固定与 /set-window-here 写入。 */
  let pin: Pin | null = null
  const seen = new Set<string>()
  // stop() 时中止所有在途等待与请求。
  const stopController = new AbortController()
  const stopSignal = stopController.signal

  // ---- 等待 primitives ----

  /** 睡眠 `ms`；stop() 时提前结束。 */
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (stopped) {
        resolve()
        return
      }
      const done = (): void => {
        clearTimeout(timer)
        stopSignal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, Math.max(0, ms))
      timer.unref?.()
      stopSignal.addEventListener('abort', done, { once: true })
    })
  }

  /**
   * 每 POLL_MS 检查一次 `predicate`，直到它为真。超过 `deadline` 以 WaitAbort('deadline') 结束，
   * stop() 以 WaitAbort('stopped') 结束。只读 SDK 公开的字段，不碰 SDK 内部的 socket。
   */
  async function waitUntil(deadline: number, predicate: () => boolean): Promise<void> {
    for (;;) {
      if (predicate()) return
      if (stopped) throw new WaitAbort('stopped')
      const remaining = deadline - Date.now()
      if (!(remaining > 0)) throw new WaitAbort('deadline')
      await sleep(Math.min(POLL_MS, remaining))
    }
  }

  // ---- 连接循环（设计 §4.1）----

  function delayOf(failures: number): number {
    return RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)]!
  }

  /** 连接失败的原因：只取 HTTP 状态或错误对象的 code / name，不读 message（SDK 的错误来自 axios）。 */
  function connectReason(error: unknown): string {
    if (error instanceof WaitAbort && error.reason === 'deadline') return `超过 ${config.connectTimeoutMs} 毫秒未连上`
    const status = numOf(prop(error, 'status')) ?? numOf(prop(prop(error, 'response'), 'status'))
    if (status !== null) return `HTTP ${status}`
    return safeCode(prop(error, 'code') ?? prop(error, 'name'))
  }

  async function connectionLoop(): Promise<void> {
    let failures = 0
    while (!stopped) {
      let client: StreamClient | undefined
      try {
        client = new sdk.DWClient({
          clientId: config.clientId,
          clientSecret: config.clientSecret,
          autoReconnect: false,
          keepAlive: true,
          debug: false,
        })
        const attempt = client
        current = client
        client.registerCallbackListener(sdk.TOPIC_ROBOT, (message) => onCallback(attempt, message))
        let failure: unknown = undefined // connect() 的 rejection
        const deadline = Date.now() + config.connectTimeoutMs
        client.connect().then(
          () => {
            // 被放弃的尝试迟到地建好了 socket：关掉它。
            if (attempt !== current) {
              try {
                attempt.disconnect()
              } catch {
                // 迟到的清理失败无处上报。
              }
            }
          },
          (error: unknown) => {
            failure = error
          },
        )
        await waitUntil(deadline, () => attempt.connected || failure !== undefined)
        if (failure !== undefined) throw failure
        failures = 0
        log('info', '钉钉 Stream 已连接')
        // 断线、服务端要求断开、stop() 都在这里结束。
        await waitUntil(Infinity, () => !attempt.connected)
        if (!stopped) log('warn', '钉钉 Stream 连接断开，1 秒后重连')
      } catch (error) {
        if (!stopped) {
          log('warn', `钉钉 Stream 连接失败：${connectReason(error)}；${delayOf(failures)} 毫秒后重试`)
        }
      }
      if (client !== undefined && current === client) current = null
      try {
        client?.disconnect() // 清理本次的 socket（可能还不存在）
      } catch (error) {
        log('warn', `断开钉钉 Stream 连接失败：${reasonOf(error)}`)
      }
      if (stopped) break
      await sleep(delayOf(failures))
      failures += 1
    }
  }

  // ---- 入站（设计 §4.1～§4.5）----

  function rememberSeen(msgId: string): boolean {
    if (seen.has(msgId)) return false
    seen.add(msgId)
    if (seen.size > SEEN_MAX) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    return true
  }

  function callCore(text: string): void {
    try {
      const result = input(text)
      if (result instanceof Promise) void result.catch((error: unknown) => log('warn', `核心 input 失败：${reasonOf(error)}`))
    } catch (error) {
      log('warn', `核心 input 抛出异常：${reasonOf(error)}`)
    }
  }

  /** 回调 data：SDK 给的是 JSON 字符串，也兼容已经是对象的情况；其它形态返回 null。 */
  function parseData(message: unknown): Record<string, unknown> | null {
    const data = prop(message, 'data')
    if (isRecord(data)) return data
    if (typeof data !== 'string') return null
    try {
      const parsed: unknown = JSON.parse(data)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }

 /**
   * SDK 事件监听器：同步执行，先 ACK 再处理，整段不向外抛出。
   * 从收到回调到调用 input 没有 await，所以 input 的调用顺序就是消息到达顺序。
   */
  function onCallback(client: StreamClient, message: unknown): void {
    try {
      if (stopped || client !== current) return // 被放弃的 client 迟到的回调

      // ACK 在最前面：服务端收不到响应会重推（SDK 注释，约 60 秒）。
      const messageId = nonEmpty(prop(prop(message, 'headers'), 'messageId'))
      if (messageId !== null) {
        try {
          client.socketCallBackResponse(messageId, { success: true })
        } catch (error) {
          log('warn', `回调 ACK 失败：${reasonOf(error)}`)
        }
      }

      const data = parseData(message)
      if (data === null) return
      // 用量超限等情况下回调没有正文、只带这个字段。
      const errorText = nonEmpty(prop(data, 'errorMessage'))
      if (errorText !== null) {
        log('warn', `钉钉返回错误信息：${errorText}`)
        return
      }
      const msgId = nonEmpty(prop(data, 'msgId'))
      if (msgId !== null && !rememberSeen(msgId)) return

      // 设置了机器人显示名时，群聊正文里的 @名字 在这里被剔除。
      const inbound = parseInbound(data, config.botName)
      if (inbound === null) return
      if (config.allowedUsers.length > 0 && (inbound.senderId === null || !config.allowedUsers.includes(inbound.senderId))) {
        log('info', `忽略白名单外的消息（发送者 id: ${inbound.senderId ?? 'unknown'}）`)
        return
      }
      // sessionWebhook 缺失或不可信只在这里处理。
      const webhook = normalizeWebhook(inbound.webhook)
      if (webhook === null) {
        log('warn', '忽略了一条没有可信回复地址（sessionWebhook）的消息')
        return
      }
      dispatch(inbound, webhook)
    } catch (error) {
      log('warn', `处理钉钉回调失败：${reasonOf(error)}`)
    }
  }

  function dispatch(inbound: Inbound, webhook: string): void {
    if (stopped) return
    const target: Target = { webhook, expiresAt: inbound.expiresAt }

    // backend 自有的唯一命令：在白名单过滤之后、引用拼装之前识别（正文已剔除群聊里的 @名字），不调用 input。
    if (inbound.body === SET_WINDOW_HERE) {
      pin = { conversationId: inbound.conversationId, target }
      log('info', '窗口已由 /set-window-here 固定')
      sendReceipt(target)
      return
    }

    if (pin !== null && pin.conversationId !== inbound.conversationId) return // 其它聊天：静默忽略
    if (pin === null) pin = { conversationId: inbound.conversationId, target } // 首条有效输入自动固定，不发回执
    pin.target = target // 每条被接受的消息都刷新回复目标
    callCore(`${inbound.quote}${inbound.body}`)
  }

  // ---- 出站（设计 §5.1～§5.5）----

  /**
   * 向 sessionWebhook POST 一个物理消息。受 `deadline` 与 stop() 约束，永不 reject。
   */
  async function post(webhook: string, body: Record<string, unknown>, deadline: number): Promise<SendResult> {
    const remaining = deadline - Date.now()
    if (stopped) return 'stopped'
    if (remaining <= 0) return 'timeout'

    const controller = new AbortController()
    let timedOut = false
    const onStop = (): void => controller.abort(new Error('stopped'))
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('timeout'))
    }, remaining)
    timer.unref?.()
    stopSignal.addEventListener('abort', onStop, { once: true })
    try {
      const response = await fetchImpl(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      })
      const text = await response.text()
      let parsed: unknown = undefined
      if (text.trim() !== '') {
        try {
          parsed = JSON.parse(text)
        } catch {
          // 不是 JSON 的响应体按空响应处理。
        }
      }
      return classifyResponse(response.status, parsed)
    } catch (error) {
      if (stopped) return 'stopped'
      return timedOut ? 'timeout' : `network:${safeCode(prop(error, 'name'))}`
    } finally {
      clearTimeout(timer)
      stopSignal.removeEventListener('abort', onStop)
    }
  }

  async function send(text: unknown): Promise<boolean> {
    if (!started || stopped || pin === null || typeof text !== 'string') return false
    // 输出点只在开始时读取一次：之后重新固定不影响本次发送的目标。
    const target = pin.target
    const deadline = Date.now() + config.sendTimeoutMs
    // 空字符串没有分段：一条都不发，按「全部发出」返回 true。
    for (const chunk of segmentText(text, CHUNK_MAX)) {
      if (stopped) return false
      if (target.expiresAt !== null && target.expiresAt <= Date.now()) {
        log('warn', '会话 Webhook 已过期，消息未发送；在窗口里发一条新消息即可恢复')
        return false
      }
      const result = await post(target.webhook, messageBody(chunk, config.markdown), deadline)
      if (result !== 'ok') {
        if (result !== 'stopped') log('warn', `发送失败：${describeResult(result, config.sendTimeoutMs)}`)
        return false
      }
    }
    return true
  }

  /** 固定回执：只发一次，不重试；失败或超时只记日志，不回滚固定（设计 §5.5）。 */
  function sendReceipt(target: Target): void {
    const deadline = Date.now() + config.sendTimeoutMs
    void post(target.webhook, messageBody(WINDOW_REPLY_TEXT, false), deadline).then((result) => {
      if (result !== 'ok' && result !== 'stopped') {
        log('warn', `固定回执未能送达（${describeResult(result, config.sendTimeoutMs)}）；窗口已固定`)
      }
    })
  }

  // ---- 生命周期 ----

  function start(): void {
    if (started) throw new Error(`${ERROR_PREFIX}backend already started`)
    if (stopped) throw new Error(`${ERROR_PREFIX}backend already stopped`)
    if (typeof sdk.DWClient !== 'function' || typeof sdk.TOPIC_ROBOT !== 'string' || sdk.TOPIC_ROBOT.trim() === '') {
      throw new Error(
        `${ERROR_PREFIX}dingtalk-stream does not export DWClient / TOPIC_ROBOT。请在已安装的 dsh-imi 包目录执行：npm install`,
      )
    }
    started = true
    // 以 void 启动：循环外的代码一旦抛出也只记一条 warn，不会成为让进程退出的未处理 rejection。
    void connectionLoop().catch((error: unknown) => log('warn', `连接循环异常退出：${reasonOf(error)}`))
    log('info', '已启动，正在后台连接钉钉 Stream')
  }

  function stop(): void {
    if (stopped) return
    stopped = true
    started = false
    stopController.abort()
    const closing = current
    current = null
    try {
      closing?.disconnect() // 同步关闭 socket；循环在下一次检查时退出
    } catch (error) {
      log('warn', `断开钉钉 Stream 连接失败：${reasonOf(error)}`)
    }
  }

  return { start, stop, send }
}
