// fake-tui backend runtime: inbound filtering, window pinning (/set-window-here),
// quote assembly and serial lossless segmentation for one logical message per send call.
//
// Window pinning (backend contract §15): the output point is the pinned window.
// It is written only by the bootstrap (first valid input) or by the backend-owned
// /set-window-here command; normal input never moves it and input from other
// chats is silently ignored.
//
// Outbound serial chain: the core serializes send calls (contract §1), but the
// backend-originated fixed-window reply shares the same chain so the two paths
// never issue concurrent platform calls. Every chain op is finite-time (send
// deadline / reply deadline) so the chain can never stall; stop() settles the
// live send item immediately and awaits the drained chain.
//
// createRuntime is intentionally injectable for tests; the public backend
// contract is only implemented by index.mjs.

import { LIMITS } from './protocol/index.mjs'
import { segmentText } from './segment.mjs'
import {
  assembleInbound,
  isAllowedSender,
  isBotMention,
  stripBotMention,
} from './inbound.mjs'

const TAG = '[dsh-imi:backend]'
const SEND_DEADLINE_MS = 30_000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

function deadlineError() {
  return Object.assign(new Error('send deadline exceeded'), { code: 'SEND_DEADLINE' })
}

function targetKey(target) {
  return target.kind === 'group' ? `group:${target.groupId}` : `dm:${target.conversationId}`
}

function sameTarget(a, b) {
  if (!a || !b) return false
  return targetKey(a) === targetKey(b)
}

export function createRuntime({
  config,
  logger,
  sendInput,
  clientFactory,
  sendDeadlineMs = SEND_DEADLINE_MS,
  replyDeadlineMs = sendDeadlineMs,
}) {
  let started = false
  let stopped = false
  let client = null
  let account = null
  let output = null // pinned window: { kind: 'group', groupId } | { kind: 'dm', conversationId }
  let anchor = null // { id, target } — quote anchor, follows only messages that reach input()
  let activeItem = null
  let serial = Promise.resolve()
  let signalStop
  const stoppedSignal = new Promise((resolve) => {
    signalStop = resolve
  })

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  function runSerial(op) {
    const run = serial.then(() => op())
    serial = run.catch((error) => {
      log('warn', `serial op failed: ${error?.message ?? error}`)
    })
  }

  function callCore(text) {
    try {
      const result = sendInput(text)
      if (result && typeof result.then === 'function') {
        result.catch((error) => log('warn', `core input failed: ${error?.message ?? error}`))
      }
    } catch (error) {
      log('warn', `core input threw: ${error?.message ?? error}`)
    }
  }

  function settleItem(item, ok) {
    if (item.settled) return
    item.settled = true
    if (activeItem === item) activeItem = null
    item.resolve(ok && !stopped)
  }

  // Backend-originated fixed reply (contract §15): one short bubble through the
  // shared outbound serial chain, finite-time; failure/timeout only logs and
  // never rolls back the pin.
  function sendWindowReply(target, messageId) {
    const quoteId = config.outboundQuote === 'last-input' ? messageId : undefined
    runSerial(async () => {
      if (stopped) return
      let timer
      try {
        const outcome = await Promise.race([
          deliver({ target, quoteId }, WINDOW_REPLY_TEXT).then(() => 'ok', () => 'fail'),
          stoppedSignal.then(() => 'stopped'),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), replyDeadlineMs)
            timer.unref?.()
          }),
        ])
        if (outcome !== 'ok' && outcome !== 'stopped') log('warn', `window reply failed: ${outcome}`)
      } finally {
        clearTimeout(timer)
      }
    })
  }

  function acceptInbound(target, messageId, text) {
    // Bootstrap: the first valid input pins the window; later input from the
    // pinned window only refreshes the quote anchor (never the output point).
    if (!output) output = target
    anchor = { id: messageId, target }
    callCore(text)
  }

  function handleGroupMessage(message) {
    if (!started || stopped || !account) return
    if (!message || typeof message !== 'object') return
    if (message.senderId === account.id) return
    if (typeof message.groupId !== 'string' || !message.groupId) return
    if (!isAllowedSender(config.allowedUsers, message.senderUsername)) {
      log('info', `ignored group message from @${message.senderUsername ?? '?'} (allowedUsers)`)
      return
    }
    if (!isBotMention(message.mentions, account.id)) return
    const body = stripBotMention(String(message.text ?? ''), account.username).trim()
    if (!body) return
    const target = { kind: 'group', groupId: message.groupId }
    // Command match happens before quote assembly: a platform quote never
    // hides the command, and user-typed "> " lines stay part of the body.
    if (body === SET_WINDOW_HERE) {
      output = target
      sendWindowReply(target, message.id)
      return
    }
    if (output && !sameTarget(output, target)) return // other window: silent ignore
    const text = assembleInbound(body, message.replyTo)
    acceptInbound(target, message.id, text)
  }

  function handleDirectMessage(data) {
    if (!started || stopped || !account) return
    const conversation = data?.conversation
    const message = data?.message
    if (!conversation || typeof conversation.id !== 'string' || !conversation.id) return
    if (!message || typeof message !== 'object') return
    if (message.senderId === account.id) return
    if (!isAllowedSender(config.allowedUsers, message.senderUsername)) {
      log('info', `ignored DM from @${message.senderUsername ?? '?'} (allowedUsers)`)
      return
    }
    // DM text is not mention-processed and is not trimmed (dsh-tui leading-space rule).
    const body = String(message.text ?? '')
    if (!body.trim()) return
    const target = { kind: 'dm', conversationId: conversation.id }
    if (body.trim() === SET_WINDOW_HERE) {
      output = target
      sendWindowReply(target, message.id)
      return
    }
    if (output && !sameTarget(output, target)) return // other window: silent ignore
    const text = assembleInbound(body, message.replyTo)
    acceptInbound(target, message.id, text)
  }

  async function deliver(item, chunk) {
    const replyTo = config.outboundQuote === 'last-input' && item.quoteId ? item.quoteId : undefined
    if (item.target.kind === 'group') {
      await client.sendGroup(item.target.groupId, chunk, replyTo)
    } else {
      await client.sendDm(item.target.conversationId, chunk, replyTo)
    }
  }

  async function dispatchItem(item) {
    if (stopped || item.settled) return settleItem(item, false)
    let ok = false
    try {
      const chunks = segmentText(item.text, LIMITS.textMax)
      if (chunks.length === 0) throw new Error('empty segment')
      for (const chunk of chunks) {
        if (stopped || Date.now() > item.deadline) throw deadlineError()
        await deliver(item, chunk)
      }
      ok = true
    } catch (error) {
      log('warn', `send failed: ${error?.code ?? error?.message ?? error}`)
    } finally {
      settleItem(item, ok)
    }
  }

  return {
    async start() {
      if (started) throw new Error('runtime already started')
      if (stopped) throw new Error('runtime already stopped')
      client = clientFactory({
        host: config.host,
        port: config.port,
        username: config.username,
        password: config.password,
        logger,
        handlers: {
          onReady(nextAccount) {
            account = nextAccount
          },
          onMessage: handleGroupMessage,
          onDirectMessage: handleDirectMessage,
        },
      })
      client.start()
      started = true
    },

    async stop() {
      if (stopped) return
      stopped = true
      signalStop()
      try {
        client?.stop?.()
      } catch (error) {
        log('warn', `client stop failed: ${error?.message ?? error}`)
      }
      // The live (or queued-behind-a-reply) item settles false immediately;
      // every queued serial op observes `stopped` and skips/settles. Awaiting
      // the drained chain guarantees no backend send code runs after stop()
      // returns — the client rejects pending requests and each op has its own
      // deadline, so the drain is finite.
      if (activeItem) settleItem(activeItem, false)
      await serial
    },
    send(text) {
      if (!started || stopped || !output) return Promise.resolve(false)
      if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)
      // Same synchronous block: target and quote id are a consistent snapshot;
      // the anchor only quotes when it belongs to the pinned window.
      const target = output
      const quoteId = anchor && sameTarget(anchor.target, target) ? anchor.id : undefined
      const item = {
        text, target, quoteId, resolve: null, settled: false, deadline: Date.now() + sendDeadlineMs,
      }
      const promise = new Promise((resolve) => {
        item.resolve = resolve
      })
      activeItem = item
      runSerial(() => dispatchItem(item))
      return promise
    },
  }
}
