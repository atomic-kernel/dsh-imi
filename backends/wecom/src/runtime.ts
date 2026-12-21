// WeCom backend runtime: SDK lifecycle and events, dedupe, the pinned window
// (output point), the per-chat send budget, inbound media download on the
// arrival-order chain, `send`, the window receipt and `stop` (design §3.3,
// §3.7, §4, §11).

import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder } from '../../shared/src/bubble.js'
import { parseInbound, sameTarget, contentDispositionName, type MediaRef, type Parsed, type Target } from './inbound.js'
import {
  TAG,
  describeSendFailure,
  reasonOf,
  type Clock,
  type WecomClient,
  type WecomFrame,
  type WecomLogger,
} from './platform.js'
import { decryptCbc, decryptStreamCbc, parseAesKey } from './crypto.js'
import { segmentText, utf8ByteLength } from '../../shared/src/segment.js'
import type { WecomConfig } from './config.js'

/** Longest physical message, in UTF-8 bytes (design §7.1). */
export const MAX_CHUNK_BYTES = 20_000
/** Total budget of one `send` or one receipt, covering segments, budget waits and acks (design §4.4). */
export const SEND_DEADLINE_MS = 60_000
/** Added to a send's deadline per media part: `stat` + whole read + upload + media message (design §11.6). */
export const MEDIA_BUDGET_MS = 120_000
/** Cap on one `uploadMedia` call, which the SDK offers no way to abort (design §11.6). */
export const UPLOAD_TIMEOUT_MS = 120_000
/** Whole download (headers and body) allowed per inbound media (design §11.4). */
export const DOWNLOAD_TIMEOUT_MS = 60_000
/** The platform's upload limits, which bound the whole-file exception of contract §1 (research §9.4). */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const FILE_MAX_BYTES = 20 * 1024 * 1024
/** The platform's minimum `total_size` (research §9.4). */
export const MIN_UPLOAD_BYTES = 5
/** Local send budget per chat, below the platform's 30 per minute and 1000 per hour (design §4.2). */
export const SENDS_PER_MINUTE = 25
export const SENDS_PER_HOUR = 900
/** Room a send must leave for the platform ack after a budget wait (the SDK gives up on an ack after 5 s). */
const ACK_MARGIN_MS = 5_000
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
/** Inbound message ids remembered for dedupe. */
const SEEN_LIMIT = 1000
/** Copied per backend on purpose (backends/README.md §4). */
const WINDOW_RECEIPT_TEXT = '[窗口] 已固定在此处。'
/** `code` of the SDK error raised once it has given up on authenticating. */
const AUTH_EXHAUSTED = 'WS_AUTH_FAILURE_EXHAUSTED'
/** Start of the SDK's message for one failed auth attempt (a plain `Error` without a code). */
const AUTH_FAILURE_PREFIX = 'Authentication failed'
/** How a raced call ends when `stop()` wins. */
const STOPPED = Symbol('stopped')

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => {
    let timer: NodeJS.Timeout | undefined
    const promise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
      timer.unref?.()
    })
    return { promise, cancel: () => clearTimeout(timer) }
  },
}

export type CreateClient = (config: WecomConfig, logger: WecomLogger) => Promise<WecomClient>
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface RuntimeOptions {
  config: WecomConfig
  logger: WecomLogger
  /** The core's inbound callback; called in arrival order (on the inbound chain). */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** The core's inbound staging (contract §16); files are handed over as a decrypted stream. */
  stage: StageFn
  createClient: CreateClient
  /** Test seam; defaults to the real clock. */
  clock?: Clock
  /** Test seam; defaults to the global `fetch`. Only inbound downloads go through it. */
  fetch?: FetchLike
  downloadTimeoutMs?: number
  mediaBudgetMs?: number
  uploadTimeoutMs?: number
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  send(bubble: Bubble): Promise<boolean>
}

/** An accepted message as `parseInbound` describes it. */
type InputParsed = Extract<Parsed, { kind: 'input' }>
/** The outbound image / file parts: the variants that carry a host path. */
type MediaPart = Extract<BubblePart, { path: string }>

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

export function createRuntime(options: RuntimeOptions): Runtime {
  const { config, logger, input, stage, createClient, clock = realClock } = options
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const downloadTimeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS
  const mediaBudgetMs = options.mediaBudgetMs ?? MEDIA_BUDGET_MS
  const uploadTimeoutMs = options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS

  let client: WecomClient | null = null
  let started = false
  let stopped = false
  /** The pinned window: the only output point. */
  let pin: Target | null = null
  const seen = new Set<string>()
  /** Send attempts per chat within the last hour, oldest first. Failed attempts count too. */
  const attempts = new Map<string, number[]>()

  let signalStop: () => void = () => {}
  /** Resolved by `stop()`; races every send so in-flight work settles at once. */
  const stoppedPromise = new Promise<void>((resolve) => {
    signalStop = resolve
  })
  /** Aborted by `stop()`; ends the inbound download in flight. */
  const inboundAbort = new AbortController()
  /** Accepted messages are handled one at a time on this chain, so downloads cannot reorder them; it never rejects. */
  let inboundTail: Promise<void> = Promise.resolve()
  /** Set by a failed auth attempt: the SDK's next `reconnecting` is its auth retry, not a network drop. */
  let authRetryPending = false

  const log = {
    info: (message: string): void => logger.info(`${TAG} ${message}`),
    warn: (message: string): void => logger.warn(`${TAG} ${message}`),
  }

  function remember(id: string): void {
    seen.add(id)
    if (seen.size > SEEN_LIMIT) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
  }

  function callInput(bubble: Bubble, quote?: Bubble): void {
    let result: unknown
    try {
      result = input(bubble, quote)
    } catch (error) {
      log.warn(`核心 input 抛出异常：${reasonOf(error)}`)
      return
    }
    // The core promises `input` never rejects; this only keeps a stray
    // rejection from becoming an unhandled one.
    if (isPromiseLike(result)) void Promise.resolve(result).catch((error) => log.warn(`核心 input 失败：${reasonOf(error)}`))
  }

  /** The stored send attempts of `chatId` within the last hour, oldest first (pruned in place). */
  function attemptsOf(chatId: string): number[] {
    const now = clock.now()
    const stamps = (attempts.get(chatId) ?? []).filter((stamp) => now - stamp < HOUR_MS)
    attempts.set(chatId, stamps)
    return stamps
  }

  function attemptsWithinMinute(chatId: string): number[] {
    const now = clock.now()
    return attemptsOf(chatId).filter((stamp) => now - stamp < MINUTE_MS)
  }

  /**
   * Take a send slot for `chatId` (design §4.2). Within the budget: record the
   * attempt at once. Over it: wait for the oldest attempt to age out, unless
   * that wait leaves no room for the platform ack before `deadline`.
   */
  async function waitForSlot(chatId: string, deadline: number): Promise<boolean> {
    const hour = attemptsOf(chatId)
    const minute = attemptsWithinMinute(chatId)
    let waitMs = 0
    if (minute.length >= SENDS_PER_MINUTE) waitMs = MINUTE_MS - (clock.now() - (minute[0] as number))
    else if (hour.length >= SENDS_PER_HOUR) waitMs = HOUR_MS - (clock.now() - (hour[0] as number))
    if (waitMs > 0) {
      if (clock.now() + waitMs + ACK_MARGIN_MS > deadline) {
        log.warn(`发送预算已满（该会话最近 60 秒已尝试发送 ${minute.length} 条，最近 1 小时 ${hour.length} 条），本次发送等不到名额，放弃`)
        return false
      }
      await clock.sleep(waitMs).promise
      if (stopped) return false
    }
    attemptsOf(chatId).push(clock.now())
    return true
  }

  // ---- inbound (design §11.4, §11.5) ----

  /** Text (when non-empty) first, media in order after; a placeholder merges with the text before it (contract §16: no two adjacent text parts). */
  function toBubble(text: string, media: readonly BubblePart[]): Bubble {
    const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
    for (const part of media) {
      const last = parts.at(-1)
      if (part.type === 'text' && last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${part.text}` }
      else parts.push(part)
    }
    return parts
  }

  /**
   * One inbound media: a bare GET on the presigned URL (no credentials,
   * research §9.1) under one clock that covers the headers and the body,
   * ended by `stop()` too. Images are read whole and decrypted (the core
   * sniffs the format); files are decrypted as a stream and handed to the
   * core's `stage`, never buffered here.
   */
  async function load(ref: MediaRef): Promise<BubblePart> {
    if (ref.url === null) throw new Error(`${ref.kind} has no https download URL`)
    const aesKey = parseAesKey(ref.aesKey)
    if (aesKey === null) throw new Error(`${ref.kind} has no usable aeskey`)
    const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])
    try {
      const response = await fetchImpl(ref.url, { method: 'GET', signal, redirect: 'follow' })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`download failed with HTTP ${response.status}`)
      }
      if (response.body === null) throw new Error('download returned no body')
      const name = contentDispositionName(response.headers.get('content-disposition')) // the only file name source (research §9.1)
      if (ref.kind === 'image') {
        const data = decryptCbc(new Uint8Array(await response.arrayBuffer()), aesKey)
        return name === undefined ? { type: 'image', data } : { type: 'image', data, name }
      }
      const path = await stage(name ?? 'file', decryptStreamCbc(response.body, aesKey))
      return { type: 'file', path, name: name ?? 'file' }
    } catch (error) {
      if (!stopped && signal.aborted) throw new Error(`download exceeded ${downloadTimeoutMs} ms`) // tells a timeout from a platform error in the log
      throw error
    }
  }

  /** Every media of one message body, in order; one that cannot be fetched becomes a line of text, the others are unaffected. */
  async function materialize(refs: readonly MediaRef[]): Promise<BubblePart[]> {
    const parts: BubblePart[] = []
    for (const ref of refs) {
      if (stopped) break
      try {
        parts.push(await load(ref))
      } catch (error) {
        if (stopped) break // cut short by stop(): not a failure, nothing more to fetch
        log.warn(`下载入站${ref.kind === 'image' ? '图片' : '文件'}失败：${reasonOf(error)}`)
        parts.push({ type: 'text', text: ref.kind === 'image' ? '[图片: 平台不支持下载]' : '[文件: 平台不支持下载]' })
      }
    }
    return parts
  }

  /** One accepted message on the arrival-order chain: the body's media, the quote's media, then one `input`. */
  async function processInput(parsed: InputParsed): Promise<void> {
    const media = await materialize(parsed.media)
    const quoteMedia = parsed.quote === null ? [] : await materialize(parsed.quote.media)
    if (stopped) return // after stop nothing reaches the core
    callInput(toBubble(parsed.text, media), parsed.quote === null ? undefined : toBubble(parsed.quote.text, quoteMedia))
  }

  /** One inbound frame. Synchronous up to the point where the message is accepted, so filters and window pinning keep their order; downloads run on the chain. */
  function handleFrame(frame: WecomFrame): void {
    if (stopped) return
    // Dedupe comes first: a frame pushed twice is dropped before it is
    // inspected or logged, whatever the first push concluded.
    const msgid = frame?.body?.msgid
    if (typeof msgid !== 'string' || msgid === '') return
    if (seen.has(msgid)) return
    remember(msgid)

    const parsed = parseInbound(frame, config.allowedUsers, config.botName)
    if (parsed.kind === 'ignore') {
      if (parsed.reason === 'not-allowed') log.warn(`忽略白名单之外的用户 ${parsed.senderId} 发来的消息`)
      else if (parsed.reason === 'missing-fields') log.info('忽略缺少发送者或会话 id 的消息')
      return
    }
    if (parsed.kind === 'command') {
      pin = parsed.target
      log.info(`窗口已由命令固定（${parsed.target.chatType}）`)
      sendReceipt(parsed.target)
      return
    }
    if (pin !== null && !sameTarget(pin, parsed.target)) return
    if (pin === null) pin = parsed.target // bootstrap: the first valid input pins its chat

    log.info(`已接收 ${parsed.target.chatType} 消息，发送者 ${parsed.senderId}`)
    // Every filter above ran synchronously, so only accepted messages download
    // (contract §16); the chain keeps them in arrival order.
    inboundTail = inboundTail
      .then(() => processInput(parsed))
      .catch((error) => log.warn(`处理入站消息失败：${reasonOf(error)}`))
  }

  // ---- outbound (design §4, §11.6) ----

  const chatTypeOf = (target: Target): number => (target.chatType === 'group' ? 2 : 1) // 1 single (userid), 2 group; the SDK leaves it unset

  /** One platform call with a caller-built body. The SDK bounds it (5 s ack timeout, reject on disconnect); never throws. */
  async function post(target: Target, body: Record<string, unknown>): Promise<boolean> {
    if (client === null) return false // typed nullable (stop() clears it); unreachable in practice
    try {
      await client.sendMessage(target.chatId, { chat_type: chatTypeOf(target), ...body })
      return true
    } catch (reason) {
      const count = attemptsWithinMinute(target.chatId).length
      log.warn(`发送失败：${describeSendFailure(reason)}（该会话最近 60 秒已尝试发送 ${count} 条）`)
      return false
    }
  }

  /** One text as ordered physical messages (design §4.2); shared by `send` and the receipt. */
  async function deliverText(text: string, target: Target, deadline: number): Promise<boolean> {
    for (const chunk of segmentText(text, MAX_CHUNK_BYTES, utf8ByteLength)) {
      if (stopped || clock.now() >= deadline) return false
      if (!(await waitForSlot(target.chatId, deadline))) return false
      if (!(await post(target, { msgtype: 'markdown', markdown: { content: chunk } }))) return false
    }
    return true
  }

  /**
   * Race `call` against a timer of `ms` and against `stop()` (design §11.6):
   * the timer rejects, stop resolves to STOPPED. The timer is cancelled once
   * `call` settles, so nothing is left behind; the call itself goes on.
   */
  function within<T>(call: Promise<T>, ms: number, what: string): Promise<T | typeof STOPPED> {
    const timer = clock.sleep(Math.max(0, ms))
    const result = Promise.race([call, timer.promise.then(() => { throw new Error(`${what} exceeded ${ms} ms`) }), stoppedPromise.then((): typeof STOPPED => STOPPED)])
    result.then(timer.cancel, timer.cancel)
    return result
  }

  /**
   * One outbound media part (design §11.6): `stat` (unreadable, under 5 bytes
   * or over the platform's whole-file limit → placeholder, no request), whole
   * read (the exception of contract §1, bounded by that limit), the SDK's
   * three-step upload under a cap it cannot be aborted under, then one media
   * message that takes a send slot like text. Any failure becomes a
   * placeholder (contract §1); only `stop()` or the deadline give up.
   */
  async function sendMedia(part: MediaPart, target: Target, deadline: number): Promise<'sent' | 'placeholder' | 'gave-up'> {
    try {
      if (stopped || client === null || clock.now() >= deadline) return 'gave-up'
      const { size } = await stat(part.path)
      const limit = part.type === 'image' ? IMAGE_MAX_BYTES : FILE_MAX_BYTES
      if (size < MIN_UPLOAD_BYTES) throw new Error(`file is ${size} bytes, the platform needs at least ${MIN_UPLOAD_BYTES}`)
      if (size > limit) throw new Error(`file is ${size} bytes, the whole-file limit is ${limit}`)
      const bytes = await readFile(part.path) // no encoding → Buffer, which is what the SDK's chunking needs
      if (stopped || clock.now() >= deadline) return 'gave-up'
      const filename = part.name ?? basename(part.path)
      const uploaded = await within(client.uploadMedia(bytes, { type: part.type, filename }), Math.min(deadline - clock.now(), uploadTimeoutMs), 'upload')
      if (uploaded === STOPPED || stopped) return 'gave-up'
      const mediaId = uploaded.media_id
      if (typeof mediaId !== 'string' || mediaId === '') throw new Error('upload returned no media_id')
      if (clock.now() >= deadline || !(await waitForSlot(target.chatId, deadline))) return 'gave-up' // the media message takes a slot like text
      const sent = await post(target, { msgtype: part.type, [part.type]: { media_id: mediaId } })
      return sent ? 'sent' : stopped ? 'gave-up' : 'placeholder'
    } catch (error) {
      if (stopped || clock.now() >= deadline) return 'gave-up' // only stop / the deadline fail the whole send
      log.warn(`发送 ${part.type} ${part.path} 失败：${describeSendFailure(error)}；改发占位`)
      return 'placeholder'
    }
  }

  /**
   * One logical bubble in part order: text as segments, each media as its own
   * message after its upload (the platform has no caption). A media that
   * could not go out is replaced, in place, by one line of text; only that
   * text failing fails the send.
   */
  async function deliver(bubble: Bubble, target: Target, deadline: number): Promise<boolean> {
    for (const part of bubble) {
      if (stopped || clock.now() >= deadline) return false
      if (part.type === 'text') {
        if (part.text.trim() === '') continue // nothing to send (design §4.1)
        if (!(await deliverText(part.text, target, deadline))) return false
        continue
      }
      const outcome = await sendMedia(part as MediaPart, target, deadline)
      if (outcome === 'gave-up') return false
      if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(part as MediaPart), target, deadline))) return false
    }
    return true
  }

  /** Race `operation` against the deadline and `stop()`; both end it with `false` at once. */
  function bounded(operation: Promise<boolean>, deadline: number): Promise<boolean> {
    const timer = clock.sleep(Math.max(0, deadline - clock.now()))
    const result = Promise.race([operation, timer.promise.then(() => false), stoppedPromise.then(() => false)])
    // Whichever ends first cancels the deadline timer, so no timer is left behind.
    result.then(timer.cancel, timer.cancel)
    return result
  }

  /** The `/set-window-here` receipt (backends/README.md §4): one short message to the command's chat. */
  function sendReceipt(target: Target): void {
    const deadline = clock.now() + SEND_DEADLINE_MS
    void bounded(deliverText(WINDOW_RECEIPT_TEXT, target, deadline), deadline)
  }

  function onSdkError(error: unknown): void {
    if (stopped) return
    if ((error as { code?: unknown } | null)?.code === AUTH_EXHAUSTED) {
      log.warn('认证连续失败，SDK 已停止重连。请检查 Bot ID、Secret，以及机器人是否以“长连接”方式接入，然后重启 dsh')
      return
    }
    // Every failed auth attempt arrives here too; the SDK's message carries
    // the platform's errcode and errmsg.
    log.warn(`SDK 报错：${reasonOf(error)}`)
    if (error instanceof Error && error.message.startsWith(AUTH_FAILURE_PREFIX)) authRetryPending = true
  }

  return {
    async start(): Promise<void> {
      if (started || stopped) throw new Error('dsh-imi wecom: runtime already started')
      // createClient lazily imports the SDK: a missing SDK fails here.
      client = await createClient(config, logger)
      started = true
      client.on('authenticated', () => {
        authRetryPending = false
        if (!stopped) log.info('已连接并通过认证')
      })
      client.on('reconnecting', (...args) => {
        if (stopped) return
        // The SDK also reconnects after a failed auth attempt; that retry is
        // already covered by the "SDK 报错" line and is not a network drop.
        if (authRetryPending) {
          authRetryPending = false
          return
        }
        log.warn(`连接断开，SDK 正在重连（第 ${String(args[0])} 次）`)
      })
      client.on('error', (...args) => onSdkError(args[0]))
      client.on('event.disconnected_event', () => {
        if (!stopped) {
          log.warn('被另一个连接挤下线：同一组 Bot ID / Secret 只能运行一个进程。请确认没有第二个进程使用这组凭据，然后重启 dsh')
        }
      })
      client.on('message', (...args) => handleFrame(args[0] as WecomFrame))
      client.connect()
    },

    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      started = false
      signalStop() // in-flight sends and receipts settle now
      inboundAbort.abort() // the inbound download in flight ends; its message is not passed on
      const closing = client
      client = null
      try {
        closing?.disconnect() // the SDK rejects every send still waiting for an ack
      } catch (error) {
        log.warn(`断开连接失败：${reasonOf(error)}`)
      }
    },

    send(bubble: Bubble): Promise<boolean> {
      if (stopped || pin === null || !Array.isArray(bubble)) return Promise.resolve(false)
      if (bubble.length === 0) return Promise.resolve(true) // nothing to send, nothing that can fail
      // The output point is read once: a later re-pin does not redirect this send.
      const target = pin
      const deadline = clock.now() + SEND_DEADLINE_MS + mediaBudgetMs * bubble.filter((part) => part.type !== 'text').length
      return bounded(deliver(bubble, target, deadline), deadline)
    },
  }
}
