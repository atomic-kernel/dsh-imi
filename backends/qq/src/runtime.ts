// QQ backend runtime: SDK lifecycle, inbound handling, dedupe, the pinned
// window (output point), the passive-reply anchor, `send`, the window receipt
// and `stop` (design §3.3, §3.6, §3.7, §4).

import { parseInbound, sameChat, type Chat, type Parsed, type QqMessage } from './inbound.js'
import {
  ANCHOR_REJECTED_CODES,
  MARKDOWN_REJECTED_CODE,
  TAG,
  bizCodeOf,
  reasonOf,
  type QqBot,
  type QqLogger,
  type QqTarget,
} from './platform.js'
import { segmentText } from '../../shared/src/segment.js'
import type { QqConfig } from './config.js'

/** Longest physical message, in UTF-16 code units (design §7.1). */
const MAX_CHUNK_UNITS = 4000
/** Inbound message ids remembered for dedupe. */
const SEEN_LIMIT = 1000
/** Wait before re-starting a gateway the SDK itself gave up on. */
const RESTART_DELAY_MS = 10_000
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

export type CreateBot = (appId: string, appSecret: string, logger: QqLogger) => Promise<QqBot>

export interface RuntimeOptions {
  config: QqConfig
  logger: QqLogger
  /** The core's inbound callback; called synchronously in arrival order. */
  input: (text: string) => unknown
  createBot: CreateBot
  /** Test seam: shortens the gateway restart delay. */
  restartDelayMs?: number
}

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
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
  const { config, logger, input, createBot } = options
  const restartDelayMs = options.restartDelayMs ?? RESTART_DELAY_MS
  const timeoutMs = config.sendTimeoutMs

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

  let signalStop: () => void = () => {}
  /** Resolved by `stop()`; races every platform call so in-flight sends settle at once. */
  const stoppedPromise = new Promise<void>((resolve) => {
    signalStop = resolve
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

  function callInput(text: string): void {
    let result: unknown
    try {
      result = input(text)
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

  /** One inbound SDK message. Synchronous from entry to `input()`, so arrival order is kept. */
  function handle(msg: QqMessage): void {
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
    callInput(parsed.text)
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

  function postFailed(error: unknown): PostResult {
    const code = bizCodeOf(error)
    log.warn(`发送失败：${reasonOf(error)}${code === undefined ? '' : `（code ${code}）`}`)
    return { ok: false, code }
  }

  /** One REST call: bounded by `sendTimeoutMs` and cut short by `stop()`. Never throws. */
  async function post(target: QqTarget, text: string, markdown: boolean): Promise<PostResult> {
    if (!bot) return { ok: false }
    let call: Promise<unknown>
    try {
      call = markdown ? bot.sendMarkdown(target, text) : bot.sendText(target, text)
    } catch (error) {
      return postFailed(error)
    }
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('send timeout')), timeoutMs)
      timer.unref?.()
    })
    try {
      await Promise.race([call, timeout, stoppedPromise])
      return { ok: !stopped }
    } catch (error) {
      return postFailed(error)
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Deliver one physical message: passively through `anchor` when there is
   * one, as an active message once the platform rejects the anchor; as
   * Markdown when asked, as text once the platform rejects Markdown.
   */
  async function deliver(target: QqTarget, anchorForSend: { msgId: string } | null, text: string, markdown: boolean): Promise<boolean> {
    let used = target
    let result: PostResult
    if (anchorForSend) {
      used = { ...target, msgId: anchorForSend.msgId }
      result = await post(used, text, markdown)
      if (!result.ok && result.code !== undefined && ANCHOR_REJECTED_CODES.has(result.code)) {
        anchor = null
        log.warn(`被动回复被平台拒绝（code ${result.code}），改发主动消息`)
        used = target
        result = await post(used, text, markdown)
      }
    } else {
      result = await post(target, text, markdown)
    }
    if (!result.ok && markdown && result.code === MARKDOWN_REJECTED_CODE) {
      markdownRejected = true
      log.warn(`Markdown 消息被平台拒绝（code ${MARKDOWN_REJECTED_CODE}），已改用纯文本；建议把 markdown 设为 false`)
      result = await post(used, text, false)
    }
    return result.ok
  }

  /** The `/set-window-here` receipt: always plain text, passively answering the command message. */
  async function sendReply(chat: Chat, msgId: string): Promise<void> {
    const ok = await deliver({ ...chat }, { msgId }, WINDOW_REPLY_TEXT, false)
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
      bot.on('message', (...args) => handle(args[1] as QqMessage))
      void runGateway(bot, abort.signal)
    },

    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      started = false
      signalStop() // in-flight sends and the restart delay settle now
      abort?.abort()
      const closing = bot
      bot = null
      try {
        closing?.stop()
      } catch (error) {
        log.warn(`bot stop failed: ${reasonOf(error)}`)
      }
    },

    async send(text: string): Promise<boolean> {
      if (stopped || !pinned) return false
      if (typeof text !== 'string') return false
      if (text.trim() === '') return true
      // The output point is read once: a later re-pin does not redirect this send.
      const target: QqTarget = { ...pinned }
      for (const chunk of segmentText(text, MAX_CHUNK_UNITS)) {
        if (stopped) return false
        const usable = anchor && sameChat(anchor.chat, pinned) ? anchor : null
        // Read per chunk: once the platform rejects Markdown, the remaining
        // chunks of the same message go out as text.
        const markdown = config.markdown && !markdownRejected
        if (!(await deliver(target, usable, chunk, markdown))) return false
      }
      return true
    },
  }
}
