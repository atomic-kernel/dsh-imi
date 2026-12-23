// fake-tui backend runtime: inbound filtering, the pinned output window
// (/set-window-here), sending with segmentation, and stop. Inbound handling is
// synchronous, so `input` is called in arrival order.

import type { Bubble } from '../../../src/backends.js'
import { textBubble } from '../../shared/src/bubble.js'
import { segmentText } from '../../shared/src/segment.js'
import type { BackendConfig } from './config.js'
import { createChatClient, TAG, type ChatClient, type ChatClientOptions, type Logger } from './client.js'
import {
  isAllowed,
  isConversation,
  isDirectMessage,
  isGroupMessage,
  quotedText,
  stripMention,
} from './inbound.js'
import { ChatError, errorReason, LIMITS, type Account, type DirectMessage, type GroupMessage, type ReplyRef } from './protocol/index.js'

export const SEND_TIMEOUT_MS = 30_000
const SET_WINDOW_HERE = '/set-window-here'
// Copied per backend on purpose: backends/README.md §4 asks for no shared constant.
const WINDOW_RECEIPT = '[窗口] 已固定在此处。'

/** The output window: one group or one direct conversation. */
type Target = { kind: 'group'; groupId: string } | { kind: 'dm'; conversationId: string }

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}

export interface RuntimeOptions {
  config: BackendConfig
  logger: Logger
  input: (bubble: Bubble, quote: Bubble) => unknown
  /** Test seam; defaults to the real chat client. */
  createClient?: (options: ChatClientOptions) => ChatClient
  /** Test seam; a logical message (all its segments) must be sent within this budget. */
  sendTimeoutMs?: number
}

function sameTarget(a: Target, b: Target): boolean {
  if (a.kind === 'group' && b.kind === 'group') return a.groupId === b.groupId
  if (a.kind === 'dm' && b.kind === 'dm') return a.conversationId === b.conversationId
  return false
}

export function createRuntime(options: RuntimeOptions): Runtime {
  const { config, logger, input } = options
  const sendTimeoutMs = options.sendTimeoutMs ?? SEND_TIMEOUT_MS
  const createClient = options.createClient ?? createChatClient
  // Created here, connected by start(): nothing is opened before start() is called.
  const client = createClient({
    host: config.host,
    port: config.port,
    username: config.username,
    password: config.password,
    logger,
    onEvent,
  })
  let started = false
  let running = false
  // The pinned window, written only by the bootstrap and by /set-window-here.
  let pin: Target | null = null

  function callInput(bubble: Bubble, quote: Bubble): void {
    try {
      const result = input(bubble, quote)
      if (result instanceof Promise) result.catch((error) => logger.warn(`${TAG} 核心输入处理失败：${errorReason(error)}`))
    } catch (error) {
      logger.warn(`${TAG} 核心输入处理失败：${errorReason(error)}`)
    }
  }

  /** The only inbound entry point; runs inside the socket's data event. */
  function onEvent(event: string, data: unknown): void {
    if (!running || client.account === null) return
    const account = client.account
    try {
      if (event === 'message.new') onGroupMessage(account, (data as { message?: unknown } | null)?.message)
      else if (event === 'dm.message') onDirectMessage(account, data)
    } catch (error) {
      logger.warn(`${TAG} 处理入站消息失败：${errorReason(error)}`)
    }
  }
  function onGroupMessage(account: Account, message: unknown): void {
    if (!isGroupMessage(message)) return
    if (message.senderId === account.id) return // the server echoes a sender's own messages
    if (!isAllowed(config.allowedUsers, message.senderUsername)) {
      logger.info(`${TAG} 已忽略 @${message.senderUsername} 的群消息（不在 allowedUsers 里）`)
      return
    }
    if (!message.mentions.includes(account.id)) return // only a real @bot counts
    const body = stripMention(message.text, account.username).trim()
    if (body === '' && quotedText(message.replyTo?.text) === '') return // only @bot and the quote has nothing either
    dispatch({ kind: 'group', groupId: message.groupId }, body, message.replyTo)
  }

  function onDirectMessage(account: Account, data: unknown): void {
    if (typeof data !== 'object' || data === null) return
    const { conversation, message } = data as { conversation?: unknown; message?: unknown }
    if (!isConversation(conversation) || !isDirectMessage(message)) return
    if (message.senderId === account.id) return
    if (!isAllowed(config.allowedUsers, message.senderUsername)) {
      logger.info(`${TAG} 已忽略 @${message.senderUsername} 的私聊（不在 allowedUsers 里）`)
      return
    }
    const body = message.text // DMs are not mention-processed and not trimmed
    if (body.trim() === '' && quotedText(message.replyTo?.text) === '') return
    dispatch({ kind: 'dm', conversationId: conversation.id }, body, message.replyTo)
  }

  function dispatch(target: Target, body: string, replyTo: ReplyRef | null): void {
    // The command is matched on the body after stripping @bot; a platform quote never turns it into ordinary input.
    if (body.trim() === SET_WINDOW_HERE) {
      pin = target
      void sendReceipt(target)
      return
    }
    if (pin !== null && !sameTarget(pin, target)) return // another window: silently ignored
    pin ??= target // the first valid input pins the window, without a receipt
    // 引用是独立的 quote 气泡（合同 §6），不加进正文；正文没有可见部件时传 []（此时 quote 必有内容），核心据此不给引用加 `> `。
    const quote = quotedText(replyTo?.text)
    callInput(body.trim() === '' ? [] : textBubble(body), quote === '' ? [] : textBubble(quote))
  }

  /** Send one physical message. Resolves null on success, or the error; never logs. */
  async function post(target: Target, text: string, deadline: number): Promise<ChatError | null> {
    const timeoutMs = deadline - Date.now()
    if (timeoutMs <= 0) return new ChatError('TIMEOUT', '发送期限已过')
    try {
      if (target.kind === 'group') await client.request('messages.send', { groupId: target.groupId, text }, timeoutMs)
      else await client.request('dm.send', { conversationId: target.conversationId, text }, timeoutMs)
      return null
    } catch (error) {
      return error instanceof ChatError ? error : new ChatError('REQUEST_FAILED', errorReason(error))
    }
  }

  function sendReceipt(target: Target): void {
    void post(target, WINDOW_RECEIPT, Date.now() + sendTimeoutMs).then((failure) => {
      if (failure !== null && running) logger.warn(`${TAG} 固定回执未能送达：${errorReason(failure)}；窗口已固定`)
    })
  }

  async function send(text: string): Promise<boolean> {
    if (!running || pin === null || typeof text !== 'string') return false
    if (text.trim() === '') return true // nothing to send is not a failure
    const target = pin // read once: a later re-pin does not redirect this message
    const deadline = Date.now() + sendTimeoutMs
    for (const chunk of segmentText(text, LIMITS.textMax)) {
      if (!running) return false
      const failure = await post(target, chunk, deadline)
      if (failure !== null) {
        if (running) logger.warn(`${TAG} 发送失败：${errorReason(failure)}`)
        return false
      }
    }
    return true
  }

  return {
    async start() {
      if (started) throw new Error('dsh-imi fake-tui: runtime already started')
      started = true
      running = true
      client.start()
    },

    async stop() {
      if (!running) return
      running = false
      client.stop() // in-flight requests fail now; pending receipts are dropped
    },

    send,
  }
}
