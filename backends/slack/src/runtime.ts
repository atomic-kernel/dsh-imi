// Slack backend runtime: the Socket Mode connection loop, inbound handling
// (dedupe, allowedUsers, window pinning, receipts, media downloads on an
// arrival-order chain) and outbound delivery (segmentation, per-channel
// pacing, rate limits, the three-step file upload, deadline, stop).
//
// The window (output point) is `{ channel, threadTs }`: a DM, a channel's top
// level, or one thread. It is written only by the bootstrap (first valid
// input) or by /set-window-here; input from other windows is ignored.
//
// The core calls send serially (contract §1), so delivery is a plain
// sequential async function; the /set-window-here receipt may overlap a send,
// and both go through the same pacing in `post`.

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { Readable } from 'node:stream'
import { REQUIRED_BOT_SCOPES, SlackApiError, type AuthTestResult, type SlackApi } from './api.js'
import { HELLO_TIMEOUT_MS, openSocketMode, type SocketModeConnection, type WebSocketLike } from './socket.js'
import { neutralizeMentions, normalizeInbound, type Inbound, type InboundFile } from './text.js'
import type { BackendConfig } from './config.js'
import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder, textBubble } from '../../shared/src/bubble.js'
import { segmentText } from '../../shared/src/segment.js'

export const TEXT_MAX = 3900
export const SEND_DEADLINE_MS = 60_000
export const HTTP_SEND_TIMEOUT_MS = 15_000
export const HTTP_SHORT_TIMEOUT_MS = 10_000
/** One inbound medium: response headers plus the whole body (docs/design/slack.md §11.2). */
export const DOWNLOAD_TIMEOUT_MS = 60_000
/** Step ② of an upload, the byte POST (docs/design/slack.md §11.2). */
export const UPLOAD_TIMEOUT_MS = 120_000
/** What each outbound medium adds to the send deadline: stat + ① (15 s) + ② (120 s) + ③ (15 s). */
export const MEDIA_BUDGET_MS = 150_000
/** Slack's per-file limit; a larger file is never read, let alone uploaded. */
export const UPLOAD_MAX_BYTES = 1024 ** 3
export const MIN_POST_INTERVAL_MS = 1_000
export const RECONNECT_DELAYS_MS: readonly number[] = Object.freeze([1_000, 3_000, 5_000, 10_000, 30_000])
export const WINDOW_RECEIPT_TEXT = '[窗口] 已固定在此处。'
/** What a medium the backend cannot fetch becomes in the bubble; the reason only goes to the log. */
const PLACEHOLDER_IMAGE = '[图片: 平台不支持下载]'
const PLACEHOLDER_VOICE = '[语音]'
const PLACEHOLDER_VIDEO = '[视频]'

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
const OPEN_FAILURE_HINT = 'check that Socket Mode is enabled and the app-level token has connections:write, or run node dist/backends/slack/login/check.js'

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
  /** 核心入站回调（合同 §2）：一次用户气泡 = 一次调用，按到达序、在该条媒体下载完之后；slack 线程回复不带引用，quote 恒为 []。 */
  input: (bubble: Bubble, quote: Bubble) => unknown
  /** 核心的入站媒体暂存（合同 §16）：文件下载流原样交进来，拿到临时路径。 */
  stage: StageFn
  api: SlackApi
  createWebSocket?: (url: string) => WebSocketLike
  clock?: Clock
  reconnectDelaysMs?: readonly number[]
  helloTimeoutMs?: number
  /** Test seams; the defaults are the real clock and the constants of the same names. */
  downloadTimeoutMs?: number
  uploadTimeoutMs?: number
  mediaBudgetMs?: number
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  /** One logical bubble as ordered physical messages; false when a text part ultimately failed. */
  send(bubble: Bubble): Promise<boolean>
}

interface Target {
  readonly channel: string
  readonly threadTs: string | null
}

/** The outbound image / file variants of a part: both carry a host path (contract §16). */
type MediaPart = Extract<BubblePart, { path: string }>
/** What became of one outbound medium (docs/design/slack.md §11.6). */
type MediaOutcome = 'sent' | 'placeholder' | 'gave-up'
/** The result of one request through `post`: its value, or `ok: false` when it was not sent. */
type Posted<T> = { ok: true; value: T } | { ok: false }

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

/**
 * An outbound medium as an upload (docs/design/slack.md §11.6): the size comes
 * from stat, the bytes stream from disk on every request. An unreadable,
 * empty or oversized file throws, so no request is made for it.
 */
async function uploadFile(part: MediaPart): Promise<{ filename: string; title: string; size: number; open: () => ReadableStream<Uint8Array> }> {
  const { size } = await stat(part.path)
  if (size === 0) throw new Error('the file is empty')
  if (size > UPLOAD_MAX_BYTES) throw new Error(`the file is ${size} bytes, Slack accepts at most 1GB`)
  const title = part.name ?? basename(part.path)
  // An image named without an extension gets the path's basename, so that Slack can still recognise the type from it.
  const filename = part.type === 'image' && extname(title) === '' ? basename(part.path) : title
  return { filename, title, size, open: () => Readable.toWeb(createReadStream(part.path)) }
}

export function createRuntime(deps: RuntimeDeps): Runtime {
  const { config, logger, input, stage, api } = deps
  const createWebSocket = deps.createWebSocket
  const clock = deps.clock ?? defaultClock
  const reconnectDelaysMs = deps.reconnectDelaysMs ?? RECONNECT_DELAYS_MS
  const helloTimeoutMs = deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS
  const downloadTimeoutMs = deps.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS
  const uploadTimeoutMs = deps.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS
  const mediaBudgetMs = deps.mediaBudgetMs ?? MEDIA_BUDGET_MS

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
  /** Aborted by stop(); ends the inbound download in flight. */
  const inboundAbort = new AbortController()
  /** Accepted messages are handled one at a time on this chain, so downloads cannot reorder them; it never rejects. */
  let inboundTail: Promise<void> = Promise.resolve()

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

  /**
   * Synchronous on purpose: the filters run before anything is downloaded
   * (contract §16) and the window is in place before the core can reply from
   * inside its input handler. The chain keeps accepted messages in arrival order.
   */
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

    // 4. Hand to core, after its media is in.
    info(`accepted ${inbound.direct ? 'DM' : 'channel'} message from user ${inbound.senderId}`)
    inboundTail = inboundTail
      .then(() => processInput(inbound))
      .catch((error) => warn(`inbound message failed (${reasonOf(error)})`))
  }

  /** One accepted message on the arrival-order chain: its media, then one input (a thread reply is no quote, §3.5). */
  async function processInput(inbound: Inbound): Promise<void> {
    const bubble = await bubbleOf(inbound.body, inbound.files)
    if (stopped) return // after stop nothing reaches the core
    void input(bubble, [])
  }

  /** The text (when non-empty) first, the files in order after; a line of text merges with the text before it (contract §16: no two adjacent text parts). */
  async function bubbleOf(text: string, files: readonly InboundFile[]): Promise<Bubble> {
    const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
    for (const file of files) {
      if (stopped) break
      // Voice and video are never fetched; the model only learns that one was there.
      if (file.kind === 'voice' || file.kind === 'video') {
        pushText(parts, file.kind === 'voice' ? PLACEHOLDER_VOICE : PLACEHOLDER_VIDEO)
        continue
      }
      try {
        parts.push(await download(file))
      } catch (error) {
        if (stopped) break // cut short by stop(): not a failure, nothing more is fetched
        warn(`inbound ${file.kind} download failed (${reasonOf(error)})`) // the reason only goes to the log
        pushText(parts, file.kind === 'image' ? PLACEHOLDER_IMAGE : `[文件 ${file.name}: 平台不支持下载]`)
      }
    }
    return parts
  }

  function pushText(parts: BubblePart[], text: string): void {
    const last = parts.at(-1)
    if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
    else parts.push({ type: 'text', text })
  }

  /**
   * One file → one part. An image is read whole (its bytes go to the core in
   * memory, media.md §4.1, no local size cap); anything else streams straight
   * into the core's staging, so nothing is buffered here. One clock per medium
   * covers the headers and the whole body; stop() ends it too.
   */
  async function download(file: InboundFile): Promise<BubblePart> {
    if (file.url === null) throw new Error('the file has no downloadable url')
    const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])
    const response = await api.openDownload(file.url, signal)
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`download failed with HTTP ${response.status}`)
    }
    if (response.body === null) throw new Error('download returned no body')
    if (file.kind === 'image') {
      return { type: 'image', data: new Uint8Array(await response.arrayBuffer()), mediaType: file.mimetype || undefined, name: file.name }
    }
    const path = await stage(file.name, response.body)
    return { type: 'file', path, name: file.name }
  }

  function sendHint(error: unknown): string {
    if (!(error instanceof SlackApiError)) return ''
    if (error.code === 'not_in_channel' || error.code === 'no_permission') return ' (invite the bot to the channel)'
    if (error.code === 'invalid_auth') return ' (check the bot token)'
    return ''
  }

  /**
   * Run `request` in the channel's next slot, retrying only on a rate limit
   * (the platform did not create the message then); `target === null` skips
   * the slot, for a request that creates no message. `ok: false` = not sent:
   * stopped, aborted, out of time, or refused by the platform (logged).
   */
  async function post<T>(request: () => Promise<T>, target: Target | null, deadline: number, signal: AbortSignal, maxRateLimitRetries: number): Promise<Posted<T>> {
    let retriesLeft = maxRateLimitRetries
    for (;;) {
      if (stopped || signal.aborted) return { ok: false }
      if (target !== null) {
        // Reserve this channel's next slot before waiting, so a receipt and an
        // in-flight send that enter together get different slots.
        const at = Math.max(clock.now(), nextAllowed.get(target.channel) ?? 0)
        nextAllowed.set(target.channel, at + MIN_POST_INTERVAL_MS)
        if (at >= deadline) return { ok: false }
        if (at > clock.now()) {
          await clock.sleep(at - clock.now(), signal)
          if (stopped || signal.aborted) return { ok: false }
        }
      }
      if (clock.now() >= deadline) return { ok: false }

      try {
        return { ok: true, value: await request() }
      } catch (error) {
        if (stopped || signal.aborted) return { ok: false }
        const retryAfterMs = error instanceof SlackApiError ? error.retryAfterMs : undefined
        if (retryAfterMs === undefined || retriesLeft <= 0 || clock.now() + retryAfterMs >= deadline) {
          warn(`send failed (${reasonOf(error)})${sendHint(error)}`)
          return { ok: false }
        }
        retriesLeft -= 1
        warn(`rate limited; retrying in ${retryAfterMs}ms`)
        await clock.sleep(retryAfterMs, signal)
      }
    }
  }

  /** One text part (the receipt too): segmented, every chunk through the channel's slot; false when a chunk did not go out. */
  async function deliverText(text: string, target: Target, deadline: number, signal: AbortSignal, maxRateLimitRetries: number): Promise<boolean> {
    for (const chunk of segmentText(neutralizeMentions(text), TEXT_MAX)) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      const posted = await post(
        () => api.postMessage({
          channel: target.channel,
          text: chunk,
          threadTs: target.threadTs,
          mrkdwn: config.markdown,
          signal,
          timeoutMs: Math.min(HTTP_SEND_TIMEOUT_MS, deadline - clock.now()),
        }),
        target,
        deadline,
        signal,
        maxRateLimitRetries,
      )
      if (!posted.ok) return false
    }
    return true
  }

  /**
   * One outbound medium (docs/design/slack.md §11.6): stat, then the three
   * steps of an upload. Step ③ creates the channel's message, so it takes the
   * slot and, as the method can be called only once, only a 429 (nothing
   * happened) is retried. A refusal anywhere degrades to 'placeholder'; only
   * stop, an abort or the deadline give up, and then no placeholder is sent.
   */
  async function sendMedia(part: MediaPart, target: Target, deadline: number, signal: AbortSignal, maxRateLimitRetries: number): Promise<MediaOutcome> {
    const gaveUp = (): boolean => stopped || signal.aborted || clock.now() >= deadline
    // After a refusal that `post` already logged.
    const refused = (): MediaOutcome => {
      if (gaveUp()) return 'gave-up'
      warn(`the ${part.type} ${part.path} was not shared; sending a placeholder instead`)
      return 'placeholder'
    }
    try {
      if (gaveUp()) return 'gave-up'
      const file = await uploadFile(part)
      const timeoutLeft = (cap: number): number => Math.min(cap, deadline - clock.now())
      // ① The upload url: creates no message, so no slot.
      const upload = await post(
        () => api.getUploadUrl({ filename: file.filename, length: file.size, signal, timeoutMs: timeoutLeft(HTTP_SEND_TIMEOUT_MS) }),
        null,
        deadline,
        signal,
        maxRateLimitRetries,
      )
      if (!upload.ok) return refused()
      if (gaveUp()) return 'gave-up'
      // ② The bytes: creates no message, so no slot; a retry would need a new
      //    stream, so even a rate limit is not retried.
      await api.uploadBytes({ uploadUrl: upload.value.uploadUrl, body: file.open(), length: file.size, signal, timeoutMs: timeoutLeft(uploadTimeoutMs) })
      if (gaveUp()) return 'gave-up'
      // ③ Complete and share: this is the channel's message.
      const shared = await post(
        () => api.completeUpload({
          fileId: upload.value.fileId,
          title: file.title,
          channel: target.channel,
          threadTs: target.threadTs,
          signal,
          timeoutMs: timeoutLeft(HTTP_SEND_TIMEOUT_MS),
        }),
        target,
        deadline,
        signal,
        maxRateLimitRetries,
      )
      return shared.ok ? 'sent' : refused()
    } catch (error) {
      if (gaveUp()) return 'gave-up'
      warn(`send ${part.type} ${part.path} failed (${reasonOf(error)})${sendHint(error)}; sending a placeholder instead`)
      return 'placeholder'
    }
  }

  /**
   * One bubble as ordered physical messages (docs/design/slack.md §11.6): text
   * parts segmented, each medium a file share message of its own, one that
   * could not be sent replaced in place by its placeholder text. False only
   * when a text (or a placeholder) ultimately failed.
   */
  async function deliver(bubble: Bubble, target: Target, deadline: number, signal: AbortSignal, maxRateLimitRetries: number): Promise<boolean> {
    for (const part of bubble) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      if (part.type === 'text') {
        if (!(await deliverText(part.text, target, deadline, signal, maxRateLimitRetries))) return false
        continue
      }
      // Outbound media always carry a host path (contract §16); the data variant is inbound-only.
      const media = part as MediaPart
      const outcome = await sendMedia(media, target, deadline, signal, maxRateLimitRetries)
      if (outcome === 'gave-up') return false
      if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(media), target, deadline, signal, maxRateLimitRetries))) return false
    }
    return true
  }

  /** Deliver one bubble under its own deadline; settles false once aborted or stopped. */
  function launch(bubble: Bubble, target: Target, budgetMs: number, maxRateLimitRetries: number): Promise<boolean> {
    const controller = new AbortController()
    const timerAbort = new AbortController()
    active.add(controller)
    const deadline = clock.now() + budgetMs
    const finish = (): void => {
      active.delete(controller)
      timerAbort.abort()
    }
    const delivery = deliver(bubble, target, deadline, controller.signal, maxRateLimitRetries)
    const abandoned = new Promise<boolean>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(false), { once: true })
    })
    // The only way to give up: abort the controller, at the deadline or on stop.
    void clock.sleep(budgetMs, timerAbort.signal).then(() => controller.abort(), () => {})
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
    void launch(textBubble(WINDOW_RECEIPT_TEXT), target, SEND_DEADLINE_MS, 1).then((ok) => {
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
      inboundAbort.abort() // the download in flight ends; processInput checks `stopped` before input()
      const current = socket
      socket = null
      current?.close(1000, 'backend stopped')
      for (const controller of active) controller.abort()
      active.clear()
    },

    send(bubble: Bubble): Promise<boolean> {
      if (!started || stopped || pin === null || !Array.isArray(bubble)) return Promise.resolve(false)
      if (bubble.length === 0) return Promise.resolve(true)
      // The pinned window is read here; a later re-pin does not redirect this call.
      const mediaCount = bubble.filter((part) => part.type !== 'text').length
      return launch(bubble, pin, SEND_DEADLINE_MS + mediaBudgetMs * mediaCount, Number.POSITIVE_INFINITY)
    },
  }
}
