// Discord backend runtime (docs/design/discord.md §3.6, §4, §11.4–§11.6):
// inbound handling (dedupe, allowedUsers, window pinning, the
// /set-window-here receipt, media downloads on an arrival-order chain) and
// outbound delivery (lossless segmentation, per-part sending, rate-limit
// waits, a deadline per call, stopping).
//
// Window pinning (backend contract §15): the output point is the pinned
// channel (a DM, a guild text channel or a thread), written only by the first
// valid input or by the backend-owned /set-window-here command. Input from
// other channels is silently ignored.
//
// createRuntime is injectable for tests (fake api, fake gateway, fake clock);
// the backend contract itself is implemented only by index.ts.

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { DiscordApi, DiscordUser } from './api.js'
import type { BackendConfig } from './config.js'
import type { Gateway, GatewayHandlers, GatewayUser } from './gateway.js'
import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder, textBubble } from '../../shared/src/bubble.js'
import type { UploadFile } from '../../shared/src/multipart.js'
import type { DiscordMessage, Inbound, MediaRef } from './inbound.js'
import { createLogger, type Logger } from './log.js'
import { idString, normalizeInbound } from './inbound.js'
import { segmentText } from '../../shared/src/segment.js'

// Constants (docs/design/discord.md §5.3, §11.2).
const TEXT_MAX = 1900
const SEND_DEADLINE_MS = 60_000
const HTTP_TIMEOUT_MS = 15_000
const HTTP_SHORT_TIMEOUT_MS = 10_000
/** One inbound attachment, response headers plus the whole body (research §9.2). */
const DOWNLOAD_TIMEOUT_MS = 60_000
/** One upload request (docs/design/discord.md §11.2): 15 s is too short for 20 MiB. */
const UPLOAD_TIMEOUT_MS = 120_000
/** What each media part adds to the send deadline. */
const MEDIA_BUDGET_MS = 120_000
/** Discord's default per-file limit for bots (research §9.5). */
const UPLOAD_MAX_BYTES = 20 * 1024 * 1024
const DEFAULT_RATE_LIMIT_WAIT_MS = 1_000
const MIN_RATE_LIMIT_WAIT_MS = 500
const SEEN_LIMIT = 1000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_RECEIPT_TEXT = '[窗口] 已固定在此处。'
const PLACEHOLDER_IMAGE = '[图片: 平台不支持下载]'
/** The Content-Type of the file part, by extension; the platform sniffs images itself. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
}

export interface Clock {
  now(): number
  /** Resolves after `ms`, or earlier when `signal` is aborted. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

/** A fetch for inbound CDN downloads: no Authorization header ever goes with it. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface RuntimeDeps {
  config: BackendConfig
  logger: Logger
  /** The core's inbound callback; called once per accepted message, never awaited. */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** The core's staging of inbound files (backend contract §16). */
  stage: StageFn
  api: DiscordApi
  gateway: Gateway
  /** Downloads inbound media from the CDN; test seam, defaults to the global fetch. */
  fetch?: FetchLike
  /** Test seams; the defaults are the real clock and DOWNLOAD_TIMEOUT_MS. */
  clock?: Clock
  downloadTimeoutMs?: number
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  /** One logical bubble as ordered physical messages; false when a text part ultimately failed. */
  send(bubble: Bubble): Promise<boolean>
}

/** What became of one physical message: failed = the platform refused it; gave-up = stopped, aborted, deadline, or a 429 that cannot be waited out. */
type Outcome = 'sent' | 'failed' | 'gave-up'
/** The outbound media variants of a part: both carry a host path. */
type MediaPart = Extract<BubblePart, { path: string }>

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

/**
 * An outbound media part as an upload: the size comes from stat, the bytes
 * stream from disk on the first pull of every request. An unreadable, empty
 * or oversized file throws, so no request is made for it.
 */
async function uploadFile(part: MediaPart): Promise<UploadFile> {
  const { size } = await stat(part.path)
  if (size === 0 || size > UPLOAD_MAX_BYTES) {
    throw new Error(size === 0 ? 'the file is empty' : `the file is ${size} bytes, Discord accepts at most ${UPLOAD_MAX_BYTES}`)
  }
  const name = part.name ?? basename(part.path)
  return { name, size, contentType: IMAGE_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream', open: () => createReadStream(part.path) }
}

/** A media the runtime downloads (voice and video are not downloaded). */
type DownloadRef = Extract<MediaRef, { url: string }>

// The arguments are validated by index.ts (context) and config.ts (config);
// createRuntime itself trusts them.
export function createRuntime({
  config, logger, input, stage, api, gateway, fetch: fetchImpl = globalThis.fetch, clock = realClock, downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
}: RuntimeDeps): Runtime {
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
  /** Aborted by stop(); ends the inbound download in flight. */
  const inboundAbort = new AbortController()
  /** Accepted messages are handled one at a time on this chain, so downloads cannot reorder them; it never rejects. */
  let inboundTail: Promise<void> = Promise.resolve()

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

    // 4. Every filter above ran synchronously, so only accepted messages
    //    download (contract §16); the chain keeps them in arrival order. The
    //    pin is in place before the core can reply from inside its input handler.
    log.info(`accepted ${inbound.direct ? 'DM' : 'guild'} message from user ${inbound.senderId}`)
    inboundTail = inboundTail
      .then(() => processInput(inbound))
      .catch((error) => log.warn(`inbound message failed (${reasonOf(error)})`))
  }

  /** Text (when non-empty) first, media in order after; a text stand-in merges with the text before it (contract §16: no two adjacent text parts). */
  function toBubble(text: string, media: readonly BubblePart[]): Bubble {
    const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
    for (const part of media) {
      const last = parts.at(-1)
      if (part.type === 'text' && last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${part.text}` }
      else parts.push(part)
    }
    return parts
  }

  /** CDN download → part. A bare GET: the signed URL is the credential (research §9.2). */
  async function load(ref: DownloadRef): Promise<BubblePart> {
    if (new URL(ref.url).protocol !== 'https:') throw new Error(`${ref.kind} download URL is not https`)
    // One clock per attachment, covering the headers and the whole body; stop() ends it too.
    const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])
    const response = await fetchImpl(ref.url, { method: 'GET', signal, redirect: 'follow' })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`download failed with HTTP ${response.status}`)
    }
    if (response.body === null) throw new Error('download returned no body')
    if (ref.kind === 'image') {
      // Read whole: the bytes are handed to the core in memory (media.md §4.1); no local size cap.
      return { type: 'image', data: new Uint8Array(await response.arrayBuffer()), mediaType: ref.mediaType, ...(ref.name === undefined ? {} : { name: ref.name }) }
    }
    // Files stream straight into the core's staging; nothing is buffered here.
    const path = await stage(ref.name, response.body)
    return { type: 'file', path, name: ref.name }
  }

  /**
   * Every media of one message, in order: voice and video become a line of
   * text, one that cannot be fetched becomes a placeholder; the others are
   * unaffected.
   */
  async function materialize(refs: readonly MediaRef[]): Promise<BubblePart[]> {
    const parts: BubblePart[] = []
    for (const ref of refs) {
      if (stopped || inboundAbort.signal.aborted) break
      if (ref.kind === 'voice' || ref.kind === 'video') {
        parts.push({ type: 'text', text: ref.kind === 'voice' ? '[语音]' : '[视频]' })
        continue
      }
      try {
        parts.push(await load(ref))
      } catch (error) {
        if (stopped || inboundAbort.signal.aborted) break // cut short by stop(): not a failure, nothing more is fetched
        log.warn(`inbound ${ref.kind} download failed (${reasonOf(error)})`) // the reason only goes to the log
        parts.push({ type: 'text', text: ref.kind === 'image' ? PLACEHOLDER_IMAGE : `[文件 ${ref.name}: 平台不支持下载]` })
      }
    }
    return parts
  }

  /** One accepted message on the arrival-order chain: the body's media, the quote's media, then one input. */
  async function processInput(inbound: Inbound): Promise<void> {
    const media = await materialize(inbound.media)
    const quoteMedia = inbound.quote === null ? [] : await materialize(inbound.quote.media)
    if (stopped) return // after stop nothing reaches the core
    try {
      void input(toBubble(inbound.body, media), inbound.quote === null ? undefined : toBubble(inbound.quote.text, quoteMedia))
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

  /**
   * One physical message (docs/design/discord.md §4.3): check stopped /
   * aborted / time left, call `request`, retry only a 429 after `retry_after`
   * and only while the wait fits in the deadline. Calling `request` again
   * builds a media body afresh and reopens the file.
   */
  async function attempt(request: (timeoutMs: number) => Promise<void>, deadline: number, signal: AbortSignal, timeoutCap = HTTP_TIMEOUT_MS): Promise<Outcome> {
    for (;;) {
      if (stopped || signal.aborted) return 'gave-up'
      const left = deadline - clock.now()
      if (left <= 0) {
        log.warn('send deadline exceeded')
        return 'gave-up'
      }
      try {
        await request(Math.min(timeoutCap, left))
        return 'sent'
      } catch (error) {
        if (stopped || signal.aborted) return 'gave-up'
        if (statusOf(error) !== 429) {
          logSendFailure(error)
          return 'failed'
        }
        const waitMs = Math.max(MIN_RATE_LIMIT_WAIT_MS, retryAfterMsOf(error) ?? DEFAULT_RATE_LIMIT_WAIT_MS)
        if (clock.now() + waitMs >= deadline) {
          log.warn('rate limited; the wait would exceed the send deadline')
          return 'gave-up'
        }
        log.warn(`rate limited; retrying in ${waitMs}ms`)
        await clock.sleep(waitMs, signal)
      }
    }
  }

  /** One text chunk. */
  function sendChunk(chunk: string, channelId: string, deadline: number, signal: AbortSignal): Promise<boolean> {
    return attempt((timeoutMs) => api.createMessage({ channelId, content: chunk, signal, timeoutMs }), deadline, signal)
      .then((outcome) => outcome === 'sent')
  }

  /** One text part (the receipt too): segmented and sent chunk by chunk; false when a chunk did not go out. */
  async function deliverText(text: string, channelId: string, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (const chunk of segmentText(text, TEXT_MAX)) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      if (!(await sendChunk(chunk, channelId, deadline, signal))) return false
    }
    return true
  }

  /** Outbound media: size from stat, bytes streamed from disk; an upload the platform refused degrades to a placeholder. */
  async function sendMedia(part: MediaPart, channelId: string, deadline: number, signal: AbortSignal): Promise<'sent' | 'placeholder' | 'gave-up'> {
    try {
      const file = await uploadFile(part)
      const outcome = await attempt((timeoutMs) => api.createMessageWithFile({ channelId, file, signal, timeoutMs }), deadline, signal, UPLOAD_TIMEOUT_MS)
      return outcome === 'failed' ? 'placeholder' : outcome
    } catch (error) {
      if (stopped || signal.aborted) return 'gave-up'
      log.warn(`send ${part.type} ${part.path} failed (${reasonOf(error)}); sending a placeholder instead`)
      return 'placeholder'
    }
  }

  /**
   * One bubble as ordered physical messages (docs/design/discord.md §11.6):
   * text parts segmented, each media part a message of its own, one that
   * could not be sent replaced in place by its placeholder text. False only
   * when a text (or a placeholder) ultimately failed.
   */
  async function deliver(bubble: Bubble, channelId: string, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (const part of bubble) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      if (part.type === 'text') {
        if (!(await deliverText(part.text, channelId, deadline, signal))) return false
        continue
      }
      // Outbound media always carry a host path (contract §16); the data variant is inbound-only.
      const outcome = await sendMedia(part as MediaPart, channelId, deadline, signal)
      if (outcome === 'gave-up') return false
      if (outcome === 'placeholder' && !(await sendChunk(mediaPlaceholder(part), channelId, deadline, signal))) return false
    }
    return true
  }

  /**
   * Send `bubble` to `channelId` under one deadline of `budgetMs`. Aborting the controller is
   * the only way to give up: stop() and the deadline timer both do that, and
   * the race settles `false` at once even if the platform ignores the signal.
   */
  function launch(bubble: Bubble, channelId: string, budgetMs: number): Promise<boolean> {
    const controller = new AbortController()
    active.add(controller)
    const deadline = clock.now() + budgetMs
    void clock.sleep(budgetMs, controller.signal).then(() => controller.abort())
    const aborted = new Promise<false>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(false), { once: true })
    })
    // A delivery that throws for an unforeseen reason counts as "not sent".
    return Promise.race([deliver(bubble, channelId, deadline, controller.signal).catch(() => false), aborted])
      .finally(() => {
        // Ends the deadline timer as well: it sleeps on this very signal.
        controller.abort()
        active.delete(controller)
      })
  }

  function sendReceipt(channelId: string): void {
    void launch(textBubble(WINDOW_RECEIPT_TEXT), channelId, SEND_DEADLINE_MS).then((ok) => {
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
      inboundAbort.abort() // the download in flight ends; processInput checks `stopped` before input()
      for (const controller of active) controller.abort()
      active.clear()
      gateway.stop()
    },

    send(bubble: Bubble): Promise<boolean> {
      if (!started || stopped || pin === null || !Array.isArray(bubble)) return Promise.resolve(false)
      if (bubble.length === 0) return Promise.resolve(true)
      // The output point is read here: a later re-pin only affects later sends.
      const mediaCount = bubble.filter((part) => part.type !== 'text').length
      return launch(bubble, pin, SEND_DEADLINE_MS + MEDIA_BUDGET_MS * mediaCount)
    },
  }
}
