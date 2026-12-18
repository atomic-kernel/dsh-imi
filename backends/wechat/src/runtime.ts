// WeChat backend runtime: the long-poll loop, inbound filtering, window
// pinning, the reply-budget gate, segmented sending and stop (design §3–§4).
//
// The runtime never imports the HTTP client: `api` is injected, so tests run
// it against a fake. The core serializes `send` calls (contract §1), so there
// is no queue here; call order is bubble order.

import { segmentText } from '../../shared/src/segment.js'
import { describeError, ilinkCodeOf, IlinkError } from './api.js'
import { CREDENTIALS_ENV, LOGIN_COMMAND } from './config.js'
import type { BackendConfig } from './config.js'
import type { Credentials } from './config.js'
import { escapeAngleBrackets, extractBody, idString, isRecord, isWindowCommand, quoteBlock } from './text.js'
import type { IlinkApi } from './api.js'

/** `sendmessage` calls allowed after one user message (an observed value, not a platform promise). */
export const REPLY_BUDGET = 10
/** Segment limit in UTF-16 code units (design §7.1). */
export const TEXT_MAX = 1800
/** Total budget of one `send`, receipt or notice. */
export const SEND_DEADLINE_MS = 60_000
/** Timeout of one `sendmessage` request. */
export const HTTP_SEND_TIMEOUT_MS = 15_000
/**
 * A message created this long before startup or earlier was received while dsh was not
 * running and is dropped. The margin tolerates a clock offset between this machine and
 * the platform; the WhatsApp backend uses the same one.
 */
export const STARTUP_SKEW_MS = 60_000
const NOTIFY_TIMEOUT_MS = 10_000
const NOTIFY_STOP_TIMEOUT_MS = 3_000
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
/** An empty poll that returns faster than this is not a real long poll: do not spin. */
const EMPTY_POLL_MIN_MS = 1_000
const SENT_CACHE_SIZE = 200
const TAG = '[dsh-imi:backend:wechat]'

const SET_WINDOW_HERE = '/set-window-here'
/** Copied per backend on purpose (backends/README.md §4). */
const WINDOW_RECEIPT = '[窗口] 已固定在此处。'
/** Sent first when the user's next message opens a closed gate (design §4.3). */
export const NOTICE_TEXT = Object.freeze({
  budget: '[微信] 上一轮有回复没能发出：微信对一条消息最多回复约 10 条。',
  rejected: '[微信] 上一轮有回复没能发出：微信拒绝了发送（回复太多，或距离上一条消息太久）。',
})
const STALE_HINT = `请重启 dsh；仍然失败时重新运行 ${LOGIN_COMMAND}，用它的输出替换环境变量 ${CREDENTIALS_ENV} 后再启动`

export interface RuntimeLogger {
  info(message: string): void
  warn(message: string): void
}

export interface Clock {
  now(): number
  /** Resolves after `ms`, or earlier when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}

export interface RuntimeDeps {
  config: BackendConfig
  credentials: Credentials
  logger: RuntimeLogger
  /** The core's inbound callback: sync enqueue, never rejects. */
  input: (text: string) => void | Promise<void>
  /** The platform calls the runtime makes; tests inject a fake with the same shape. */
  api: Pick<IlinkApi, 'getUpdates' | 'sendText' | 'notifyStart' | 'notifyStop'>
  /** Test seam; defaults to the real clock. */
  clock?: Clock
}

/** Why sends are currently blocked until the pinned user's next message (or a restart). */
type Gate = 'budget' | 'rejected' | 'stale'

/** Output point snapshot taken when a `send` starts: the user and the token to reply with. */
interface Target {
  userId: string
  contextToken: string | undefined
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise<void>((resolveSleep) => {
    if (signal?.aborted) {
      resolveSleep()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolveSleep()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  }),
}

/** True when `error` is the platform's rejection with this business code (for example `-2`). */
function isRejection(error: unknown, providerCode: string): boolean {
  return error instanceof IlinkError && error.code === 'rejected' && error.providerCode === providerCode
}

/** A batch may arrive out of order: sort by `seq`, then `create_time_ms`; ties keep their order. */
function orderMessages(msgs: unknown[]): unknown[] {
  const number = (value: unknown, key: string): number => Number((value as Record<string, unknown> | null)?.[key])
  return msgs.slice().sort((a, b) => {
    const seqA = number(a, 'seq')
    const seqB = number(b, 'seq')
    if (Number.isFinite(seqA) && Number.isFinite(seqB) && seqA !== seqB) return seqA - seqB
    const timeA = number(a, 'create_time_ms')
    const timeB = number(b, 'create_time_ms')
    if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) return timeA - timeB
    return 0
  })
}

/** `create_time_ms` in milliseconds; `null` when the field is missing or is not a finite number. */
function createTimeMs(message: unknown): number | null {
  const value = isRecord(message) ? message.create_time_ms : undefined
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function createRuntime(deps: RuntimeDeps): Runtime {
  const { credentials, input, api } = deps
  const clock = deps.clock ?? realClock
  // Messages created before this instant reached the platform while dsh was not running (design §4).
  const cutoffMs = clock.now() - STARTUP_SKEW_MS
  // An empty allow-list means "whoever scanned the QR code" (design §12.1).
  const allowedUsers = deps.config.allowedUsers.length > 0 ? deps.config.allowedUsers : [credentials.ownerUserId]
  const baseUrl = credentials.baseUrl
  const botToken = credentials.botToken

  let started = false
  let stopped = false
  /** The `getupdates` cursor. Memory only: every run starts from an empty one. */
  let cursor = ''
  /** The pinned private chat (the other user's id); the output point. Memory only. */
  let pin: string | null = null
  /** The pinned user's latest `context_token`; sent back with every reply to them. */
  let contextToken: string | undefined
  /** `sendmessage` requests dispatched since the pinned user's last message. */
  let replies = 0
  let gate: Gate | null = null
  /** A notice to send first when the pinned user's next message opens the gate. */
  let pendingNotice: string | null = null
  let groupIgnoreLogged = false
  let untimedLogged = false
  /** Texts sent recently, by platform message id: the quote source when a bot message is quoted by id. */
  const sentTexts = new Map<string, string>()
  /** Abort controllers of in-flight sends, receipts and notices. */
  const active = new Set<AbortController>()
  const pollAbort = new AbortController()

  function log(level: 'info' | 'warn', message: string): void {
    try {
      deps.logger[level](`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  function closeGate(reason: Gate): void {
    if (gate === reason) return
    gate = reason
    if (reason === 'budget') log('warn', '回复名额已用完（10 条）；在用户下一条消息之前不再发送')
    else if (reason === 'rejected') log('warn', '微信拒绝了发送（ret=-2）；在用户下一条消息之前不再发送')
    else log('warn', `微信返回 -14，已停止收发；${STALE_HINT}`)
  }

  function rememberSent(messageId: string, text: string): void {
    sentTexts.set(messageId, text)
    if (sentTexts.size > SENT_CACHE_SIZE) {
      const oldest = sentTexts.keys().next().value
      if (oldest !== undefined) sentTexts.delete(oldest)
    }
  }

  function callInput(text: string): void {
    try {
      const result = input(text)
      if (result !== null && typeof result === 'object' && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).catch((error) => log('warn', `核心处理入站消息失败（${describeError(error)}）`))
      }
    } catch (error) {
      log('warn', `调用核心 input 失败（${describeError(error)}）`)
    }
  }

  // ---- inbound ----

  /** The pinned user sent a message, or pinned himself with the command: refresh token and budget, open the gate. */
  function acceptFrom(from: string, message: Record<string, unknown>): void {
    if (pin !== from) {
      pin = from
      contextToken = undefined
    }
    const token = idString(message.context_token)
    if (token !== null) contextToken = token
    if (gate === 'stale') return // -14 stays closed until dsh restarts: a new message must not resume sending
    if (gate === 'budget') pendingNotice = NOTICE_TEXT.budget
    else if (gate === 'rejected') pendingNotice = NOTICE_TEXT.rejected
    replies = 0
    gate = null
  }

  function flushPendingNotice(): void {
    const notice = pendingNotice
    pendingNotice = null
    if (notice !== null && pin !== null) sendNotice(pin, notice)
  }

  /** One inbound message, synchronously (design §3.2). */
  function handle(message: unknown): void {
    if (stopped || !isRecord(message)) return
    if (message.message_type === 2 || message.message_type === '2') return // the bot's own message
    const from = idString(message.from_user_id)
    if (from === null || from === credentials.botId) return
    if (typeof message.group_id === 'string' && message.group_id.trim() !== '') {
      if (!groupIgnoreLogged) {
        groupIgnoreLogged = true
        log('info', '已忽略群聊消息：本 backend 只支持私聊')
      }
      return
    }
    if (!allowedUsers.includes(from)) {
      log('warn', `ignored message from user ${from}: not in allowedUsers`)
      return
    }

    const body = extractBody(message)
    if (isWindowCommand(body)) { // recognized on the body, before the quote block is built
      acceptFrom(from, message)
      flushPendingNotice()
      sendNotice(from, WINDOW_RECEIPT)
      return
    }
    if (pin !== null && pin !== from) return // another chat: silently ignored
    if (body.trim() === '') return // no text: no input, and no pin
    acceptFrom(from, message) // pins the window when nothing is pinned yet
    flushPendingNotice()
    log('info', `accepted message from user ${from}`)
    callInput(`${quoteBlock(message, sentTexts)}${body}`)
  }

  async function runLoop(): Promise<void> {
    let failures = 0
    while (!stopped) {
      const began = clock.now()
      let batch: { msgs: unknown[]; cursor: string }
      try {
        batch = await api.getUpdates({ baseUrl, token: botToken, cursor, signal: pollAbort.signal })
      } catch (error) {
        if (stopped) return
        if (ilinkCodeOf(error) === 'stale') { // -14: only a restart (and maybe a new login) recovers
          closeGate('stale')
          return
        }
        failures += 1
        const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1))
        log('warn', `getupdates 失败（${describeError(error)}）；${delay}ms 后重试`)
        await clock.sleep(delay, pollAbort.signal)
        continue
      }
      if (stopped) return
      failures = 0
      if (batch.cursor !== '') cursor = batch.cursor // advance the cursor first; it lives in memory only
      let dropped = 0
      for (const message of orderMessages(batch.msgs)) {
        if (stopped) return
        const created = createTimeMs(message)
        if (created === null) {
          // Without a time the message cannot be told from backlog: it is processed rather than lost.
          if (!untimedLogged) {
            untimedLogged = true
            log('warn', '消息没有 create_time_ms，无法判断它是否在启动前到达；按新消息处理')
          }
        } else if (created < cutoffMs) {
          dropped += 1
          continue
        }
        try {
          handle(message)
        } catch (error) {
          log('warn', `处理入站消息失败（${describeError(error)}）`)
        }
      }
      if (dropped > 0) log('info', `已丢弃 ${dropped} 条启动前到达的消息；dsh 不在线时收到的消息需要重发`)
      if (batch.msgs.length === 0 && clock.now() - began < EMPTY_POLL_MIN_MS) {
        await clock.sleep(EMPTY_POLL_MIN_MS, pollAbort.signal)
      }
    }
  }

  // ---- outbound ----

  /** One `sendmessage`. Counts against the reply budget when dispatched, whatever the outcome. */
  async function post(target: Target, text: string, deadline: number, signal: AbortSignal): Promise<boolean> {
    replies += 1
    if (replies >= REPLY_BUDGET) closeGate('budget')
    if (target.contextToken === undefined) log('warn', 'sendmessage 不带 context_token：固定用户还没有发过消息')
    try {
      const result = await api.sendText({
        baseUrl,
        token: botToken,
        toUserId: target.userId,
        text,
        contextToken: target.contextToken,
        signal,
        timeoutMs: Math.max(1, Math.min(HTTP_SEND_TIMEOUT_MS, deadline - clock.now())),
      })
      if (result.messageId !== undefined) rememberSent(result.messageId, text)
      return true
    } catch (error) {
      if (isRejection(error, '-2')) closeGate('rejected')
      else if (ilinkCodeOf(error) === 'stale') closeGate('stale')
      else if (ilinkCodeOf(error) !== 'aborted') log('warn', `sendmessage 失败（${describeError(error)}）`)
      return false
    }
  }

  /** Send one logical message as ordered segments to the snapshotted target. */
  async function deliver(text: string, target: Target, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (const chunk of segmentText(text, TEXT_MAX)) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      if (gate !== null) return false // nothing reaches the platform while the gate is closed
      if (!(await post(target, escapeAngleBrackets(chunk), deadline, signal))) return false
    }
    return true
  }

  function aborted(controller: AbortController): Promise<false> {
    return new Promise((resolveAborted) => {
      if (controller.signal.aborted) {
        resolveAborted(false)
        return
      }
      controller.signal.addEventListener('abort', () => resolveAborted(false), { once: true })
    })
  }

  /**
   * The shell shared by `send`, receipts and notices: an abort controller
   * registered in `active`, a timer that aborts it at the deadline, and a race
   * that turns the abort into `false` without waiting for the request. The
   * timer is cancelled as soon as the operation settles, so a finished send
   * leaves nothing behind that could hold the process open. Never rejects.
   */
  function launch(run: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
    const controller = new AbortController()
    const timer = new AbortController()
    active.add(controller)
    void clock.sleep(SEND_DEADLINE_MS, timer.signal).then(() => controller.abort(), () => {})
    const operation = Promise.resolve()
      .then(() => run(controller.signal))
      .catch((error: unknown) => {
        log('warn', `发送异常（${describeError(error)}）`)
        return false
      })
    return Promise.race([operation, aborted(controller)]).finally(() => {
      timer.abort()
      active.delete(controller)
    })
  }

  function send(text: string): Promise<boolean> {
    if (!started || stopped || gate !== null || pin === null || typeof text !== 'string') {
      return Promise.resolve(false)
    }
    const target: Target = { userId: pin, contextToken } // the output point, snapshotted with its token
    const deadline = clock.now() + SEND_DEADLINE_MS
    return launch((signal) => deliver(text, target, deadline, signal))
  }

  /** A backend-originated bubble (receipt or notice): not awaited, failure only logs. */
  function sendNotice(userId: string, text: string): void {
    if (stopped || gate !== null) return
    const target: Target = { userId, contextToken }
    const deadline = clock.now() + SEND_DEADLINE_MS
    void launch((signal) => post(target, text, deadline, signal))
  }

  // ---- lifecycle ----

  async function start(): Promise<void> {
    if (started || stopped) throw new Error('dsh-imi wechat: runtime already started')
    try {
      // Both reference implementations notify before polling. It doubles as
      // the online credential check.
      await api.notifyStart({ baseUrl, token: botToken, timeoutMs: NOTIFY_TIMEOUT_MS })
    } catch (error) {
      if (ilinkCodeOf(error) === 'stale') {
        throw new Error(`dsh-imi wechat: 微信登录凭据无效（-14）。${STALE_HINT}`)
      }
      log('warn', `notifystart 失败（${describeError(error)}）；继续启动`)
    }
    if (stopped) return
    started = true
    log('info', '已开始轮询')
    void runLoop().catch((error) => {
      if (!stopped) log('warn', `轮询异常退出（${describeError(error)}）`)
    })
  }

  async function stop(): Promise<void> {
    if (stopped) return
    const startedBefore = started
    stopped = true
    started = false
    pollAbort.abort() // the in-flight poll ends; the loop sees `stopped` and exits
    for (const controller of active) controller.abort() // in-flight sends resolve false; notices are dropped
    active.clear()
    if (startedBefore) {
      try {
        await api.notifyStop({ baseUrl, token: botToken, timeoutMs: NOTIFY_STOP_TIMEOUT_MS })
      } catch (error) {
        log('warn', `notifystop 失败（${describeError(error)}）`)
      }
    }
  }

  return Object.freeze({ start, stop, send })
}
