// QQ backend runtime: SDK lifecycle, the inbound arrival-order chain (dedupe,
// filtering, download and staging), the pinned window (output point), the
// passive-reply anchor, `send` (text and media), the window receipt and `stop`
// (design §3.3, §3.6, §3.7, §4, §12.4, §12.6).

import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder } from '../../shared/src/bubble.js'
import { parseInbound, sameChat, type Chat, type MediaRef, type Parsed, type QqMessage } from './inbound.js'
import {
  ANCHOR_REJECTED_CODES,
  MARKDOWN_REJECTED_CODE,
  TAG,
  UPLOAD_MAX_BYTES,
  bizCodeOf,
  reasonOf,
  type QqBot,
  type QqLogger,
  type QqTarget,
} from './platform.js'
import { segmentText } from '../../shared/src/segment.js'
import type { QqConfig } from './config.js'

/** Longest physical text message, in UTF-16 code units (design §7.1). */
const MAX_CHUNK_UNITS = 4000
/** Inbound message ids remembered for dedupe. */
const SEEN_LIMIT = 1000
/** Wait before re-starting a gateway the SDK itself gave up on. */
const RESTART_DELAY_MS = 10_000
/** Upper bound on downloading one inbound attachment, headers plus body (design §12.2). */
const DOWNLOAD_TIMEOUT_MS = 60_000
/** Upper bound on one outbound media part, upload plus the media message (design §12.2). */
const UPLOAD_TIMEOUT_MS = 300_000
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

export type CreateBot = (appId: string, appSecret: string, logger: QqLogger) => Promise<QqBot>

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** An image or file part of an outbound bubble (always a host path there). */
type MediaPart = Extract<BubblePart, { path: string }>

export interface RuntimeOptions {
  config: QqConfig
  logger: QqLogger
  /** The core's inbound callback; called in arrival order, after the message's media is in place. */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** The core's staging of inbound files (contract §16); the backend never writes files itself. */
  stage: StageFn
  createBot: CreateBot
  /** Downloads inbound attachments; defaults to `globalThis.fetch`. */
  fetch?: FetchLike
  /** Test seams: shorten the gateway restart delay and the two media timeouts. */
  restartDelayMs?: number
  downloadTimeoutMs?: number
  uploadTimeoutMs?: number
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  /** One logical bubble: parts go out in order, text segmented, every media part its own message. */
  send(bubble: Bubble): Promise<boolean>
}

interface PostResult {
  ok: boolean
  /** Platform business code when the send was rejected. */
  code?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

export function createRuntime(options: RuntimeOptions): Runtime {
  const { config, logger, input, stage, createBot } = options
  const fetchImpl = options.fetch ?? globalThis.fetch
  const restartDelayMs = options.restartDelayMs ?? RESTART_DELAY_MS
  const sendTimeoutMs = config.sendTimeoutMs
  const downloadTimeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS
  const uploadTimeoutMs = options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS

  let started = false
  let stopped = false
  let bot: QqBot | null = null
  let abort: AbortController | null = null
  /** The pinned window: the only output point. */
  let pinned: Chat | null = null
  /** The last message that reached `input()` in the pinned window; its `msg_id` makes sends passive replies. */
  let anchor: { chat: Chat; msgId: string } | null = null
  let markdownRejected = false
  let warnedFullMode = false
  const seen = new Map<string, true>()
  /** Inbound messages are handled one at a time on this chain, so downloads cannot reorder them; it never rejects. */
  let inboundTail: Promise<void> = Promise.resolve()
  /** Aborted by `stop()`; ends the inbound download in flight. */
  const stopController = new AbortController()

  let signalStop: () => void = () => {}
  /** Resolved by `stop()`; races every platform call so in-flight sends settle at once. */
  const stoppedPromise = new Promise<undefined>((resolve) => {
    signalStop = () => resolve(undefined)
  })

  const log = {
    info: (message: string): void => logger.info(`${TAG} ${message}`),
    warn: (message: string): void => logger.warn(`${TAG} ${message}`),
  }

  function remember(id: string): void {
    seen.set(id, true)
    if (seen.size > SEEN_LIMIT) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
  }

  function pinWindow(chat: Chat): void {
    pinned = chat
    // The old anchor belongs to the old window, and the command message is
    // only ever answered by its own receipt (contract §9).
    anchor = null
  }

  function callInput(bubble: Bubble, quote?: Bubble): void {
    let result: unknown
    try {
      result = input(bubble, quote)
    } catch (error) {
      log.warn(`core input threw: ${reasonOf(error)}`)
      return
    }
    // The core promises `input` never rejects; this only keeps a stray
    // rejection from becoming an unhandled one.
    if (isPromiseLike(result)) void Promise.resolve(result).catch((error) => log.warn(`core input failed: ${reasonOf(error)}`))
  }

  function logIgnored(parsed: Extract<Parsed, { action: 'ignore' }>): void {
    if (parsed.reason === 'full-mode' && !warnedFullMode) {
      warnedFullMode = true
      log.warn(
        '收到 GROUP_MESSAGE_CREATE：机器人被设置为“接收所有消息”，本 backend 只处理 @机器人 的消息；' +
          '请在 QQ 机器人管理端把“机器人可获取的群聊消息范围”改回“仅 @机器人 消息”',
      )
    } else if (parsed.reason === 'not-allowed') {
      log.info(`ignored message from ${parsed.sender}: sender not in allowedUsers`)
    } else if (parsed.reason === 'missing-fields') {
      log.info('ignored message: missing sender, chat id or message id')
    }
  }

  // ---- inbound (design §12.3–§12.5) ----

  /** Append a line of text to the bubble, merging with the text before it: no two adjacent text parts (contract §16). */
  function pushText(parts: BubblePart[], text: string): void {
    const last = parts.at(-1)
    if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
    else parts.push({ type: 'text', text })
  }

  /** The text a failed download leaves in place of the attachment (contract §5); the reason only goes to the log. */
  function downloadPlaceholder(ref: MediaRef): string {
    return ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name ?? '未命名'}: 平台不支持下载]`
  }

  /** The line an attachment that is never downloaded (voice, video) leaves in the bubble (design §12.3, 拍板点 1). */
  function noticeOf(ref: MediaRef): string {
    if (ref.kind === 'voice') return ref.text === undefined ? '[语音]' : `[语音转写] ${ref.text}`
    return '[视频]'
  }

  /** Text (when non-empty) first, media in order after; a failed download leaves one line of text, merged with the text before it. */
  async function bubbleOf(text: string, refs: readonly MediaRef[]): Promise<Bubble> {
    const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
    for (const ref of refs) {
      if (stopped) break
      if (ref.kind === 'voice' || ref.kind === 'video') {
        pushText(parts, noticeOf(ref))
        continue
      }
      try {
        parts.push(await download(ref))
      } catch (error) {
        if (stopped) break // a download cut short by stop() is not a failure
        log.warn(`inbound ${ref.kind} download failed (${reasonOf(error)})`)
        pushText(parts, downloadPlaceholder(ref))
      }
    }
    return parts
  }

  /**
   * One attachment: images are read whole (bytes in memory, media.md §4.1); files go straight from
   * the download stream into the core's staging, never buffered here. No auth header: both reference
   * implementations GET the URL as is (research §9.2). One clock per attachment, covering headers
   * and body; `stop()` ends it too.
   */
  async function download(ref: MediaRef): Promise<BubblePart> {
    if (ref.url === null) throw new Error(`${ref.kind} attachment has no download URL`)
    const url = ref.url.startsWith('//') ? `https:${ref.url}` : ref.url
    const signal = AbortSignal.any([stopController.signal, AbortSignal.timeout(downloadTimeoutMs)])
    const response = await fetchImpl(url, { method: 'GET', signal, redirect: 'follow' })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`download failed with HTTP ${response.status}`)
    }
    const named = ref.name === undefined ? {} : { name: ref.name }
    if (ref.kind === 'image') {
      const data = new Uint8Array(await response.arrayBuffer())
      return { type: 'image', data, ...(ref.mediaType === undefined ? {} : { mediaType: ref.mediaType }), ...named }
    }
    if (response.body === null) throw new Error('download returned no body')
    const path = await stage(ref.name ?? 'file', response.body)
    return { type: 'file', path, ...named }
  }

  /**
   * One inbound SDK message, run on the arrival-order chain. Dedupe, parsing, the command, the window
   * and the anchor are decided synchronously, so their order is unchanged from the text-only path;
   * only once every filter passed is anything downloaded (contract §16).
   */
  async function handle(msg: QqMessage): Promise<void> {
    if (stopped) return
    // Dedupe comes first: a message pushed twice is dropped before it is
    // inspected or logged, whatever the first push concluded.
    const msgId = typeof msg.messageId === 'string' && msg.messageId !== '' ? msg.messageId : undefined
    if (msgId !== undefined && seen.has(msgId)) return
    const parsed = parseInbound(msg, config.allowedUsers)
    if (msgId !== undefined) remember(msgId)
    if (parsed.action === 'ignore') {
      logIgnored(parsed)
      return
    }

    if (parsed.action === 'command') {
      pinWindow(parsed.chat)
      log.info(`window pinned by command (${parsed.chat.scope})`)
      void sendReply(parsed.chat, parsed.msgId)
      return
    }
    if (pinned && !sameChat(pinned, parsed.chat)) return
    if (!pinned) pinWindow(parsed.chat) // bootstrap: the first valid input pins its chat
    anchor = { chat: parsed.chat, msgId: parsed.msgId }

    const quote = parsed.quote === null ? undefined : await bubbleOf(parsed.quote.text, parsed.quote.attachments)
    const bubble = await bubbleOf(parsed.text, parsed.attachments)
    if (stopped) return // after stop nothing reaches the core
    callInput(bubble, quote)
  }

  function onDisconnected(event: unknown): void {
    if (stopped) return
    const { code, reason, willReconnect } = (event ?? {}) as { code?: number; reason?: string; willReconnect?: boolean }
    const detail = reason ? `: ${reason}` : ''
    log.warn(`gateway disconnected (code ${code ?? '?'}${detail})${willReconnect ? '，SDK 将自动重连' : ''}`)
  }

  async function runGateway(current: QqBot, signal: AbortSignal): Promise<void> {
    while (!stopped) {
      try {
        await current.start(signal) // resolves only once stopped
        return
      } catch (error) {
        if (stopped) return
        log.warn(`网关启动失败，${Math.round(restartDelayMs / 1000)} 秒后重试：${reasonOf(error)}`)
        await Promise.race([sleep(restartDelayMs), stoppedPromise])
      }
    }
  }

  // ---- outbound (design §4, §12.6) ----

  /**
   * One platform call, bounded by `ms` and cut short by `stop()`: resolves to the call's result, or
   * to `undefined` once stopped; rejects on timeout or when the call fails. The call is started
   * synchronously before the race, so a late failure never becomes an unhandled rejection.
   */
  function bounded<T>(call: Promise<T>, ms: number, what: string): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timeout`)), ms)
      timer.unref?.()
    })
    return Promise.race([call, timeout, stoppedPromise]).finally(() => clearTimeout(timer))
  }

  /** One REST call. Never throws: `{ ok: false, code }` carries the platform's business code. */
  async function post(call: () => Promise<unknown>): Promise<PostResult> {
    if (stopped) return { ok: false } // a passive/markdown fallback after an await must not send once stopped
    try {
      await bounded(call(), sendTimeoutMs, 'send')
      return { ok: !stopped }
    } catch (error) {
      const code = bizCodeOf(error)
      log.warn(`发送失败：${reasonOf(error)}${code === undefined ? '' : `（code ${code}）`}`)
      return { ok: false, code }
    }
  }

  /** The anchor when it belongs to the chat being sent to; `null` makes the message an active one. */
  function anchorFor(target: QqTarget): { msgId: string } | null {
    return anchor && sameChat(anchor.chat, target) ? anchor : null
  }

  /**
   * One physical message: passively through `replyTo` when there is one; once the platform rejects
   * the anchor, the same message goes out as an active message and the anchor is dropped (design §4.2).
   * `used` is the route of the last attempt, so a format fallback retries exactly there.
   */
  async function deliverPassive(
    target: QqTarget,
    replyTo: { msgId: string } | null,
    call: (used: QqTarget) => Promise<unknown>,
  ): Promise<{ result: PostResult; used: QqTarget }> {
    if (!replyTo) return { result: await post(() => call(target)), used: target }
    const passive = { ...target, msgId: replyTo.msgId }
    const result = await post(() => call(passive))
    if (result.ok || result.code === undefined || !ANCHOR_REJECTED_CODES.has(result.code)) return { result, used: passive }
    anchor = null
    log.warn(`被动回复被平台拒绝（code ${result.code}），改发主动消息`)
    return { result: await post(() => call(target)), used: target }
  }

  /**
   * One physical text message: as Markdown when both the config and `allowMarkdown` say so, as text
   * once the platform rejects Markdown (design §4.2).
   */
  async function deliverText(target: QqTarget, replyTo: { msgId: string } | null, text: string, allowMarkdown = true): Promise<boolean> {
    const client = bot
    if (!client) return false
    const markdown = allowMarkdown && config.markdown && !markdownRejected
    const { result, used } = await deliverPassive(target, replyTo, (used) => (markdown ? client.sendMarkdown(used, text) : client.sendText(used, text)))
    if (!result.ok && markdown && result.code === MARKDOWN_REJECTED_CODE) {
      markdownRejected = true
      log.warn(`Markdown 消息被平台拒绝（code ${MARKDOWN_REJECTED_CODE}），已改用纯文本；建议把 markdown 设为 false`)
      return (await post(() => client.sendText(used, text))).ok
    }
    return result.ok
  }

  /** One `msg_type: 7` media message through the same passive / active route as text; no Markdown variant. */
  async function deliverMedia(target: QqTarget, replyTo: { msgId: string } | null, fileInfo: string): Promise<boolean> {
    const client = bot
    if (!client) return false
    return (await deliverPassive(target, replyTo, (used) => client.sendMedia(used, fileInfo))).result.ok
  }

  /**
   * One upload through the SDK, which routes by size: under 5 MB the whole file is read and sent as
   * base64 (the platform's binary-upload limit), 5 MB and above go up in chunks and never sit in
   * memory whole (design §12.6, research §9.6). Bounded by `uploadTimeoutMs`; after `stop()` no further
   * chunk goes out, but an upload already running is left to the SDK.
   */
  async function upload(part: MediaPart, target: QqTarget): Promise<string> {
    const client = bot
    if (!client) throw new Error('stopped')
    const fileType = part.type === 'image' ? 1 : 4
    const uploaded = await bounded(
      client.uploadMedia({ scope: target.scope, targetId: target.targetId }, fileType, part.path, part.name ?? basename(part.path), () => {
        if (stopped) throw new Error('stopped') // runs after every chunk
      }),
      uploadTimeoutMs,
      'upload',
    )
    if (stopped) throw new Error('stopped')
    const fileInfo = uploaded?.fileInfo ?? ''
    if (fileInfo === '') throw new Error('upload returned no file_info')
    return fileInfo
  }

  /**
   * One outbound media part: `stat` first (unreadable, empty or over the platform limit → placeholder,
   * no request), then upload, then one media message. Any failure becomes a placeholder (contract §1);
   * only `stop()` fails the whole send.
   */
  async function sendMedia(part: MediaPart, target: QqTarget): Promise<'sent' | 'placeholder' | 'gave-up'> {
    const replyTo = anchorFor(target)
    try {
      const { size } = await stat(part.path)
      if (size === 0) throw new Error('file is empty')
      if (size > UPLOAD_MAX_BYTES) throw new Error(`file is ${size} bytes, QQ accepts at most ${UPLOAD_MAX_BYTES}`)
      const fileInfo = await upload(part, target)
      if (await deliverMedia(target, replyTo, fileInfo)) return 'sent'
      return stopped ? 'gave-up' : 'placeholder'
    } catch (error) {
      if (stopped) return 'gave-up'
      log.warn(`send ${part.type} ${part.path} failed (${reasonOf(error)}); sending a placeholder instead`)
      return 'placeholder'
    }
  }

  /** The `/set-window-here` receipt: always plain text, passively answering the command message. */
  async function sendReply(chat: Chat, msgId: string): Promise<void> {
    const ok = await deliverText({ ...chat }, { msgId }, WINDOW_REPLY_TEXT, false)
    if (!ok && !stopped) log.warn('窗口回执未能送达')
  }

  return {
    async start(): Promise<void> {
      if (started || stopped) throw new Error('dsh-imi qq: runtime already started')
      // createBot lazily imports the SDK: a missing SDK fails here.
      bot = await createBot(config.appId, config.appSecret, logger)
      abort = new AbortController()
      started = true
      bot.on('ready', () => {
        if (!stopped) log.info('gateway ready')
      })
      bot.on('resumed', () => {
        if (!stopped) log.info('gateway resumed')
      })
      bot.on('disconnected', (...args) => onDisconnected(args[0]))
      bot.on('error', (...args) => {
        if (!stopped) log.warn(`sdk error: ${reasonOf(args[0])}`)
      })
      // The SDK awaits every handler, so this one only enqueues: the chain handles messages one at a time, in arrival order.
      bot.on('message', (...args) => {
        if (stopped) return
        const msg = args[1] as QqMessage
        inboundTail = inboundTail
          .then(() => handle(msg))
          .catch((error) => log.warn(`inbound message failed: ${reasonOf(error)}`))
      })
      void runGateway(bot, abort.signal)
    },

    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      started = false
      signalStop() // in-flight sends and the restart delay settle now
      stopController.abort() // and the inbound download in flight
      abort?.abort()
      const closing = bot
      bot = null
      try {
        closing?.stop()
      } catch (error) {
        log.warn(`bot stop failed: ${reasonOf(error)}`)
      }
    },

    async send(bubble: Bubble): Promise<boolean> {
      if (stopped || !pinned) return false
      if (!Array.isArray(bubble)) return false
      // The output point is read once: a later re-pin does not redirect this send.
      const target: QqTarget = { ...pinned }
      for (const part of bubble) {
        if (stopped) return false
        if (part.type === 'text') {
          for (const chunk of segmentText(part.text, MAX_CHUNK_UNITS)) {
            if (stopped) return false
            if (!(await deliverText(target, anchorFor(target), chunk))) return false
          }
          continue
        }
        const outcome = await sendMedia(part as MediaPart, target)
        if (outcome === 'gave-up') return false
        // A media part that could not go out is replaced, in place, by one line of text; only that text failing fails the send.
        if (outcome === 'placeholder' && !(await deliverText(target, anchorFor(target), mediaPlaceholder(part)))) return false
      }
      return true
    },
  }
}
