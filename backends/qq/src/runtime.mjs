// QQ backend runtime: SDK lifecycle, inbound filtering/assembly, window pinning
// (/set-window-here), passive-reply accounting and serial lossless segmentation
// per send call.
//
// Window pinning (backend contract §15): the output point is the pinned window,
// written only by the bootstrap (first valid input) or by the backend-owned
// /set-window-here command. Normal input never moves it; input from other chats
// is silently ignored.
//
// Outbound serial chain: the core serializes send calls (contract §1), but the
// backend-originated fixed-window receipt shares the same chain so the two
// paths never issue concurrent platform calls. Every chain op is finite-time
// (send deadline / reply deadline or stop signal), so stop() can drain the
// chain. createRuntime is injectable for tests (fake bot); index.mjs is the
// only public backend surface.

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
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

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
  replyTimeoutMs: replyTimeoutMsOption,
}) {
  const cfg = config ?? {}
  const connectTimeoutMs = cfg.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const sendTimeoutMs = cfg.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
  const replyTimeoutMs =
    Number.isFinite(replyTimeoutMsOption) && replyTimeoutMsOption > 0
      ? replyTimeoutMsOption
      : sendTimeoutMs
  const allowedUsers = Array.isArray(cfg.allowedUsers) ? cfg.allowedUsers : []

  let started = false
  let stopped = false
  let bot = null
  let abortController = null
  let output = null // pinned window target { scope, targetId } — the only output point
  // Passive-reply anchor: the last inbound message whose msg_id is consumed by
  // physical bubbles (per-msg budget accounting). It follows every message that
  // reaches input() and also the intercepted command, because QQ passive replies
  // must carry the triggering msg_id and the receipt has to reply to that
  // command. It is NOT the visual quote anchor: that one (contract §9 / impl D5)
  // must follow input() only and is not implemented yet (outboundQuote
  // 'last-input' currently behaves like 'none'); a later implementation needs a
  // separate anchor.
  let lastInbound = null // { msgId, receivedAt, scope, targetId, used }
  let activeItem = null
  let serial = Promise.resolve()
  let signalStop
  const stoppedSignal = new Promise((resolve) => {
    signalStop = resolve
  })

  const botIds = new Set()
  const otherBotIds = new Set()
  const appId = stringOf(cfg.appId)
  if (appId) botIds.add(appId)

  const seen = new Set()
  const seenOrder = []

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

  // Window identity = output-point identity: chat scope + routing target.
  function windowKeyOf(scope, targetId) {
    return `${scope}:${targetId}`
  }

  function sameWindow(a, b) {
    if (!a || !b) return false
    return windowKeyOf(a.scope, a.targetId) === windowKeyOf(b.scope, b.targetId)
  }

  function pinWindow(target) {
    output = { scope: target.scope, targetId: target.targetId }
  }

  function rememberInbound(scope, targetId, msgId) {
    const inbound = {
      msgId: msgId || null,
      receivedAt: now(),
      scope,
      targetId,
      used: 0,
    }
    lastInbound = inbound
    return inbound
  }

  function runSerial(op) {
    const run = serial.then(() => op())
    serial = run.catch((error) => log('warn', `serial op failed: ${reasonOf(error)}`))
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

    const target = { scope: kind, targetId }

    // Backend-owned command (contract §15): matched on the @-stripped live body
    // before quote assembly, so a platform quote never hides it and user-typed
    // "> " lines stay part of the body. The command never reaches input().
    if (body.trim() === SET_WINDOW_HERE) {
      pinWindow(target)
      // The command message becomes the passive-reply anchor for its own
      // receipt (and for core sends that follow); see lastInbound.
      const inbound = rememberInbound(kind, targetId, messageId)
      sendWindowReply(target, inbound)
      log('info', `window pinned by command (${kind})`)
      return
    }

    // Pinned-window filter: other chats are silently ignored — no input(), no
    // reply, and the passive anchor is not refreshed.
    if (output && !sameWindow(output, target)) return
    if (!output) pinWindow(target) // bootstrap: the first valid input pins the window

    const text = assembleInbound(body, msg)
    rememberInbound(kind, targetId, messageId)
    log('info', `accepted ${kind} message`)
    callCore(text)
  }

  // Physical reply target: consumes the passive msg_id anchor (see lastInbound;
  // NOT the visual quote anchor) per platform budget.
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

  // Backend-originated fixed-window receipt (contract §15): one short bubble on
  // the shared serial chain, finite time; timeout/failure only logs and never
  // rolls back the pin.
  function sendWindowReply(target, inbound) {
    runSerial(async () => {
      if (stopped) return
      let timer
      try {
        const outcome = await Promise.race([
          deliverReply(target, inbound).then(
            () => 'ok',
            (error) => reasonOf(error),
          ),
          stoppedSignal.then(() => 'stopped'),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), replyTimeoutMs)
            timer.unref?.()
          }),
        ])
        if (outcome !== 'ok' && outcome !== 'stopped') {
          log('warn', `window reply abandoned: ${outcome}`)
        }
      } finally {
        clearTimeout(timer)
      }
    })
  }

  async function deliverReply(target, inbound) {
    if (!bot || typeof bot.sendText !== 'function') {
      throw new Error('QQBot.sendText is unavailable')
    }
    const replyTarget = buildTarget({ target, inbound })
    await Promise.resolve().then(() => bot.sendText(replyTarget, WINDOW_REPLY_TEXT))
  }

  async function dispatchItem(item) {
    // D2/D8: queued ops observe stop; a deadline that fired while the item was
    // queued already settled it (settle is idempotent), so nothing is sent.
    if (stopped || item.settled) {
      settle(item, false)
      return
    }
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
        // Stop unblocks a hung platform call so the serial chain drains
        // promptly; the stop race never counts as success.
        const outcome = await Promise.race([
          callWithDeadline(call, item.deadline).then(() => 'ok'),
          stoppedSignal.then(() => 'stopped'),
        ])
        if (outcome === 'stopped') {
          ok = false
          break
        }
      }
    } catch (error) {
      ok = false
      log('warn', `send failed: ${reasonOf(error)}`)
    } finally {
      if (activeItem === item) activeItem = null
      settle(item, ok && !stopped)
    }
  }

  async function stopRuntime() {
    if (stopped) return
    stopped = true
    started = false
    finish('stopped')
    // Unblocks a hung receipt and any in-flight platform call wait so the
    // serial chain can be drained below without waiting for their deadlines.
    signalStop()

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
    // D2: queued ops observe `stopped` and settle/skip; awaiting the drained
    // chain guarantees no backend send code runs after stop() returns. Every op
    // is finite-time: item deadlines plus the receipt deadline/stop race.
    await serial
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

      // Dispatch through the shared serial point so a receipt never overlaps
      // this send (the core's serial-call contract is unchanged). The deadline
      // timer starts here, queue wait included.
      runSerial(() => dispatchItem(item))
      return promise
    },
  }
}
