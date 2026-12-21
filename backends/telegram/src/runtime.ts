// Telegram backend runtime (docs/design/telegram.md §3.1, §3.7, §4, §11.4, §11.5):
// the long polling loop, inbound media downloads, window pinning, the group send
// budget, per-part delivery of one bubble, and stopping.
//
// Window pinning (backend contract §15): the output point is the pinned window
// (chat + forum topic), written only by the first valid input or by the
// backend-owned /set-window-here command. Input from other windows is dropped.
//
// createRuntime is injectable for tests (fake api, fake clock, fake stage); the
// backend contract itself is implemented only by index.ts.

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { BotApi, TelegramUpdate, TelegramUser, UploadFile } from './api.js'
import type { BackendConfig } from './config.js'
import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder, textBubble } from '../../shared/src/bubble.js'
import { normalizeInbound, type Inbound, type MediaRef, type Target } from './inbound.js'
import { segmentText } from '../../shared/src/segment.js'

// Constants (docs/design/telegram.md §5.3, §11.2).
const TAG = '[dsh-imi:backend:telegram]'
const TEXT_MAX = 4000
const CAPTION_MAX = 1024
const SEND_DEADLINE_MS = 60_000
const MEDIA_BUDGET_MS = 60_000
const MEDIA_TIMEOUT_MS = 60_000
const DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024
const PHOTO_MAX_BYTES = 10 * 1024 * 1024
const DOCUMENT_MAX_BYTES = 50 * 1024 * 1024
const POLL_SECONDS = 25
const GROUP_BUDGET = 15
const BUDGET_WINDOW_MS = 60_000
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_RECEIPT_TEXT = '[窗口] 已固定在此处。'
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
}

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
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** The core's staging of inbound files (backend contract §16). */
  stage: StageFn
  api: BotApi
  /** Test seam; defaults to the real clock. */
  clock?: Clock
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

function retryAfterOf(error: unknown): number | undefined {
  const retryAfter = (error as { retryAfter?: unknown } | null | undefined)?.retryAfter
  return typeof retryAfter === 'number' ? retryAfter : undefined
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

/** The text part a failed download leaves in place of the media; the reason only goes to the log. */
function downloadPlaceholder(ref: MediaRef): BubblePart {
  return { type: 'text', text: ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? '未命名'}: 平台不支持下载]` }
}

/** Text (when non-empty) first, media after; a placeholder that follows the body merges into it (no two adjacent text parts). */
function toBubble(text: string, media: BubblePart[]): Bubble {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const part of media) {
    const last = parts.at(-1)
    if (part.type === 'text' && last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${part.text}` }
    else parts.push(part)
  }
  return parts
}

// The arguments are validated by index.ts (context) and config.ts (config);
// createRuntime itself trusts them.
export function createRuntime({ config, logger, input, stage, api, clock = realClock }: RuntimeDeps): Runtime {
  let started = false
  let stopped = false
  let startIdentity: TelegramUser | null = null
  let pin: Target | null = null
  // Quote anchor for outboundQuote: follows only the messages that reach input().
  let lastInput: { target: Target; messageId: number | null } | null = null
  let pollAbort: AbortController | null = null
  // Inbound downloads run one at a time in arrival order; stop() aborts the one in flight.
  let inboundTail: Promise<void> = Promise.resolve()
  const inboundAbort = new AbortController()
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

  /** Download one media item; any failure throws and leaves the others untouched. */
  async function load(ref: MediaRef, signal: AbortSignal): Promise<BubblePart> {
    if (ref.size !== undefined && ref.size > DOWNLOAD_MAX_BYTES) {
      throw new Error(`file is ${ref.size} bytes, Telegram lets bots download at most ${DOWNLOAD_MAX_BYTES}`)
    }
    const file = await api.getFile({ fileId: ref.fileId, signal })
    if (typeof file.file_path !== 'string' || file.file_path === '') throw new Error('getFile returned no file_path')
    const body = await api.downloadFile({ filePath: file.file_path, signal })
    const named = ref.name === undefined ? {} : { name: ref.name }
    if (ref.kind === 'image') {
      // Images are held in memory: getFile caps them at 20 MB (media.md §4.1).
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of body) {
        chunks.push(chunk)
        size += chunk.byteLength
      }
      const data = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        data.set(chunk, offset)
        offset += chunk.byteLength
      }
      return { type: 'image', data, mediaType: ref.mediaType, ...named }
    }
    // Files go straight from the download stream into the core's staging; nothing is buffered here.
    const path = await stage(ref.name ?? 'file', body)
    return { type: 'file', path, ...named }
  }

  /** Download the media of one message; each failure turns just that item into a line of text. */
  async function materialize(refs: MediaRef[], signal: AbortSignal): Promise<BubblePart[]> {
    const parts: BubblePart[] = []
    for (const ref of refs) {
      if (stopped || signal.aborted) break
      try {
        parts.push(await load(ref, signal))
      } catch (error) {
        warn(`inbound ${ref.kind} download failed (${reasonOf(error)})`)
        parts.push(downloadPlaceholder(ref))
      }
    }
    return parts
  }

  async function handleUpdate(update: TelegramUpdate, me: TelegramUser): Promise<void> {
    if (stopped) return
    const inbound = normalizeInbound(update, me)
    if (inbound === null) return

    // 1. allowedUsers: a message sent on behalf of a chat belongs to no user.
    if (config.allowedUsers.length > 0
        && (inbound.senderIsChat || !config.allowedUsers.includes(inbound.senderId))) {
      warn(`ignored message from ${inbound.senderIsChat ? 'a chat' : `user ${inbound.senderId}`}: not in allowedUsers`)
      return
    }

    // 2. Backend-owned command: the body (before quote assembly) is exactly the command. Its media is never downloaded.
    if (inbound.body === SET_WINDOW_HERE) {
      pin = inbound.target
      sendReceipt(inbound)
      return
    }

    // 3. Window filter: other windows are ignored; the first valid input pins.
    if (pin !== null && !sameWindow(pin, inbound.target)) return
    if (pin === null) pin = inbound.target

    // 4. Only now, with every filter passed, is anything downloaded (backend contract §16).
    const media = await materialize(inbound.media, inboundAbort.signal)
    const quoteMedia = await materialize(inbound.quoteMedia, inboundAbort.signal)
    if (stopped) return

    // 5. Deliver: the pin is in place before input() so a synchronous reply has an output point.
    lastInput = { target: inbound.target, messageId: inbound.messageId }
    info(`accepted ${inbound.target.chatType} message from user ${inbound.senderId}`)
    const quote = toBubble(inbound.quote, quoteMedia)
    input(toBubble(inbound.body, media), quote.length === 0 ? undefined : quote)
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
        const identity = me
        const updates = await api.getUpdates({ offset, timeout: POLL_SECONDS, signal })
        failures = 0
        if (updates.length === 0) continue
        offset = offsetAfter(updates) // confirm before processing so the loop always advances
        // Updates are handled one after another: a download must not let a later message overtake an earlier one.
        for (const update of updates) {
          if (stopped) return
          inboundTail = inboundTail
            .then(() => handleUpdate(update, identity))
            .catch((error) => warn(`inbound update failed (${reasonOf(error)})`))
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

  /**
   * Send one physical message (docs/design/telegram.md §4.3): only a 429 with
   * `retry_after` is retried, and only while the wait fits in the deadline.
   */
  async function attempt(chatId: number, request: () => Promise<unknown>, deadline: number, signal: AbortSignal): Promise<Outcome> {
    for (;;) {
      if (stopped || signal.aborted) return 'gave-up'
      const remaining = deadline - clock.now()
      if (remaining <= 0) {
        warn('send deadline exceeded before a message could be sent; giving up')
        return 'gave-up'
      }
      try {
        await request()
        recordSent(chatId)
        return 'sent'
      } catch (error) {
        if (stopped || signal.aborted) return 'gave-up'
        const retryAfter = retryAfterOf(error)
        if (statusOf(error) !== 429 || retryAfter === undefined) {
          warn(`send failed (${reasonOf(error)})`)
          return 'failed'
        }
        const waitMs = (retryAfter + 1) * 1000
        if (clock.now() + waitMs >= deadline) {
          warn(`rate limited; giving up because waiting ${waitMs}ms would exceed the deadline`)
          return 'gave-up'
        }
        warn(`rate limited; retrying in ${waitMs}ms`)
        await clock.sleep(waitMs, signal)
      }
    }
  }

  /** Outbound media: size from stat, bytes streamed from disk; a failed upload degrades to a placeholder. */
  async function sendMedia(
    part: MediaPart, caption: string | undefined, target: Target, replyToMessageId: number | null, deadline: number, signal: AbortSignal,
  ): Promise<'sent' | 'placeholder' | 'gave-up'> {
    try {
      const { size } = await stat(part.path)
      const limit = part.type === 'image' ? PHOTO_MAX_BYTES : DOCUMENT_MAX_BYTES
      if (size > limit) throw new Error(`file is ${size} bytes, Telegram accepts at most ${limit}`)
      const name = part.name ?? basename(part.path)
      const file: UploadFile = {
        name,
        size,
        contentType: IMAGE_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream',
        open: () => createReadStream(part.path),
      }
      const send = part.type === 'image' ? api.sendPhoto : api.sendDocument
      // The reply is taken only when this media turns out to be the first real message.
      const outcome = await attempt(target.chatId, () => send({
        chatId: target.chatId,
        file,
        caption,
        messageThreadId: target.threadId,
        replyToMessageId,
        signal,
        timeoutMs: Math.min(deadline - clock.now(), MEDIA_TIMEOUT_MS),
      }), deadline, signal)
      if (outcome !== 'failed') return outcome
      warn(`send ${part.type} ${part.path} failed; sending a placeholder instead`)
      return 'placeholder'
    } catch (error) {
      warn(`send ${part.type} ${part.path} failed (${reasonOf(error)}); sending a placeholder instead`)
      return 'placeholder'
    }
  }

  /**
   * One bubble as ordered physical messages. A text part right after media and
   * no longer than CAPTION_MAX becomes its caption; a media part that cannot be
   * sent is replaced in place by its placeholder text, carrying that caption.
   */
  async function deliver(bubble: Bubble, target: Target, replyToMessageId: number | null, deadline: number, signal: AbortSignal): Promise<boolean> {
    let quoted = false // reply_parameters rides on the first real message only
    const takeReply = () => (quoted || replyToMessageId === null ? null : (quoted = true, replyToMessageId))
    const slot = () => target.chatType === 'private' ? Promise.resolve(true) : waitForGroupSlot(target.chatId, deadline, signal)
    const text = async (body: string): Promise<boolean> => {
      for (const chunk of segmentText(body, TEXT_MAX)) {
        if (!(await slot())) return false
        const reply = takeReply() // outside the attempt: a 429 retry repeats the same reply_parameters
        const outcome = await attempt(target.chatId, () => api.sendMessage({
          chatId: target.chatId,
          text: chunk,
          messageThreadId: target.threadId,
          replyToMessageId: reply,
          signal,
          timeoutMs: deadline - clock.now(),
        }), deadline, signal)
        if (outcome !== 'sent') return false
      }
      return true
    }
    for (let index = 0; index < bubble.length; index += 1) {
      if (stopped || signal.aborted) return false
      const part = bubble[index]!
      if (part.type === 'text') {
        if (!(await text(part.text))) return false
        continue
      }
      // Outbound media always carry a host path (contract §16); the data variant is inbound-only.
      const media = part as MediaPart
      const next = bubble[index + 1]
      const caption = next?.type === 'text' && next.text.length <= CAPTION_MAX ? next.text : undefined
      if (!(await slot())) return false
      const outcome = await sendMedia(media, caption, target, quoted ? null : replyToMessageId, deadline, signal)
      if (outcome === 'gave-up') return false
      if (outcome === 'sent') quoted = true
      if (outcome === 'placeholder'
          && !(await text(mediaPlaceholder(media) + (caption === undefined ? '' : `\n${caption}`)))) return false
      if (caption !== undefined) index += 1 // the caption went out with the media, or with its placeholder
    }
    return true
  }

  // The fixed-window receipt: sent on its own, with the same deadline and
  // budget rules as a send; failure only logs and never rolls back the pin.
  function sendReceipt(inbound: Inbound): void {
    const controller = new AbortController()
    active.add(controller)
    const replyToMessageId = config.outboundQuote === 'last-input' ? inbound.messageId : null
    void deliver(textBubble(WINDOW_RECEIPT_TEXT), inbound.target, replyToMessageId, clock.now() + SEND_DEADLINE_MS, controller.signal)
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
      inboundAbort.abort() // the download in flight fails; handleUpdate checks `stopped` before input()
      for (const controller of active) controller.abort()
      active.clear()
    },

    send(bubble: Bubble): Promise<boolean> {
      if (!started || stopped || pin === null || !Array.isArray(bubble)) return Promise.resolve(false)
      // Same synchronous block: the target, the quote anchor and the budget are one snapshot.
      const target = pin
      const replyToMessageId = config.outboundQuote === 'last-input' && lastInput !== null && sameWindow(lastInput.target, target)
        ? lastInput.messageId
        : null
      const budget = SEND_DEADLINE_MS + MEDIA_BUDGET_MS * bubble.filter((part) => part.type !== 'text').length
      const controller = new AbortController()
      const expiry = new AbortController()
      active.add(controller)
      let settled = false
      // Giving up has one mechanism: aborting the controller, by stop() or by the deadline.
      const giveUp = new Promise<false>((resolve) => {
        controller.signal.addEventListener('abort', () => {
          if (!stopped) warn(`send deadline of ${budget}ms exceeded; giving up`)
          resolve(false)
        }, { once: true })
      })
      void clock.sleep(budget, expiry.signal).then(() => {
        if (!settled) controller.abort()
      }, () => {})
      const deadline = clock.now() + budget
      return Promise.race([deliver(bubble, target, replyToMessageId, deadline, controller.signal), giveUp])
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
