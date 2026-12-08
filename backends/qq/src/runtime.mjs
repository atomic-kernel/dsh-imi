// QQ backend runtime: SDK lifecycle, inbound filtering/assembly, output point,
// passive-reply accounting and one FIFO send queue with lossless segmentation.
//
// createRuntime is injectable for tests (fake bot); index.mjs is the only
// public backend surface.

import { QQBot } from '@tencent-connect/qqbot-nodejs'
import { DEFAULT_CHUNK_LIMIT, segmentText } from './segment.mjs'
import { assembleInbound } from './quote.mjs'
import {
  collectBotIds,
  collectOtherBotIds,
  collectReadyBotIds,
  isAddressed,
  stripBotMentions,
} from './mentions.mjs'

const TAG = '[dsh-imi:backend:qq]'
const ACCOUNT_ID = 'dsh-imi-qq'
const DEDUPE_LIMIT = 1000
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000
const DEFAULT_SEND_TIMEOUT_MS = 30_000

// Platform passive-reply budgets (protocol.md §3.2).
const PASSIVE_LIMITS = Object.freeze({
  c2c: Object.freeze({ count: 4, windowMs: 60 * 60 * 1000 }),
  group: Object.freeze({ count: 5, windowMs: 5 * 60 * 1000 }),
})

function reasonOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function isAuthError(error) {
  if (error == null) return false
  const status = Number(error?.httpStatus ?? error?.status ?? error?.statusCode)
  if (status === 401 || status === 403) return true
  const code = String(error?.code ?? error?.bizCode ?? '')
  if (/AUTH|TOKEN|CREDENTIAL|UNAUTHOR|FORBIDDEN|SECRET|APP_?ID/i.test(code)) return true
  const message = reasonOf(error)
  return /appid|appsecret|app secret|client secret|credential|unauthor|forbidden|access token|invalid token|鉴权|凭据|401|403/i.test(
    message,
  )
}

function stringOf(value) {
  if (typeof value === 'string' && value) return value
  if (typeof value === 'number') return String(value)
  return ''
}

function contentOf(msg) {
  if (typeof msg.content === 'string' && msg.content.trim() !== '') return msg.content
  if (typeof msg.raw?.content === 'string') return msg.raw.content
  return typeof msg.content === 'string' ? msg.content : ''
}

export function createRuntime({
  config,
  logger,
  sendInput,
  createBot = (options) => new QQBot(options),
  now = () => Date.now(),
}) {
  const cfg = config ?? {}
  const connectTimeoutMs = cfg.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const sendTimeoutMs = cfg.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
  const allowedUsers = Array.isArray(cfg.allowedUsers) ? cfg.allowedUsers : []

  let started = false
  let stopped = false
  let bot = null
  let abortController = null
  let output = null // { scope, targetId }
  let lastInbound = null // { msgId, receivedAt, scope, targetId, used }
  let activeItem = null

  const botIds = new Set()
  const otherBotIds = new Set()
  const appId = stringOf(cfg.appId)
  if (appId) botIds.add(appId)

  const seen = new Set()
  const seenOrder = []

  const queue = []
  let pumping = false
  let pumpPromise = null

  let waitSettled = true
  let finishWait = null
  let failWait = null
  let connectTimer = null

  const handlers = {
    ready: null,
    resumed: null,
    error: null,
    message: null,
  }

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // Logging must never break the backend.
    }
  }

  const sdkLogger = {
    info: (message) => log('info', String(message)),
    warn: (message) => log('warn', String(message)),
    error: (message) => log('error', String(message)),
    // The SDK's debug stream may include request bodies; keep it silent.
    debug: () => {},
  }

  function rememberMessage(messageId) {
    if (!messageId) return true
    if (seen.has(messageId)) return false
    seen.add(messageId)
    seenOrder.push(messageId)
    if (seenOrder.length > DEDUPE_LIMIT) {
      const oldest = seenOrder.shift()
      seen.delete(oldest)
    }
    return true
  }

  function addBotIds(ids, target = botIds) {
    for (const id of ids) {
      const value = stringOf(id)
      if (value) target.add(value)
    }
  }

  function finish(result) {
    if (waitSettled) return
    waitSettled = true
    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
    finishWait?.(result)
  }

  function failStartup(error) {
    if (waitSettled) return
    waitSettled = true
    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
    failWait?.(error)
  }

  function callCore(text) {
    try {
      const result = sendInput(text)
      if (result && typeof result.then === 'function') {
        result.catch((error) => log('warn', `core input failed: ${reasonOf(error)}`))
      }
    } catch (error) {
      log('warn', `core input threw: ${reasonOf(error)}`)
    }
  }

  function setOutput(scope, targetId, msgId) {
    output = { scope, targetId }
    lastInbound = {
      msgId: msgId || null,
      receivedAt: now(),
      scope,
      targetId,
      used: 0,
    }
  }

  function groupTarget(msg) {
    return (
      stringOf(msg.groupOpenid) ||
      stringOf(msg.raw?.group_openid) ||
      stringOf(msg.replyTarget?.targetId)
    )
  }

  function directTarget(msg) {
    return (
      stringOf(msg.senderId) ||
      stringOf(msg.author?.id) ||
      stringOf(msg.replyTarget?.targetId)
    )
  }

  function handleMessage(ctxOrMessage, maybeMessage) {
    const msg = maybeMessage ?? ctxOrMessage
    if (!started || stopped || !msg || typeof msg !== 'object') return
    const kind = msg.kind
    if (kind !== 'c2c' && kind !== 'group') return

    addBotIds(collectBotIds(msg))
    addBotIds(collectOtherBotIds(msg), otherBotIds)

    const senderId = stringOf(msg.senderId) || stringOf(msg.author?.id)
    if (!senderId || msg.senderIsBot === true || botIds.has(senderId)) return

    const messageId = stringOf(msg.messageId) || stringOf(msg.id)
    if (!rememberMessage(messageId)) return

    if (allowedUsers.length > 0 && !allowedUsers.includes(senderId)) {
      log('info', 'ignored message (allowedUsers)')
      return
    }

    if (!isAddressed(msg, botIds)) return

    let body = contentOf(msg)
    if (kind === 'group') {
      // Strip our own mentions and other bots' mention tokens; other users'
      // mentions stay visible.
      const visible = [...new Set([...botIds, ...otherBotIds])]
      body = stripBotMentions(body, visible).trim()
    }
    if (!body || body.trim() === '') return

    const targetId = kind === 'group' ? groupTarget(msg) : directTarget(msg)
    if (!targetId) return

    const text = assembleInbound(body, msg)
    setOutput(kind, targetId, messageId)
    log('info', `accepted ${kind} message`)
    callCore(text)
  }

  function buildTarget(item) {
    const target = { scope: item.target.scope, targetId: item.target.targetId }
    const inbound = item.inbound
    const limit = PASSIVE_LIMITS[item.target.scope]
    if (!inbound || !limit || !inbound.msgId) return target
    if (now() - inbound.receivedAt >= limit.windowMs) return target
    if (inbound.used >= limit.count) return target
    inbound.used += 1
    target.msgId = inbound.msgId
    return target
  }

  function settle(item, ok) {
    if (!item || item.settled) return
    item.settled = true
    if (item.timer) {
      clearTimeout(item.timer)
      item.timer = null
    }
    item.resolve(ok)
  }

  function callWithDeadline(promise, deadline) {
    return new Promise((resolve, reject) => {
      const remaining = deadline - now()
      if (remaining <= 0) {
        promise.catch(() => {})
        reject(new Error('send deadline exceeded'))
        return
      }
      const timer = setTimeout(() => {
        promise.catch(() => {})
        reject(new Error('send deadline exceeded'))
      }, remaining)
      timer.unref?.()
      promise.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }

  function pump() {
    if (pumping) return
    pumping = true
    pumpPromise = (async () => {
      try {
        while (!stopped && queue.length > 0) {
          const item = queue.shift()
          if (item.settled) continue
          activeItem = item
          let ok = true
          try {
            const chunks = segmentText(item.text, DEFAULT_CHUNK_LIMIT)
            if (chunks.length === 0) ok = false
            for (const chunk of chunks) {
              if (stopped || item.settled) {
                ok = false
                break
              }
              if (now() >= item.deadline) {
                ok = false
                break
              }
              if (!bot || typeof bot.sendText !== 'function') {
                throw new Error('QQBot.sendText is unavailable')
              }
              const target = buildTarget(item)
              const call = Promise.resolve().then(() => bot.sendText(target, chunk))
              await callWithDeadline(call, item.deadline)
            }
          } catch (error) {
            ok = false
            log('warn', `send failed: ${reasonOf(error)}`)
          } finally {
            if (activeItem === item) activeItem = null
            settle(item, ok && !stopped)
          }
        }
      } finally {
        pumping = false
        if (!stopped && queue.length > 0) pump()
      }
    })()
    pumpPromise.catch((error) => log('warn', `send queue failed: ${reasonOf(error)}`))
  }

  async function stopRuntime() {
    if (stopped) return
    stopped = true
    started = false
    finish('stopped')

    try {
      abortController?.abort()
    } catch {
      // ignore
    }

    for (const [event, handler] of Object.entries(handlers)) {
      if (!handler) continue
      try {
        bot?.off?.(event, handler)
      } catch {
        // ignore
      }
    }

    const closing = bot
    bot = null
    if (closing) {
      try {
        const result = closing.stop?.()
        if (result && typeof result.then === 'function') await result
      } catch (error) {
        log('warn', `bot stop failed: ${reasonOf(error)}`)
      }
    }

    if (activeItem) settle(activeItem, false)
    for (const item of queue.splice(0)) settle(item, false)
    // Do not await an in-flight SDK call: stop() must return promptly. The
    // pump observes `stopped` and sends nothing more when the call settles.
  }

  return {
    async start() {
      if (started) throw new Error('dsh-imi qq: runtime already started')
      if (stopped) throw new Error('dsh-imi qq: runtime already stopped')
      if (typeof sendInput !== 'function') {
        throw new Error('dsh-imi qq: sendInput must be a function')
      }

      waitSettled = false
      const gate = new Promise((resolve, reject) => {
        finishWait = resolve
        failWait = reject
      })
      gate.catch(() => {})

      try {
        bot = createBot({
          appId: cfg.appId,
          appSecret: cfg.appSecret,
          accountId: ACCOUNT_ID,
          transport: 'websocket',
          tokenPrefetch: 'sync',
          markdownSupport: false,
          logger: sdkLogger,
        })
      } catch (error) {
        waitSettled = true
        finishWait = null
        failWait = null
        throw error
      }

      if (!bot || typeof bot.start !== 'function') {
        waitSettled = true
        finishWait = null
        failWait = null
        throw new Error('dsh-imi qq: createBot returned an invalid bot')
      }

      abortController = new AbortController()
      started = true

      handlers.ready = (data) => {
        collectReadyBotIds(data, botIds)
        log('info', 'gateway ready')
        finish('ready')
      }
      handlers.resumed = (data) => {
        collectReadyBotIds(data, botIds)
        log('info', 'gateway resumed')
        finish('ready')
      }
      handlers.error = (error) => {
        log('error', `sdk error: ${reasonOf(error)}`)
        if (isAuthError(error)) failStartup(error)
      }
      handlers.message = (ctxOrMessage, maybeMessage) =>
        handleMessage(ctxOrMessage, maybeMessage)

      for (const [event, handler] of Object.entries(handlers)) {
        try {
          bot.on?.(event, handler)
        } catch (error) {
          log('warn', `cannot register "${event}" handler: ${reasonOf(error)}`)
        }
      }

      const run = Promise.resolve().then(() => bot.start(abortController.signal))
      run.then(
        () => {
          if (!waitSettled) {
            // A bot whose start() resolves immediately (simple fakes) is already
            // accepting traffic even if it never emits ready.
            log('info', 'bot.start resolved before ready')
            finish('ready')
          } else {
            log('info', 'bot connection ended')
          }
        },
        (error) => {
          if (!waitSettled && isAuthError(error)) {
            log('error', `startup failed: ${reasonOf(error)}`)
            failStartup(error)
            return
          }
          if (!waitSettled) {
            log('error', `connection failed: ${reasonOf(error)}`)
            finish('failed')
            return
          }
          log('error', `connection ended: ${reasonOf(error)}`)
        },
      )

      connectTimer = setTimeout(
        () => finish('timeout'),
        Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0 ? connectTimeoutMs : 0,
      )

      try {
        const result = await gate
        if (result === 'timeout') {
          log('warn', `not connected within ${connectTimeoutMs}ms; SDK keeps reconnecting`)
        }
      } catch (error) {
        log('error', `startup failed: ${reasonOf(error)}`)
        await stopRuntime()
        throw error
      } finally {
        if (connectTimer) {
          clearTimeout(connectTimer)
          connectTimer = null
        }
        finishWait = null
        failWait = null
      }
    },

    stop: stopRuntime,

    send(text) {
      if (!started || stopped || !output) return Promise.resolve(false)
      if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

      const target = { ...output }
      const inbound = lastInbound
      const deadline = now() + sendTimeoutMs
      let resolve
      const promise = new Promise((done) => {
        resolve = done
      })
      const item = {
        text,
        target,
        inbound,
        deadline,
        settled: false,
        resolve,
        timer: null,
      }
      item.timer = setTimeout(() => settle(item, false), sendTimeoutMs)
      item.timer.unref?.()

      queue.push(item)
      if (!pumping) pump()
      return promise
    },
  }
}
