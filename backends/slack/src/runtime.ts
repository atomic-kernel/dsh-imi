// Slack backend runtime: the Socket Mode connection loop, inbound handling
// (dedupe, allowedUsers, window pinning, receipts) and outbound delivery
// (segmentation, per-channel pacing, rate limits, deadline, stop).
//
// The window (output point) is `{ channel, threadTs }`: a DM, a channel's top
// level, or one thread. It is written only by the bootstrap (first valid
// input) or by /set-window-here; input from other windows is ignored.
//
// The core calls send serially (contract §1), so delivery is a plain
// sequential async function; the /set-window-here receipt may overlap a send,
// and both go through the same pacing in `post`.

import { REQUIRED_BOT_SCOPES, SlackApiError, type AuthTestResult, type SlackApi } from './api.js'
import { HELLO_TIMEOUT_MS, openSocketMode, type SocketModeConnection, type WebSocketLike } from './socket.js'
import { neutralizeMentions, normalizeInbound } from './text.js'
import type { BackendConfig } from './config.js'
import { segmentText } from '../../shared/src/segment.js'

export const TEXT_MAX = 3900
export const SEND_DEADLINE_MS = 60_000
export const HTTP_SEND_TIMEOUT_MS = 15_000
export const HTTP_SHORT_TIMEOUT_MS = 10_000
export const MIN_POST_INTERVAL_MS = 1_000
export const RECONNECT_DELAYS_MS: readonly number[] = Object.freeze([1_000, 3_000, 5_000, 10_000, 30_000])
export const WINDOW_RECEIPT_TEXT = '[窗口] 已固定在此处。'

const TAG = '[dsh-imi:backend:slack]'
const WINDOW_COMMAND = '/set-window-here'
const SEEN_LIMIT = 1_000
/** Slack error codes that no retry can fix (docs/design/slack.md §8.1). */
const FATAL_CODES: ReadonlySet<string> = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'account_inactive',
  'token_expired',
  'not_allowed_token_type',
  'missing_scope',
  'missing_args',
])
const OPEN_FAILURE_HINT = 'check that Socket Mode is enabled and the app-level token has connections:write, or run node backends/slack/login/check.js'

export interface RuntimeLogger {
  info(message: string): void
  warn(message: string): void
}

export interface Clock {
  now(): number
  /** Resolves after `ms`, or earlier when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export interface RuntimeDeps {
  config: BackendConfig
  logger: RuntimeLogger
  /** The core's inbound callback; called synchronously from the event handler. */
  input: (text: string) => unknown
  api: SlackApi
  createWebSocket?: (url: string) => WebSocketLike
  clock?: Clock
  reconnectDelaysMs?: readonly number[]
  helloTimeoutMs?: number
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}

interface Target {
  readonly channel: string
  readonly threadTs: string | null
}

/** A connection-phase failure that reconnecting cannot fix. */
class FatalConnectionError extends Error {}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Connection-phase errors: only token, permission and configuration problems are fatal. */
function classify(error: unknown): 'transient' | 'fatal' {
  if (!(error instanceof SlackApiError)) return 'transient'
  if (FATAL_CODES.has(error.code) || error.code === 'invalid_socket_url') return 'fatal'
  return error.status === 401 || error.status === 403 ? 'fatal' : 'transient'
}

function sameWindow(a: Target, b: Target): boolean {
  return a.channel === b.channel && a.threadTs === b.threadTs
}

const defaultClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  }),
}

export function createRuntime(deps: RuntimeDeps): Runtime {
  const { config, logger, input, api } = deps
  const createWebSocket = deps.createWebSocket
  const clock = deps.clock ?? defaultClock
  const reconnectDelaysMs = deps.reconnectDelaysMs ?? RECONNECT_DELAYS_MS
  const helloTimeoutMs = deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS

  let started = false
  let stopped = false
  let botUserId: string | null = null
  let teamId = ''
  let socket: SocketModeConnection | null = null
  let reconnects = 0
  let connectionAbort = new AbortController()
  let pin: Target | null = null
  const seen = new Set<string>()
  const seenOrder: string[] = []
  const active = new Set<AbortController>()
  /** Per channel: the earliest time the next message may be posted. */
  const nextAllowed = new Map<string, number>()

  function log(level: 'info' | 'warn', message: string): void {
    logger[level](`${TAG} ${message}`)
  }
  const info = (message: string): void => log('info', message)
  const warn = (message: string): void => log('warn', message)

  function checkScopes(scopes: readonly string[]): void {
    if (scopes.length === 0) return
    const missing = REQUIRED_BOT_SCOPES.filter((scope) => !scopes.includes(scope))
    if (missing.length > 0) {
      warn(`bot token is missing Slack scopes: ${missing.join(', ')}; add them and reinstall the app`)
    }
  }

  /** auth.test: stores the bot's user id. Throws FatalConnectionError; false means a transient failure. */
  async function identify(): Promise<boolean> {
    let identity: AuthTestResult
    try {
      identity = await api.authTest({ signal: connectionAbort.signal, timeoutMs: HTTP_SHORT_TIMEOUT_MS })
    } catch (error) {
      if (stopped) return false
      if (classify(error) === 'fatal') throw new FatalConnectionError(reasonOf(error))
      warn(`could not verify the bot token (${reasonOf(error)}); will retry`)
      return false
    }
    if (identity.userId === '') throw new FatalConnectionError('auth.test returned no user_id')
    botUserId = identity.userId
    teamId = identity.teamId
    checkScopes(identity.scopes)
    return true
  }

  function nextDelay(): number {
    const last = reconnectDelaysMs.length - 1
    const delay = last < 0 ? RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1] : reconnectDelaysMs[Math.min(reconnects, last)]
    reconnects += 1
    return delay
  }

  async function runLoop(): Promise<void> {
    while (!stopped) {
      let delay = 0
      try {
        const outcome = await connectOnce()
        if (stopped || outcome === 'fatal') return
        delay = nextDelay()
      } catch (error) {
        if (stopped) return
        // An unexpected exception must not end the loop: log it and retry with backoff.
        warn(`connection loop failed (${reasonOf(error)}); will retry`)
        delay = nextDelay()
      }
      await clock.sleep(delay, connectionAbort.signal)
    }
  }

  /**
   * One connection attempt. Expected failures are logged here and reported
   * as 'retry'; 'fatal' means reconnecting cannot help.
   */
  async function connectOnce(): Promise<'fatal' | 'retry'> {
    if (botUserId === null) {
      try {
        if (!(await identify())) return 'retry'
      } catch (error) {
        warn(`fatal: ${reasonOf(error)}; fix the bot token and restart`)
        return 'fatal'
      }
    }
    if (stopped) return 'retry'

    let url: string
    try {
      url = await api.openConnection({ signal: connectionAbort.signal, timeoutMs: HTTP_SHORT_TIMEOUT_MS })
    } catch (error) {
      if (stopped) return 'retry'
      if (classify(error) === 'fatal') {
        warn(`fatal: apps.connections.open failed (${reasonOf(error)}); fix the app-level token and restart`)
        return 'fatal'
      }
      warn(`apps.connections.open failed (${reasonOf(error)}); will retry (${OPEN_FAILURE_HINT})`)
      return 'retry'
    }
    if (stopped) return 'retry'
    if (!url.startsWith('wss://')) {
      warn('fatal: apps.connections.open returned a non-wss url; check the Slack app settings and restart')
      return 'fatal'
    }

    const connection = openSocketMode(url, {
      onEvent: handleEvent,
      warn,
      ...(createWebSocket === undefined ? {} : { createWebSocket }),
      helloTimeoutMs,
    })
    socket = connection
    try {
      await connection.hello
    } catch (error) {
      socket = null
      connection.close(4000, 'connect failed')
      if (!stopped) warn(`socket connect failed (${reasonOf(error)}); will retry`)
      return 'retry'
    }
    if (stopped) {
      socket = null
      connection.close(1000, 'backend stopped')
      return 'retry'
    }
    reconnects = 0
    info(`ready as ${botUserId}${teamId === '' ? '' : ` (team ${teamId})`}`)

    const closeInfo = await connection.closed
    socket = null
    if (stopped) return 'retry'
    if (/link_disabled/iu.test(closeInfo.reason)) {
      warn('fatal: Socket Mode was disabled in the Slack app settings; re-enable it and restart')
      return 'fatal'
    }
    warn(`socket closed (${closeInfo.code}${closeInfo.reason === '' ? '' : `: ${closeInfo.reason}`}); will reconnect`)
    return 'retry'
  }

  function remember(eventId: string): void {
    seen.add(eventId)
    seenOrder.push(eventId)
    while (seenOrder.length > SEEN_LIMIT) {
      const oldest = seenOrder.shift()
      if (oldest !== undefined) seen.delete(oldest)
    }
  }

  /** Synchronous on purpose: the order of input() calls is the order of arrival. */
  function handleEvent(payload: unknown): void {
    if (stopped || botUserId === null) return
    const inbound = normalizeInbound(payload, botUserId)
    if (inbound === null || seen.has(inbound.eventId)) return
    remember(inbound.eventId)
    const target: Target = Object.freeze({ channel: inbound.channel, threadTs: inbound.threadTs })

    // 1. allowedUsers: when non-empty, the sender must be listed.
    if (config.allowedUsers.length > 0 && !config.allowedUsers.includes(inbound.senderId)) {
      warn(`ignored message from user ${inbound.senderId}: not in allowedUsers`)
      return
    }
    // 2. Backend-owned command: the body (bot mention removed) is exactly the command.
    if (inbound.body === WINDOW_COMMAND) {
      pin = target
      sendReceipt(target)
      return
    }
    // 3. Window filter: once pinned, other windows are ignored; before that, pin this one.
    if (pin !== null && !sameWindow(pin, target)) return
    pin ??= target

    // 4. Hand to core.
    info(`accepted ${inbound.direct ? 'DM' : 'channel'} message from user ${inbound.senderId}`)
    void input(inbound.body)
  }

  function sendHint(error: unknown): string {
    if (!(error instanceof SlackApiError)) return ''
    if (error.code === 'not_in_channel' || error.code === 'no_permission') return ' (invite the bot to the channel)'
    if (error.code === 'invalid_auth') return ' (check the bot token)'
    return ''
  }

  /**
   * Post one physical message, honoring the per-channel pacing and retrying
   * only on a rate limit (the platform did not create the message then).
   */
  async function post(text: string, target: Target, deadline: number, signal: AbortSignal, maxRateLimitRetries: number): Promise<boolean> {
    let retriesLeft = maxRateLimitRetries
    for (;;) {
      if (stopped || signal.aborted) return false
      // Reserve this channel's next slot before waiting, so a receipt and an
      // in-flight send that enter together get different slots.
      const at = Math.max(clock.now(), nextAllowed.get(target.channel) ?? 0)
      nextAllowed.set(target.channel, at + MIN_POST_INTERVAL_MS)
      if (at >= deadline) return false
      if (at > clock.now()) {
        await clock.sleep(at - clock.now(), signal)
        if (stopped || signal.aborted) return false
      }
      if (clock.now() >= deadline) return false

      try {
        await api.postMessage({
          channel: target.channel,
          text,
          threadTs: target.threadTs,
          mrkdwn: config.markdown,
          signal,
          timeoutMs: Math.min(HTTP_SEND_TIMEOUT_MS, deadline - clock.now()),
        })
        return true
      } catch (error) {
        if (stopped || signal.aborted) return false
        const retryAfterMs = error instanceof SlackApiError ? error.retryAfterMs : undefined
        if (retryAfterMs === undefined || retriesLeft <= 0 || clock.now() + retryAfterMs >= deadline) {
          warn(`send failed (${reasonOf(error)})${sendHint(error)}`)
          return false
        }
        retriesLeft -= 1
        warn(`rate limited; retrying in ${retryAfterMs}ms`)
        await clock.sleep(retryAfterMs, signal)
      }
    }
  }

  async function deliver(text: string, target: Target, deadline: number, signal: AbortSignal, maxRateLimitRetries: number): Promise<boolean> {
    for (const chunk of segmentText(text, TEXT_MAX)) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      if (!(await post(chunk, target, deadline, signal, maxRateLimitRetries))) return false
    }
    return true
  }

  /** Deliver one logical message with its own deadline; settles false once aborted or stopped. */
  function launch(text: string, target: Target, maxRateLimitRetries: number): Promise<boolean> {
    const controller = new AbortController()
    const timerAbort = new AbortController()
    active.add(controller)
    const deadline = clock.now() + SEND_DEADLINE_MS
    const finish = (): void => {
      active.delete(controller)
      timerAbort.abort()
    }
    const delivery = deliver(neutralizeMentions(text), target, deadline, controller.signal, maxRateLimitRetries)
    const abandoned = new Promise<boolean>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(false), { once: true })
    })
    // The only way to give up: abort the controller, at the deadline or on stop.
    void clock.sleep(SEND_DEADLINE_MS, timerAbort.signal).then(() => controller.abort(), () => {})
    return Promise.race([delivery, abandoned]).then(
      (ok) => {
        finish()
        return ok
      },
      (error: unknown) => {
        finish()
        warn(`send failed (${reasonOf(error)})`)
        return false
      },
    )
  }

  function sendReceipt(target: Target): void {
    void launch(WINDOW_RECEIPT_TEXT, target, 1).then((ok) => {
      if (!ok && !stopped) warn('window receipt was not delivered')
    })
  }

  return {
    async start(): Promise<void> {
      if (started || stopped) throw new Error('dsh-imi slack: runtime already started')
      started = true
      try {
        // A rejected bot token is a configuration error: fail the plugin load.
        // A transient failure only warns; the loop retries before connecting.
        await identify()
      } catch (error) {
        if (error instanceof FatalConnectionError) {
          throw new Error(`dsh-imi slack: the bot token was rejected (${error.message}); check the environment variable that holds it`, { cause: error })
        }
        throw error
      }
      void runLoop()
    },

    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      connectionAbort.abort()
      const current = socket
      socket = null
      current?.close(1000, 'backend stopped')
      for (const controller of active) controller.abort()
      active.clear()
    },

    send(text: string): Promise<boolean> {
      if (!started || stopped || pin === null || typeof text !== 'string') return Promise.resolve(false)
      if (text.trim() === '') return Promise.resolve(true)
      // The pinned window is read here; a later re-pin does not redirect this call.
      return launch(text, pin, Number.POSITIVE_INFINITY)
    },
  }
}
