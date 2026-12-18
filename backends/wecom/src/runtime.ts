// WeCom backend runtime: SDK lifecycle and events, dedupe, the pinned window
// (output point), the per-chat send budget, `send`, the window receipt and
// `stop` (design §3.3, §3.7, §4).

import { parseInbound, sameTarget, type Parsed, type Target } from './inbound.js'
import {
  TAG,
  describeSendFailure,
  reasonOf,
  type Clock,
  type WecomClient,
  type WecomFrame,
  type WecomLogger,
} from './platform.js'
import { segmentText, utf8ByteLength } from '../../shared/src/segment.js'
import type { WecomConfig } from './config.js'

/** Longest physical message, in UTF-8 bytes (design §7.1). */
export const MAX_CHUNK_BYTES = 20_000
/** Total budget of one `send` or one receipt, covering segments, budget waits and acks (design §4.4). */
export const SEND_DEADLINE_MS = 60_000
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

export interface RuntimeOptions {
  config: WecomConfig
  logger: WecomLogger
  /** The core's inbound callback; called synchronously in arrival order. */
  input: (text: string) => unknown
  createClient: CreateClient
  /** Test seam; defaults to the real clock. */
  clock?: Clock
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

export function createRuntime(options: RuntimeOptions): Runtime {
  const { config, logger, input, createClient, clock = realClock } = options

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

  function callInput(text: string): void {
    let result: unknown
    try {
      result = input(text)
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

  /** One platform call. The SDK bounds it (5 s ack timeout, reject on disconnect); never throws. */
  async function post(target: Target, content: string): Promise<boolean> {
    if (client === null) return false
    try {
      await client.sendMessage(target.chatId, {
        chat_type: target.chatType === 'group' ? 2 : 1, // 1 single (userid), 2 group; the SDK leaves it unset
        msgtype: 'markdown', // proactive sends have no plain-text type
        markdown: { content },
      })
      return true
    } catch (reason) {
      const count = attemptsWithinMinute(target.chatId).length
      log.warn(`发送失败：${describeSendFailure(reason)}（该会话最近 60 秒已尝试发送 ${count} 条）`)
      return false
    }
  }

  /** One logical message as ordered physical messages; shared by `send` and the receipt. */
  async function deliver(text: string, target: Target, deadline: number): Promise<boolean> {
    for (const chunk of segmentText(text, MAX_CHUNK_BYTES, utf8ByteLength)) {
      if (stopped || clock.now() >= deadline) return false
      if (!(await waitForSlot(target.chatId, deadline))) return false
      if (!(await post(target, chunk))) return false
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
    void bounded(deliver(WINDOW_RECEIPT_TEXT, target, deadline), deadline)
  }

  /** One inbound frame. Synchronous from entry to `input()`, so arrival order is kept. */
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
    callInput(parsed.text)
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
      const closing = client
      client = null
      try {
        closing?.disconnect() // the SDK rejects every send still waiting for an ack
      } catch (error) {
        log.warn(`断开连接失败：${reasonOf(error)}`)
      }
    },

    send(text: string): Promise<boolean> {
      if (stopped || pin === null) return Promise.resolve(false)
      if (typeof text !== 'string') return Promise.resolve(false)
      if (text.trim() === '') return Promise.resolve(true)
      // The output point is read once: a later re-pin does not redirect this send.
      const target = pin
      const deadline = clock.now() + SEND_DEADLINE_MS
      return bounded(deliver(text, target, deadline), deadline)
    },
  }
}
