// Telegram backend runtime (docs/design/telegram.md §3.1, §3.7, §4): the long
// polling loop, window pinning, the group send budget, lossless segmentation
// per send call, and stopping.
//
// Window pinning (backend contract §15): the output point is the pinned window
// (chat + forum topic), written only by the first valid input or by the
// backend-owned /set-window-here command. Input from other windows is dropped.
//
// createRuntime is injectable for tests (fake api, fake clock); the backend
// contract itself is implemented only by index.ts.

import type { BotApi, TelegramUpdate, TelegramUser } from './api.js'
import type { BackendConfig } from './config.js'
import { normalizeInbound, type Inbound, type Target } from './inbound.js'
import { segmentText } from '../../shared/src/segment.js'

// Constants (docs/design/telegram.md §5.3).
const TAG = '[dsh-imi:backend:telegram]'
const TEXT_MAX = 4000
const SEND_DEADLINE_MS = 60_000
const POLL_SECONDS = 25
const GROUP_BUDGET = 15
const BUDGET_WINDOW_MS = 60_000
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_RECEIPT_TEXT = '[窗口] 已固定在此处。'

export interface RuntimeLogger {
  info(message: string): void
  warn(message: string): void
}

export interface Clock {
  now(): number
  /** Resolves after `ms`, or earlier when `signal` is aborted. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export interface RuntimeDeps {
  config: BackendConfig
  logger: RuntimeLogger
  /** The core's inbound callback; called synchronously, never awaited. */
  input: (text: string) => unknown
  api: BotApi
  /** Test seam; defaults to the real clock. */
  clock?: Clock
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  }),
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null | undefined)?.status
  return typeof status === 'number' ? status : undefined
}

/** A getMe result must describe a bot; anything else is a platform anomaly. */
function identityOf(me: TelegramUser): TelegramUser {
  if (me === null || typeof me !== 'object' || me.is_bot !== true
      || typeof me.username !== 'string' || me.username.trim() === '') {
    throw new Error('dsh-imi telegram: getMe did not return a bot identity')
  }
  return me
}

function sameWindow(a: Target, b: Target): boolean {
  return a.chatId === b.chatId && a.threadId === b.threadId
}

/** The id after the last update of a batch, or undefined when the batch has no usable id. */
function offsetAfter(updates: TelegramUpdate[]): number | undefined {
  const last = updates.at(-1)?.update_id
  return Number.isSafeInteger(last) ? last! + 1 : undefined
}

// The arguments are validated by index.ts (context) and config.ts (config);
// createRuntime itself trusts them.
export function createRuntime({ config, logger, input, api, clock = realClock }: RuntimeDeps): Runtime {
  let started = false
  let stopped = false
  let startIdentity: TelegramUser | null = null
  let pin: Target | null = null
  // Quote anchor for outboundQuote: follows only the messages that reach input().
  let lastInput: { target: Target; messageId: number | null } | null = null
  let pollAbort: AbortController | null = null
  // Controllers of the in-flight sends and receipts; stop() aborts them all.
  const active = new Set<AbortController>()
  // chatId -> send timestamps inside the budget window.
  const sent = new Map<number, number[]>()

  function log(level: 'info' | 'warn', message: string): void {
    try {
      logger[level](`${TAG} ${message}`)
    } catch {
      // Logging must never break the backend.
    }
  }
  const info = (message: string) => log('info', message)
  const warn = (message: string) => log('warn', message)

  function handleUpdate(update: TelegramUpdate, me: TelegramUser): void {
    if (stopped) return
    const inbound = normalizeInbound(update, me)
    if (inbound === null) return

    // 1. allowedUsers: a message sent on behalf of a chat belongs to no user.
    if (config.allowedUsers.length > 0
        && (inbound.senderIsChat || !config.allowedUsers.includes(inbound.senderId))) {
      warn(`ignored message from ${inbound.senderIsChat ? 'a chat' : `user ${inbound.senderId}`}: not in allowedUsers`)
      return
    }

    // 2. Backend-owned command: the body (before quote assembly) is exactly the command.
    if (inbound.body === SET_WINDOW_HERE) {
      pin = inbound.target
      sendReceipt(inbound)
      return
    }

    // 3. Window filter: other windows are ignored; the first valid input pins.
    if (pin !== null && !sameWindow(pin, inbound.target)) return
    if (pin === null) pin = inbound.target

    // 4. Deliver: the pin is in place before input() so a synchronous reply has an output point.
    lastInput = { target: inbound.target, messageId: inbound.messageId }
    info(`accepted ${inbound.target.chatType} message from user ${inbound.senderId}`)
    input(`${inbound.quote}${inbound.body}`)
  }

  async function runLoop(signal: AbortSignal): Promise<void> {
    let failures = 0
    let me = startIdentity
    let bootstrapped = false
    let offset: number | undefined
    while (!stopped) {
      try {
        if (me === null) {
          me = identityOf(await api.getMe())
          info(`connected as @${me.username}`)
        }
        if (!bootstrapped) {
          // Skip the updates queued while the process was down: keep only the last one's id.
          const last = await api.getUpdates({ offset: -1, timeout: 0, signal })
          offset = offsetAfter(last)
          bootstrapped = true
        }
        const updates = await api.getUpdates({ offset, timeout: POLL_SECONDS, signal })
        failures = 0
        if (updates.length === 0) continue
        offset = offsetAfter(updates) // confirm before processing so the loop always advances
        for (const update of updates) {
          if (stopped) return
          try {
            handleUpdate(update, me)
          } catch (error) {
            warn(`inbound update failed (${reasonOf(error)})`)
          }
        }
      } catch (error) {
        if (stopped || signal.aborted) return
        failures += 1
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1))
        const hint = statusOf(error) === 409
          ? ' (another process may be polling with this token, or a webhook is configured)'
          : ''
        warn(`polling failed (${reasonOf(error)})${hint}; retrying in ${delay}ms`)
        await clock.sleep(delay, signal)
      }
    }
  }

  function recordSent(chatId: number): void {
    const stamps = sent.get(chatId) ?? []
    stamps.push(clock.now())
    sent.set(chatId, stamps)
  }

  /** Timestamps of the last window; drops the expired ones. */
  function recentSends(chatId: number, now: number): number[] {
    const stamps = (sent.get(chatId) ?? []).filter((stamp) => now - stamp < BUDGET_WINDOW_MS)
    sent.set(chatId, stamps)
    return stamps
  }

  /**
   * Groups: wait for a slot in the per-chat budget. False when the wait would
   * exceed the deadline, or when the runtime stopped while waiting.
   */
  async function waitForGroupSlot(chatId: number, deadline: number, signal: AbortSignal): Promise<boolean> {
    const now = clock.now()
    const stamps = recentSends(chatId, now)
    if (stamps.length >= GROUP_BUDGET) {
      const waitMs = BUDGET_WINDOW_MS - (now - stamps[0]!) + 50
      if (now + waitMs >= deadline) {
        warn(`send budget for chat ${chatId} is exhausted; giving up`)
        return false
      }
      await clock.sleep(waitMs, signal)
    }
    return !stopped && !signal.aborted
  }

  /** Send one physical message; only a 429 is retried (docs/design/telegram.md §4.3). */
  async function sendChunk(chunk: string, target: Target, replyToMessageId: number | null, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (;;) {
      if (stopped || signal.aborted) return false
      const remaining = deadline - clock.now()
      if (remaining <= 0) {
        warn('send deadline exceeded before a chunk could be sent; giving up')
        return false
      }
      try {
        await api.sendMessage({
          chatId: target.chatId,
          text: chunk,
          messageThreadId: target.threadId,
          replyToMessageId,
          signal,
          timeoutMs: remaining,
        })
        recordSent(target.chatId)
        return true
      } catch (error) {
        if (stopped || signal.aborted) return false
        if (statusOf(error) !== 429 || typeof (error as { retryAfter?: unknown }).retryAfter !== 'number') {
          warn(`send failed (${reasonOf(error)})`)
          return false
        }
        const waitMs = ((error as { retryAfter: number }).retryAfter + 1) * 1000
        if (clock.now() + waitMs >= deadline) {
          warn(`rate limited; giving up because waiting ${waitMs}ms would exceed the deadline`)
          return false
        }
        warn(`rate limited; retrying in ${waitMs}ms`)
        await clock.sleep(waitMs, signal)
      }
    }
  }

  /** One logical message as ordered physical messages, all or nothing more. */
  async function deliver(text: string, target: Target, replyToMessageId: number | null, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (const [index, chunk] of segmentText(text, TEXT_MAX).entries()) {
      if (stopped || signal.aborted) return false
      if (target.chatType !== 'private' && !(await waitForGroupSlot(target.chatId, deadline, signal))) return false
      if (!(await sendChunk(chunk, target, index === 0 ? replyToMessageId : null, deadline, signal))) return false
    }
    return true
  }

  // The fixed-window receipt: sent on its own, with the same deadline and
  // budget rules as a send; failure only logs and never rolls back the pin.
  function sendReceipt(inbound: Inbound): void {
    const controller = new AbortController()
    active.add(controller)
    const replyToMessageId = config.outboundQuote === 'last-input' ? inbound.messageId : null
    void deliver(WINDOW_RECEIPT_TEXT, inbound.target, replyToMessageId, clock.now() + SEND_DEADLINE_MS, controller.signal)
      .then((ok) => {
        if (!ok && !stopped) warn('window receipt was not delivered')
      }, (error) => warn(`window receipt failed (${reasonOf(error)})`))
      .finally(() => active.delete(controller))
  }

  return {
    async start() {
      let me: TelegramUser | null = null
      try {
        me = await api.getMe()
      } catch (error) {
        const status = statusOf(error)
        if (status === 401 || status === 404) {
          throw new Error(`dsh-imi telegram: Telegram rejected the bot token (HTTP ${status}); generate a new token with @BotFather /token`)
        }
        warn(`getMe failed (${reasonOf(error)}); retrying in the background`)
      }
      if (me !== null) {
        startIdentity = identityOf(me)
        info(`connected as @${startIdentity.username}`)
      }
      started = true
      pollAbort = new AbortController()
      void runLoop(pollAbort.signal).catch((error) => warn(`poll loop crashed (${reasonOf(error)})`))
    },

    async stop() {
      if (stopped) return
      stopped = true
      pollAbort?.abort()
      for (const controller of active) controller.abort()
      active.clear()
    },

    send(text: string): Promise<boolean> {
      if (!started || stopped || pin === null || typeof text !== 'string') return Promise.resolve(false)
      // Same synchronous block: the target and the quote anchor are one snapshot.
      const target = pin
      const replyToMessageId = config.outboundQuote === 'last-input' && lastInput !== null && sameWindow(lastInput.target, target)
        ? lastInput.messageId
        : null
      const controller = new AbortController()
      const expiry = new AbortController()
      active.add(controller)
      let settled = false
      // Giving up has one mechanism: aborting the controller, by stop() or by the deadline.
      const giveUp = new Promise<false>((resolve) => {
        controller.signal.addEventListener('abort', () => {
          if (!stopped) warn(`send deadline of ${SEND_DEADLINE_MS}ms exceeded; giving up`)
          resolve(false)
        }, { once: true })
      })
      void clock.sleep(SEND_DEADLINE_MS, expiry.signal).then(() => {
        if (!settled) controller.abort()
      }, () => {})
      const deadline = clock.now() + SEND_DEADLINE_MS
      return Promise.race([deliver(text, target, replyToMessageId, deadline, controller.signal), giveUp])
        .then(
          (ok) => ok === true,
          (error) => {
            warn(`send failed (${reasonOf(error)})`)
            return false
          },
        )
        .finally(() => {
          settled = true
          expiry.abort()
          active.delete(controller)
        })
    },
  }
}
