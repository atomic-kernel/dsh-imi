// dingtalk backend 的有状态部分（设计 §4、§5、§13.4、§13.6）：Stream 连接循环、回调处理（ACK、去重、白名单）、
// 固定窗口、入站媒体在到达序链上的下载与暂存、逐部件发送（文字经 sessionWebhook、媒体经服务端 API）、固定回执、停止。
//
// SDK 由调用方注入（index.ts 传入动态导入的真实 SDK，测试传入 fake）；本文件不导入 SDK，
// 只依赖下面按用到的部分声明的结构类型。fetch 同样由调用方注入，sessionWebhook、服务端 API 与下载共用。

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder } from '../../shared/src/bubble.js'
import { segmentText } from '../../shared/src/segment.js'
import type { UploadFile } from '../../shared/src/multipart.js'
import { createApi, timedSignal } from './api.js'
import type { DingtalkApi } from './api.js'
import type { BackendConfig } from './config.js'
import { parseInbound } from './inbound.js'
import type { Inbound, MediaRef } from './inbound.js'
import {
  API_TIMEOUT_MS,
  CHUNK_MAX,
  DOWNLOAD_TIMEOUT_MS,
  FILE_MAX_BYTES,
  IMAGE_MAX_BYTES,
  MEDIA_BUDGET_MS,
  classifyResponse,
  describeResult,
  fileTypeOf,
  imageContentType,
  messageBody,
  normalizeWebhook,
  safeCode,
} from './outbound.js'
import type { RobotTarget, SendResult } from './outbound.js'
import { isRecord, nonEmpty, numOf, prop, reasonOf } from './util.js'

/** 核心注入的 logger（合同 §1：只有 info 与 warn 两级）。 */
export interface Logger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}

/** 核心入站回调（合同 §2）：一次用户气泡 = 一次调用；quote 是被引用消息的气泡（不加 `> `），两参必填、`[]` 表示空。 */
export type Input = (bubble: Bubble, quote: Bubble) => void | Promise<void>

export interface Runtime {
  /** 启动后台连接循环；不等待任何网络结果。 */
  start(): void
  /** 断开连接；之后不再调用 input，在途的下载与发送以 false 结束。 */
  stop(): void
  /** 发送一条逻辑消息：按部件顺序逐条发往固定窗口（文字经 sessionWebhook，媒体经服务端 API）。 */
  send(bubble: Bubble): Promise<boolean>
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

/**
 * 回复目标 = 固定窗口最新一条被接受的消息所带的路由信息：文字回 sessionWebhook，
 * 媒体经服务端 API 发到 conversationId（群）/ userId（单聊）。send 开始时整体快照一次。
 */
interface Target {
  readonly conversationId: string
  readonly webhook: string
  readonly expiresAt: number | null
  readonly robotCode: string | null
  readonly group: boolean
  readonly userId: string | null
}

/** 出站的 image / file 部件（只有 path 变体）。 */
type MediaPart = Extract<BubblePart, { path: string }>

/** 一次媒体发送的三种结局：发出；失败改发占位；stop / 截止放弃（整体 false，不发占位）。 */
type MediaOutcome = 'sent' | 'placeholder' | 'gave-up'

/**
 * 创建 runtime。不做任何网络操作；调用 start() 后才开始连接。
 * @param params.config - 已解析的 backend 配置。
 * @param params.logger - 核心注入的 logger。
 * @param params.input - 核心注入的入站回调。
 * @param params.stage - 核心注入的入站媒体暂存（合同 §16）。
 * @param params.sdk - 已加载的 SDK 模块（或测试替身）。
 * @param params.fetchImpl - sessionWebhook、服务端 API 与下载共用的 fetch（测试替身可注入）。
 * @param params.apiTimeoutMs / downloadTimeoutMs / mediaBudgetMs - 测试缝；缺省为 outbound.ts 的常量，不进配置。
 */
export function createRuntime(params: {
  config: BackendConfig
  logger: Logger
  input: Input
  stage: StageFn
  sdk: StreamSdk
  fetchImpl?: typeof fetch
  apiTimeoutMs?: number
  downloadTimeoutMs?: number
  mediaBudgetMs?: number
}): Runtime {
  const { config, logger, input, stage, sdk } = params
  const fetchImpl = params.fetchImpl ?? globalThis.fetch
  const downloadTimeoutMs = params.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS
  const mediaBudgetMs = params.mediaBudgetMs ?? MEDIA_BUDGET_MS
  // logger / input / stage 的校验只在 index.ts 的 imi_backend_start 里做一次（合同 §1）。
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
  /** 固定窗口（输出点）：只有自动固定与 /set-window-here 写入；每条被接受的消息刷新。 */
  let pin: Target | null = null
  const seen = new Set<string>()
  /** 被接受的消息一条处理完（含下载、stage、input）才处理下一条；永不 reject。 */
  let inboundTail: Promise<void> = Promise.resolve()
  // stop() 时中止所有在途等待、请求、下载与上传。
  const stopController = new AbortController()
  const stopSignal = stopController.signal
  const api: DingtalkApi = createApi({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    fetchImpl,
    stopSignal,
    apiTimeoutMs: params.apiTimeoutMs ?? API_TIMEOUT_MS,
  })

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

  // ---- 入站：回调与过滤（设计 §4.1～§4.5）----

  function rememberSeen(msgId: string): boolean {
    if (seen.has(msgId)) return false
    seen.add(msgId)
    if (seen.size > SEEN_MAX) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    return true
  }

  function callCore(bubble: Bubble, quote: Bubble): void {
    try {
      const result = input(bubble, quote)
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
   * SDK 事件监听器：同步执行，先 ACK 再处理，整段不向外抛出。过滤、窗口固定、命令截获都在这个同步段里
   * 完成；被接受的消息（需要下载的）排进到达序链，所以 input 的调用顺序仍是消息到达顺序。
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
    const target: Target = {
      conversationId: inbound.conversationId,
      webhook,
      expiresAt: inbound.expiresAt,
      robotCode: inbound.robotCode,
      group: inbound.group,
      userId: inbound.userId,
    }

    // backend 自有的唯一命令：在白名单过滤之后、引用拼装之前识别（正文已剔除群聊里的 @名字），不调用 input，媒体不下载。
    if (inbound.body === SET_WINDOW_HERE) {
      pin = target
      log('info', '窗口已由 /set-window-here 固定')
      sendReceipt(target)
      return
    }

    if (pin !== null && pin.conversationId !== target.conversationId) return // 其它聊天：静默忽略
    if (pin === null) log('info', '窗口已由首条有效消息固定') // 首条有效输入自动固定，不发回执
    pin = target // 每条被接受的消息都刷新回复目标

    // 全部过滤已通过，这里才开始下载（合同 §16）；链保证按到达序逐条处理。
    inboundTail = inboundTail
      .then(() => processInput(inbound))
      .catch((error: unknown) => log('warn', `处理入站消息失败：${reasonOf(error)}`))
  }

  // ---- 入站：到达序链上的下载与暂存（设计 §13.4、§13.5）----

  /** 被接受的一条消息：引用媒体 → 正文媒体 → 一次 input。 */
  async function processInput(inbound: Inbound): Promise<void> {
    const quote = inbound.quote === null ? [] : await bubbleOf(inbound.quote.text, inbound.quote.media, inbound.robotCode)
    const bubble = await bubbleOf(inbound.body, inbound.media, inbound.robotCode)
    // 正文为空时引用就是用户要说的话：两个都空才不 input（占位保证有媒体时非空）。
    if (stopped || (bubble.length === 0 && quote.length === 0)) return // stop 之后不再 input
    callCore(bubble, quote)
  }

  /** 文字（非空时）在前、媒体按序在后；任一媒体失败只让它变成一行占位文字，与前面的文字合并。 */
  async function bubbleOf(text: string, refs: readonly MediaRef[], robotCode: string | null): Promise<Bubble> {
    const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
    for (const ref of refs) {
      if (stopped) break
      try {
        parts.push(await download(ref, robotCode))
      } catch (error) {
        if (stopped) break // stop 打断的下载不记 warn
        log('warn', `下载入站${ref.kind === 'image' ? '图片' : '文件'}失败：${reasonOf(error)}`)
        pushText(parts, downloadPlaceholder(ref))
      }
    }
    return parts
  }

  /** 不出现连续 text（合同 §16）：占位与前面的文字合并。 */
  function pushText(parts: BubblePart[], text: string): void {
    const last = parts.at(-1)
    if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
    else parts.push({ type: 'text', text })
  }

  function downloadPlaceholder(ref: MediaRef): string {
    return ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? 'file'}: 平台不支持下载]`
  }

  /**
   * 一个媒体：token → POST 换下载地址 → GET。robotCode 用本条消息回调的（引用媒体的下载码属于同一个机器人）。
   * 图片整读成字节（media.md §4.1，核心按魔数嗅探）；文件把下载流原样交给核心的 stage。
   * 超时（每个媒体各自计时，覆盖整个正文）、stop、平台拒绝都抛出，由 bubbleOf 变成占位。
   */
  async function download(ref: MediaRef, robotCode: string | null): Promise<BubblePart> {
    if (ref.downloadCode === null) throw new Error(`回调没有带 ${ref.kind} 的 downloadCode`)
    if (robotCode === null) throw new Error('回调没有带 robotCode') // 不猜它等于 clientId（研究 §9.3）
    const token = await api.accessToken()
    const url = await api.fileDownloadUrl(token, ref.downloadCode, robotCode)
    const timed = timedSignal(downloadTimeoutMs, [stopSignal])
    try {
      const response = await api.openDownload(url, timed.signal)
      if (ref.kind === 'image') return { type: 'image', data: new Uint8Array(await response.arrayBuffer()) }
      const name = ref.name ?? 'file' // 官方：下载下来的名字是 *.file，名字要用回调里的 fileName
      const body = response.body
      if (body === null) throw new Error('下载没有返回正文') // 类型收窄：openDownload 已保证非空
      const path = await stage(name, body)
      return { type: 'file', path, name }
    } catch (error) {
      if (!stopped && timed.timedOut()) throw new Error(`下载超过 ${downloadTimeoutMs} 毫秒仍未完成`)
      throw error
    } finally {
      timed.dispose()
    }
  }

  // ---- 出站（设计 §5.1～§5.5、§13.6）----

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

  /** 一段文字按序发往 sessionWebhook（分段上限 CHUNK_MAX，上一条成功后才发下一条）；回执也用它。 */
  async function deliverText(text: string, target: Target, deadline: number): Promise<boolean> {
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

  async function send(bubble: unknown): Promise<boolean> {
    if (!started || stopped || pin === null || !Array.isArray(bubble)) return false
    // 输出点只在开始时读取一次：之后重新固定不影响本次发送的目标。
    const target = pin
    // 空气泡一条都不发，按「全部发出」返回 true。
    if (bubble.length === 0) return true
    // 每个媒体部件给本次 send 追加一段预算：stat + token + 上传 + 接口方式发送。
    const mediaCount = bubble.filter((part) => part.type !== 'text').length
    const deadline = Date.now() + config.sendTimeoutMs + mediaBudgetMs * mediaCount
    for (const part of bubble) {
      if (stopped) return false
      if (part.type === 'text') {
        if (!(await deliverText(part.text, target, deadline))) return false
        continue
      }
      const media = part as MediaPart
      const outcome = await sendMedia(media, target, deadline)
      if (outcome === 'gave-up') return false
      // 媒体失败原位换成占位文字继续；占位自身发不出去才算整体失败。
      if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(media), target, deadline))) return false
    }
    return true
  }

  /** stat 预检（读不到 / 0 字节 / 超平台上限 → 抛 → 占位，不发请求）→ 流式上传 → 接口方式发送。 */
  async function sendMedia(part: MediaPart, target: Target, deadline: number): Promise<MediaOutcome> {
    try {
      if (stopped || Date.now() >= deadline) return 'gave-up'
      if (target.robotCode === null) throw new Error('回调没有带 robotCode，无法经服务端 API 发送')
      if (!target.group && target.userId === null) throw new Error('单聊缺少发送者 userId（senderStaffId）：应用发布后钉钉才会返回它')
      const file = await uploadFile(part)
      const timed = timedSignal(deadline - Date.now(), [stopSignal])
      try {
        const token = await api.accessToken()
        const mediaId = await api.uploadMedia(token, part.type, file, timed.signal)
        if (stopped || Date.now() >= deadline) return 'gave-up'
        const robot: RobotTarget = target.group
          ? { robotCode: target.robotCode, group: true, openConversationId: target.conversationId }
          : { robotCode: target.robotCode, group: false, userId: target.userId ?? undefined }
        if (part.type === 'image') await api.sendRobotMessage(token, robot, 'sampleImageMsg', { photoURL: mediaId }, timed.signal)
        else await api.sendRobotMessage(token, robot, 'sampleFile', { mediaId, fileName: file.name, fileType: fileTypeOf(file.name) }, timed.signal)
        return 'sent'
      } finally {
        timed.dispose()
      }
    } catch (error) {
      if (stopped || Date.now() >= deadline) return 'gave-up' // 只有 stop / 截止 → 整体 false
      log('warn', `发送 ${part.type} ${part.path} 失败：${reasonOf(error)}；改发占位`)
      return 'placeholder'
    }
  }

  /** 出站文件：大小来自 stat（显式 Content-Length），字节在 multipart 首个 pull 时才从磁盘流式读取。 */
  async function uploadFile(part: MediaPart): Promise<UploadFile> {
    const { size } = await stat(part.path) // ENOENT 等直接抛
    if (size === 0) throw new Error('文件是空的')
    const limit = part.type === 'image' ? IMAGE_MAX_BYTES : FILE_MAX_BYTES
    if (size > limit) throw new Error(`文件有 ${size} 字节，钉钉最多接受 ${limit} 字节`)
    const name = part.name ?? basename(part.path)
    return {
      name,
      size,
      contentType: part.type === 'image' ? imageContentType(name) : 'application/octet-stream',
      open: () => createReadStream(part.path),
    }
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
    // 中止在途的 sessionWebhook 请求、token / 下载地址请求、下载与上传；链上排着的消息由 stopped 守卫跳过。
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
