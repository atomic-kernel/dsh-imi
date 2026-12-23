// WeChat backend runtime: the long-poll loop, inbound filtering, window
// pinning, the reply-budget gate, media download / upload, segmented sending
// and stop (design §3–§4, §13).
//
// The runtime never imports the HTTP client: `api` is injected, so tests run
// it against a fake. The core serializes `send` calls (contract §1), so there
// is no queue here; call order is bubble order.

import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder, textBubble } from '../../shared/src/bubble.js'
import { segmentText } from '../../shared/src/segment.js'
import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { describeError, ilinkCodeOf, IlinkError } from './api.js'
import type { MediaItem } from './api.js'
import { aesEcbEncrypt, aesEcbPaddedSize, decryptEcb, decryptStream, md5Hex, randomAesKey, randomFileKey } from './crypto.js'
import { CREDENTIALS_ENV, LOGIN_COMMAND } from './config.js'
import type { BackendConfig } from './config.js'
import type { Credentials } from './config.js'
import {
  escapeAngleBrackets, extractBody, idString, isRecord, isWindowCommand, mediaRefs, quoteText,
} from './text.js'
import type { DownloadableRef, MediaRef } from './text.js'
import type { IlinkApi } from './api.js'

/** `sendmessage` calls allowed after one user message (an observed value, not a platform promise). */
export const REPLY_BUDGET = 10
/** Segment limit in UTF-16 code units (design §7.1). */
export const TEXT_MAX = 1800
/** Total budget of one `send`, receipt or notice. */
export const SEND_DEADLINE_MS = 60_000
/** Timeout of one `sendmessage` request. */
export const HTTP_SEND_TIMEOUT_MS = 15_000
/** One inbound media (response headers and the whole body) has this long; `stop()` ends it earlier (design §13.2). */
export const DOWNLOAD_TIMEOUT_MS = 60_000
/** Inbound files above `file_item.len` are not downloaded: the bubble gets a placeholder (design §13.2). */
export const DOWNLOAD_FILE_MAX_BYTES = 200 * 1024 * 1024
/**
 * Whole-file limit of one outbound media part (contract §1 exception, noted in the README):
 * `getuploadurl` needs the plaintext MD5 and the ciphertext length before the upload, so the file
 * is read whole. Larger files become a placeholder without a request (design §13.6).
 */
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024
/**
 * Upper bound of one outbound media part's three requests. With the deadline below it never
 * binds today (`SEND_DEADLINE_MS + MEDIA_BUDGET_MS` < this); it is kept as the documented cap.
 */
export const UPLOAD_TIMEOUT_MS = 300_000
/** Added to the send deadline per outbound media part (design §13.6). */
export const MEDIA_BUDGET_MS = 120_000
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
/** The line a video leaves in the bubble: it is announced, never downloaded (lead decision 1). */
const VIDEO_NOTICE = '[视频]'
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
  /** One logical bubble in part order (contract §1); `false` when a text part could not go out. */
  send(bubble: Bubble): Promise<boolean>
}

export interface RuntimeDeps {
  config: BackendConfig
  credentials: Credentials
  logger: RuntimeLogger
  /** The core's inbound callback: sync enqueue, never rejects. */
  input: (bubble: Bubble, quote: Bubble) => void | Promise<void>
  /** The core's staging of inbound files (contract §16): the download stream goes in, a temp path comes out. */
  stage: StageFn
  /** The platform calls the runtime makes; tests inject a fake with the same shape. */
  api: Pick<IlinkApi, 'getUpdates' | 'sendText' | 'notifyStart' | 'notifyStop' | 'getUploadUrl' | 'uploadCdn' | 'sendMedia'>
  /** Downloads inbound media from the CDN; defaults to the global fetch (design §13.4). */
  fetch?: FetchLike
  /** Test seam; defaults to the real clock. */
  clock?: Clock
  /** Test seams for the media limits; the constants above are the defaults and are not configurable. */
  downloadTimeoutMs?: number
  uploadTimeoutMs?: number
  mediaBudgetMs?: number
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** Why sends are currently blocked until the pinned user's next message (or a restart). */
type Gate = 'budget' | 'rejected' | 'stale'

/** Output point snapshot taken when a `send` starts: the user and the token to reply with. */
interface Target {
  userId: string
  contextToken: string | undefined
}

/** An outbound media part: the core only produces the `path` form (contract §16). */
type MediaPart = Extract<BubblePart, { path: string }>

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
  const { credentials, input, stage, api } = deps
  const clock = deps.clock ?? realClock
  const fetchImpl: FetchLike = deps.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const downloadTimeoutMs = deps.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS
  const uploadTimeoutMs = deps.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS
  const mediaBudgetMs = deps.mediaBudgetMs ?? MEDIA_BUDGET_MS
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
  /** Inbound messages are handled one at a time on this chain, so downloads cannot reorder them; it never rejects. */
  let inboundTail: Promise<void> = Promise.resolve()
  /** Aborted by `stop()`; ends the inbound download in flight. */
  const inboundAbort = new AbortController()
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

  function callInput(bubble: Bubble, quote: Bubble): void {
    try {
      const result = input(bubble, quote)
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

  // ---- inbound ----

  /** Append a line of text to the bubble, merging with the text before it: no two adjacent text parts (contract §16). */
  function pushText(parts: BubblePart[], text: string): void {
    const last = parts.at(-1)
    if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
    else parts.push({ type: 'text', text })
  }

  /** The text a media that could not be downloaded leaves in the bubble (contract §5); the reason only goes to the log. */
  function downloadPlaceholder(ref: DownloadableRef): string {
    return ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? '未命名'}: 平台不支持下载]`
  }

  /** Text (when non-empty) first, media in `item_list` order after; one failed media becomes a line of text merged with the text before it (design §13.3). */
  async function bubbleOf(text: string, refs: readonly MediaRef[]): Promise<Bubble> {
    const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
    for (const ref of refs) {
      if (stopped) break
      if (ref.kind === 'video') {
        pushText(parts, VIDEO_NOTICE)
        continue
      }
      try {
        parts.push(await load(ref))
      } catch (error) {
        if (stopped) break // a download cut short by stop() is not a failure
        log('warn', `inbound ${ref.kind} download failed (${describeError(error)})`)
        pushText(parts, downloadPlaceholder(ref))
      }
    }
    return parts
  }

  /**
   * One inbound media: a bare GET on the CDN (no credentials, research §9.2)
   * under one clock that covers the headers and the body, ended by `stop()` too.
   * Images are read whole and decrypted (the core sniffs the format); files are
   * decrypted as a stream and handed to the core's `stage`, never buffered here.
   */
  async function load(ref: DownloadableRef): Promise<BubblePart> {
    if (ref.url === null) throw new Error(`${ref.kind} has no download URL`)
    if (ref.aesKey === null) throw new Error(`${ref.kind} has no usable AES key`)
    if (ref.kind === 'file' && ref.size !== undefined && ref.size > DOWNLOAD_FILE_MAX_BYTES) {
      throw new Error(`file is ${ref.size} bytes, the limit is ${DOWNLOAD_FILE_MAX_BYTES}`)
    }
    const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])
    try {
      const response = await fetchImpl(ref.url, { method: 'GET', signal, redirect: 'error' })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`download failed with HTTP ${response.status}`)
      }
      if (response.body === null) throw new Error('download returned no body')
      if (ref.kind === 'image') {
        const data = decryptEcb(new Uint8Array(await response.arrayBuffer()), ref.aesKey)
        return { type: 'image', data }
      }
      const path = await stage(ref.name ?? 'file', decryptStream(response.body, ref.aesKey))
      return ref.name === undefined ? { type: 'file', path } : { type: 'file', path, name: ref.name }
    } catch (error) {
      if (!stopped && signal.aborted) throw new Error(`download exceeded ${downloadTimeoutMs} ms`)
      throw error
    }
  }

  /**
   * One inbound message (design §3.2, §13.4). Every filter runs synchronously
   * before the first `await`, so their order and the window pinning are the
   * same as on the text-only path; only once they all passed is anything
   * downloaded (contract §16). Runs on the arrival-order chain.
   */
  async function handle(message: unknown): Promise<void> {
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
    const media = mediaRefs(message.item_list)
    // The quote is its own text bubble (contract §6); the core adds `> ` only when the body has content. Quoted media is not downloaded (lead decision 6).
    const quote = quoteText(message, sentTexts)
    if (body.trim() === '' && media.length === 0 && quote === '') return // no text, no media and no quote: no input, and no pin
    acceptFrom(from, message) // pins the window when nothing is pinned yet
    flushPendingNotice()
    log('info', `accepted message from user ${from}`)
    const bubble = await bubbleOf(body, media)
    // after stop nothing reaches the core; an empty body is fine when the quote carries the message
    if (stopped || (bubble.length === 0 && quote === '')) return
    callInput(bubble, quote === '' ? [] : textBubble(quote))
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
        // The chain handles one message at a time, downloads included, so `input` is still called in arrival order.
        inboundTail = inboundTail
          .then(() => handle(message))
          .catch((error) => log('warn', `处理入站消息失败（${describeError(error)}）`))
      }
      if (dropped > 0) log('info', `已丢弃 ${dropped} 条启动前到达的消息；dsh 不在线时收到的消息需要重发`)
      if (batch.msgs.length === 0 && clock.now() - began < EMPTY_POLL_MIN_MS) {
        await clock.sleep(EMPTY_POLL_MIN_MS, pollAbort.signal)
      }
    }
  }

  // ---- outbound ----

  /** The request fields every `sendmessage` variant shares. */
  interface SendRequest {
    toUserId: string
    contextToken?: string
    signal: AbortSignal
    timeoutMs: number
  }

  /** -2 and -14 close the gate until the pinned user's next message (or a restart), whichever call reported them. */
  function closeGateOn(error: unknown): void {
    if (isRejection(error, '-2')) closeGate('rejected')
    else if (ilinkCodeOf(error) === 'stale') closeGate('stale')
  }

  /**
   * One `sendmessage`. Counts against the reply budget when dispatched, whatever
   * the outcome. `send` is the text or the media call; `quotedAs` is what a
   * later quote of this message resolves to.
   */
  async function post(target: Target, deadline: number, signal: AbortSignal, send: (request: SendRequest) => Promise<{ messageId?: string }>, quotedAs: string): Promise<boolean> {
    replies += 1
    if (replies >= REPLY_BUDGET) closeGate('budget')
    if (target.contextToken === undefined) log('warn', 'sendmessage 不带 context_token：固定用户还没有发过消息')
    try {
      const result = await send({
        toUserId: target.userId,
        contextToken: target.contextToken,
        signal,
        timeoutMs: Math.max(1, Math.min(HTTP_SEND_TIMEOUT_MS, deadline - clock.now())),
      })
      if (result.messageId !== undefined) rememberSent(result.messageId, quotedAs)
      return true
    } catch (error) {
      closeGateOn(error)
      if (ilinkCodeOf(error) !== 'aborted') log('warn', `sendmessage 失败（${describeError(error)}）`)
      return false
    }
  }

  /** One text part (or a placeholder line) as ordered segments to the snapshotted target. */
  async function deliverText(text: string, target: Target, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (const chunk of segmentText(text, TEXT_MAX)) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      if (gate !== null) return false // nothing reaches the platform while the gate is closed
      const sent = await post(target, deadline, signal, (request) => api.sendText({ baseUrl, token: botToken, text: escapeAngleBrackets(chunk), ...request }), chunk)
      if (!sent) return false
    }
    return true
  }

  /** What a sent media message is quoted by later: a label, never "未发送" (design §13.12). */
  function mediaLabel(part: MediaPart, name: string): string {
    return part.type === 'image' ? '[图片]' : `[文件 ${name}]`
  }

  /**
   * One outbound media part: `stat` first (unreadable, empty or over the
   * whole-file limit → placeholder, no request), then the three-step upload of
   * design §13.6: `getuploadurl`, the ciphertext POST to the CDN, one
   * `sendmessage` carrying the item. Only the last one counts against the reply
   * budget. Any failure becomes a placeholder (contract §1); only `stop()` or
   * the deadline give up.
   */
  async function sendMedia(part: MediaPart, target: Target, deadline: number, signal: AbortSignal): Promise<'sent' | 'placeholder' | 'gave-up'> {
    try {
      if (stopped || signal.aborted) return 'gave-up'
      const { size } = await stat(part.path)
      if (size === 0) throw new Error('file is empty')
      if (size > UPLOAD_MAX_BYTES) throw new Error(`file is ${size} bytes, the whole-file limit is ${UPLOAD_MAX_BYTES}`)
      const bytes = new Uint8Array(await readFile(part.path)) // whole-file exception (contract §1): see UPLOAD_MAX_BYTES
      if (bytes.byteLength > UPLOAD_MAX_BYTES) throw new Error(`file grew to ${bytes.byteLength} bytes, the whole-file limit is ${UPLOAD_MAX_BYTES}`)
      if (stopped || signal.aborted) return 'gave-up'
      const aesKey = randomAesKey()
      const timeoutMs = Math.max(1, Math.min(deadline - clock.now(), uploadTimeoutMs))
      const { uploadUrl } = await api.getUploadUrl({
        baseUrl,
        token: botToken,
        toUserId: target.userId,
        mediaType: part.type === 'image' ? 1 : 3,
        rawSize: bytes.byteLength,
        rawFileMd5: md5Hex(bytes),
        aesKey,
        fileKey: randomFileKey(),
        signal,
        timeoutMs,
      })
      const { downloadParam } = await api.uploadCdn({ url: uploadUrl, bytes: aesEcbEncrypt(bytes, aesKey), signal, timeoutMs })
      const media = { encrypt_query_param: downloadParam, aes_key: Buffer.from(aesKey.toString('hex')).toString('base64'), encrypt_type: 1 as const }
      const name = part.name ?? basename(part.path)
      const item: MediaItem = part.type === 'image'
        ? { type: 2, image_item: { media, mid_size: aesEcbPaddedSize(bytes.byteLength) } }
        : { type: 4, file_item: { media, file_name: name, len: String(bytes.byteLength) } }
      const sent = await post(target, deadline, signal, (request) => api.sendMedia({ baseUrl, token: botToken, item, ...request }), mediaLabel(part, name))
      return sent ? 'sent' : stopped ? 'gave-up' : 'placeholder'
    } catch (error) {
      if (stopped || signal.aborted) return 'gave-up' // only stop / the deadline fail the whole send
      closeGateOn(error)
      log('warn', `发送媒体 ${part.path} 失败（${describeError(error)}）；原位改发占位`)
      return 'placeholder'
    }
  }

  /**
   * One logical bubble in part order: text as segments, each media as its own
   * message after its upload (no caption merging, design §13.6). A media that
   * could not go out is replaced, in place, by one line of text; only that text
   * failing fails the send.
   */
  async function deliver(bubble: Bubble, target: Target, deadline: number, signal: AbortSignal): Promise<boolean> {
    for (const part of bubble) {
      if (stopped || signal.aborted || clock.now() >= deadline) return false
      if (gate !== null) return false // nothing reaches the platform while the gate is closed
      if (part.type === 'text') {
        if (!(await deliverText(part.text, target, deadline, signal))) return false
        continue
      }
      const outcome = await sendMedia(part as MediaPart, target, deadline, signal)
      if (outcome === 'gave-up') return false
      if (outcome === 'placeholder' && !(await deliverText(mediaPlaceholder(part), target, deadline, signal))) return false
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
  function launch(run: (signal: AbortSignal) => Promise<boolean>, deadline: number): Promise<boolean> {
    const controller = new AbortController()
    const timer = new AbortController()
    active.add(controller)
    void clock.sleep(Math.max(0, deadline - clock.now()), timer.signal).then(() => controller.abort(), () => {})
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

  /** The deadline of one logical bubble: the base budget plus the media budget per media part (design §13.6). */
  function deadlineOf(bubble: Bubble): number {
    const mediaCount = bubble.filter((part) => part?.type !== 'text').length
    return clock.now() + SEND_DEADLINE_MS + mediaBudgetMs * mediaCount
  }

  function send(bubble: Bubble): Promise<boolean> {
    if (!started || stopped || gate !== null || pin === null || !Array.isArray(bubble)) {
      return Promise.resolve(false)
    }
    if (bubble.length === 0) return Promise.resolve(true)
    const target: Target = { userId: pin, contextToken } // the output point, snapshotted with its token
    const deadline = deadlineOf(bubble)
    return launch((signal) => deliver(bubble, target, deadline, signal), deadline)
  }

  /** A backend-originated text (receipt or notice): not awaited, failure only logs. */
  function sendNotice(userId: string, text: string): void {
    if (stopped || gate !== null) return
    const target: Target = { userId, contextToken }
    const deadline = clock.now() + SEND_DEADLINE_MS
    const sent = (request: SendRequest) => api.sendText({ baseUrl, token: botToken, text, ...request })
    void launch((signal) => post(target, deadline, signal, sent, text), deadline)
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
    inboundAbort.abort() // and the inbound download in flight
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
