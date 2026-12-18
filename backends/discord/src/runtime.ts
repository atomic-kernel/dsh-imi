// Discord backend runtime (docs/design/discord.md §3.6, §4): inbound
// handling (dedupe, allowedUsers, window pinning, the /set-window-here
// receipt) and outbound delivery (lossless segmentation, serial sending,
// rate-limit waits, a deadline per call, stopping).
//
// Window pinning (backend contract §15): the output point is the pinned
// channel (a DM, a guild text channel or a thread), written only by the first
// valid input or by the backend-owned /set-window-here command. Input from
// other channels is silently ignored.
//
// createRuntime is injectable for tests (fake api, fake gateway, fake clock);
// the backend contract itself is implemented only by index.ts.

import type { DiscordApi, DiscordUser } from './api.js'
import type { BackendConfig } from './config.js'
import type { Gateway, GatewayHandlers, GatewayUser } from './gateway.js'
import type { DiscordMessage } from './inbound.js'
import { createLogger, type Logger } from './log.js'
import { idString, normalizeInbound } from './inbound.js'
import { segmentText } from '../../shared/src/segment.js'

// Constants (docs/design/discord.md §5.3).
const TEXT_MAX = 1900
const SEND_DEADLINE_MS = 60_000
const HTTP_TIMEOUT_MS = 15_000
const HTTP_SHORT_TIMEOUT_MS = 10_000
const DEFAULT_RATE_LIMIT_WAIT_MS = 1_000
const MIN_RATE_LIMIT_WAIT_MS = 500
const SEEN_LIMIT = 1000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_RECEIPT_TEXT = '[窗口] 已固定在此处。'

export interface Clock {
  now(): number
  /** Resolves after `ms`, or earlier when `signal` is aborted. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export interface RuntimeDeps {
  config: BackendConfig
  logger: Logger
  /** The core's inbound callback; called synchronously, never awaited. */
  input: (text: string) => unknown
  api: DiscordApi
  gateway: Gateway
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
    const done = (): void => {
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

function codeOf(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'number' ? code : undefined
}

function retryAfterMsOf(error: unknown): number | undefined {
  const wait = (error as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs
  return typeof wait === 'number' && Number.isFinite(wait) && wait >= 0 ? wait : undefined
}

// The arguments are validated by index.ts (context) and config.ts (config);
// createRuntime itself trusts them.
export function createRuntime({ config, logger, input, api, gateway, clock = realClock }: RuntimeDeps): Runtime {
  const log = createLogger(logger)
  let started = false
  let stopped = false
  let botId: string | null = null
  let botIdWarned = false
  // The pinned output channel; written only by the bootstrap or the command.
  let pin: string | null = null
  // Recent message ids, oldest first: Discord may deliver an event more than once.
  const seen = new Set<string>()
  // Controllers of the in-flight sends and receipts; stop() aborts them all.
  const active = new Set<AbortController>()

  function remember(messageId: string): void {
    seen.add(messageId)
    // A Set keeps insertion order, so the first entry is the oldest.
    while (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value!)
  }

  function onReady(user: GatewayUser): void {
    if (stopped) return
    botId = idString(user.id)
    if (botId === null && !botIdWarned) {
      botIdWarned = true
      log.warn('READY did not include a bot user id; messages are ignored until the next READY')
    }
  }

  function onMessage(message: DiscordMessage): void {
    if (stopped || botId === null) return
    const messageId = idString(message.id)
    if (messageId === null || seen.has(messageId)) return
    remember(messageId)

    const inbound = normalizeInbound(message, botId)
    if (inbound === null) return

    // 1. allowedUsers: an empty list means no restriction.
    if (config.allowedUsers.length > 0 && !config.allowedUsers.includes(inbound.senderId)) {
      log.warn(`ignored message from user ${inbound.senderId}: not in allowedUsers`)
      return
    }

    // 2. The only backend-owned command: the body after stripping the bot
    //    mention, before the quote, is exactly the command. Any channel may
    //    re-pin, so this check precedes the window filter.
    if (inbound.body === SET_WINDOW_HERE) {
      pin = inbound.channelId
      log.info(`window pinned via /set-window-here (${inbound.direct ? 'DM' : 'guild'})`)
      sendReceipt(inbound.channelId)
      return
    }

    // 3. Window filter: once pinned, other channels are ignored silently;
    //    before that, the first valid input pins its own channel.
    if (pin !== null && pin !== inbound.channelId) return
    pin ??= inbound.channelId

    // 4. Hand the text to the core synchronously: the pin is in place before
    //    the core can reply from inside its input handler.
    log.info(`accepted ${inbound.direct ? 'DM' : 'guild'} message from user ${inbound.senderId}`)
    try {
      void input(`${inbound.quote}${inbound.body}`)
    } catch (error) {
      log.warn(`core input threw (${reasonOf(error)})`)
    }
  }

  function logSendFailure(error: unknown): void {
    const status = statusOf(error)
    const code = codeOf(error)
    if (status === 401) {
      log.warn('send failed: the bot token was rejected (401); check the token')
    } else if (status === 403) {
      log.warn(`send failed: forbidden (403${code === undefined ? '' : `, code ${code}`}); check the bot's permissions in the channel`)
    } else {
      log.warn(`send failed (${reasonOf(error)}${code === undefined ? '' : `, code ${code}`})`)
    }
  }

  /** Send one chunk; retries only on 429, for as long as the deadline allows. */
  async function sendChunk(chunk: string, channelId: string, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (;;) {
      if (stopped || signal.aborted) return false
      const left = deadline - clock.now()
      if (left <= 0) {
        log.warn('send deadline exceeded')
        return false
      }
      try {
        await api.createMessage({ channelId, content: chunk, signal, timeoutMs: Math.min(HTTP_TIMEOUT_MS, left) })
        return true
      } catch (error) {
        if (stopped || signal.aborted) return false
        if (statusOf(error) !== 429) {
          logSendFailure(error)
          return false
        }
        const waitMs = Math.max(MIN_RATE_LIMIT_WAIT_MS, retryAfterMsOf(error) ?? DEFAULT_RATE_LIMIT_WAIT_MS)
        if (clock.now() + waitMs >= deadline) {
          log.warn('rate limited; the wait would exceed the send deadline')
          return false
        }
        log.warn(`rate limited; retrying in ${waitMs}ms`)
        await clock.sleep(waitMs, signal)
      }
    }
  }

  async function deliver(text: string, channelId: string, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (const chunk of segmentText(text, TEXT_MAX)) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      if (!(await sendChunk(chunk, channelId, deadline, signal))) return false
    }
    return true
  }

  /**
   * Send `text` to `channelId` under one deadline. Aborting the controller is
   * the only way to give up: stop() and the deadline timer both do that, and
   * the race settles `false` at once even if the platform ignores the signal.
   */
  function launch(text: string, channelId: string): Promise<boolean> {
    const controller = new AbortController()
    active.add(controller)
    const deadline = clock.now() + SEND_DEADLINE_MS
    void clock.sleep(SEND_DEADLINE_MS, controller.signal).then(() => controller.abort())
    const aborted = new Promise<false>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(false), { once: true })
    })
    // A delivery that throws for an unforeseen reason counts as "not sent".
    return Promise.race([deliver(text, channelId, deadline, controller.signal).catch(() => false), aborted])
      .finally(() => {
        // Ends the deadline timer as well: it sleeps on this very signal.
        controller.abort()
        active.delete(controller)
      })
  }

  function sendReceipt(channelId: string): void {
    void launch(WINDOW_RECEIPT_TEXT, channelId).then((ok) => {
      if (!ok && !stopped) log.warn('the /set-window-here receipt was not sent')
    })
  }

  const handlers: GatewayHandlers = { onReady, onMessage }

  return {
    async start(): Promise<void> {
      if (started) throw new Error('dsh-imi discord: runtime already started')
      if (stopped) throw new Error('dsh-imi discord: runtime already stopped')
      let me: DiscordUser | null = null
      try {
        me = await api.getMe({ timeoutMs: HTTP_SHORT_TIMEOUT_MS })
      } catch (error) {
        // A rejected token is a configuration error: fail the plugin load.
        // Anything else (network, timeout) is left to the Gateway's retries.
        if (statusOf(error) === 401) {
          throw new Error('dsh-imi discord: the bot token was rejected (401); check the environment variable that holds it', { cause: error })
        }
        log.warn(`could not verify the bot token (${reasonOf(error)}); the Gateway connection will retry`)
      }
      if (me !== null && me.bot !== true) {
        throw new Error('dsh-imi discord: the token does not belong to a bot account')
      }
      if (stopped) return
      gateway.setHandlers(handlers)
      gateway.start()
      started = true
    },

    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      started = false
      for (const controller of active) controller.abort()
      active.clear()
      gateway.stop()
    },

    send(text: string): Promise<boolean> {
      if (!started || stopped || pin === null || typeof text !== 'string') return Promise.resolve(false)
      if (text.trim() === '') return Promise.resolve(true)
      // The output point is read here: a later re-pin only affects later sends.
      return launch(text, pin)
    },
  }
}
