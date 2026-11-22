// fake-tui backend runtime: inbound filtering, output point, quote assembly and
// one FIFO send queue with lossless segmentation.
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

function deadlineError() {
  return Object.assign(new Error('send deadline exceeded'), { code: 'SEND_DEADLINE' })
}

export function createRuntime({
  config,
  logger,
  sendInput,
  clientFactory,
  sendDeadlineMs = SEND_DEADLINE_MS,
}) {
  let started = false
  let stopped = false
  let client = null
  let account = null
  let output = null // { kind: 'group', groupId } | { kind: 'dm', conversationId }
  let lastInboundId = null

  const queue = []
  let pumping = false
  let pumpDone = null

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  function setOutput(target, messageId) {
    // Atomic within one synchronous block: target and quote id always agree.
    output = target
    lastInboundId = messageId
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
    const text = assembleInbound(body, message.replyTo)
    setOutput({ kind: 'group', groupId: message.groupId }, message.id)
    callCore(text)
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
    const text = assembleInbound(body, message.replyTo)
    setOutput({ kind: 'dm', conversationId: conversation.id }, message.id)
    callCore(text)
  }

  async function deliver(item, chunk) {
    const replyTo = config.outboundQuote === 'last-input' && item.quoteId ? item.quoteId : undefined
    if (item.target.kind === 'group') {
      await client.sendGroup(item.target.groupId, chunk, replyTo)
    } else {
      await client.sendDm(item.target.conversationId, chunk, replyTo)
    }
  }

  function pump() {
    pumping = true
    pumpDone = (async () => {
      try {
        while (queue.length > 0 && !stopped) {
          const item = queue.shift()
          let ok = false
          try {
            if (Date.now() > item.deadline) throw deadlineError()
            const chunks = segmentText(item.text, LIMITS.textMax)
            if (chunks.length === 0) throw new Error('empty segment')
            for (const chunk of chunks) {
              if (Date.now() > item.deadline) throw deadlineError()
              await deliver(item, chunk)
            }
            ok = true
          } catch (error) {
            log('warn', `send failed: ${error?.code ?? error?.message ?? error}`)
          }
          item.resolve(ok)
        }
      } finally {
        if (stopped) {
          for (const item of queue.splice(0)) item.resolve(false)
        }
        pumping = false
      }
    })()
    void pumpDone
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
      try {
        client?.stop?.()
      } catch (error) {
        log('warn', `client stop failed: ${error?.message ?? error}`)
      }
      for (const item of queue.splice(0)) item.resolve(false)
      if (pumping && pumpDone) await pumpDone
    },

    send(text) {
      if (!started || stopped || !output) return Promise.resolve(false)
      if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)
      // Same synchronous block: target and quote id are a consistent snapshot.
      const target = output
      const quoteId = lastInboundId
      return new Promise((resolve) => {
        queue.push({ text, target, quoteId, resolve, deadline: Date.now() + sendDeadlineMs })
        if (!pumping) pump()
      })
    },
  }
}
