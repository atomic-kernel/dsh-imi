// Discord backend runtime: window pinning (/set-window-here), inbound dedupe/
// delivery, serial send with lossless segmentation, deadline and one 429 retry
// per chunk.
//
// Window pinning (backend contract §15): the output point is the pinned channel
// (DM channel or guild/thread channel id). It is written only by the bootstrap
// (first valid input) or by the backend-owned /set-window-here command; normal
// input never moves it and input from other channels is silently ignored.
//
// Outbound serial chain: the core serializes send calls (backend contract §1),
// but the backend-originated fixed-window receipt shares the same chain so the
// two paths never issue concurrent platform calls. Every chain op is finite-time
// (send deadline / receipt deadline or stop race), and stop() settles the live
// item, skips queued ops and awaits the drained chain.
//
// createRuntime is injectable for tests (fake api/gateway/clock/scheduler).
// The public backend contract is only implemented by index.mjs.

import { isDiscordAbort, isDiscordRateLimited } from './api.mjs'
import { normalizeInbound } from './inbound.mjs'
import { DISCORD_TEXT_MAX, segmentText } from './segment.mjs'

const TAG = '[dsh-imi:backend:discord]'
const MAX_SEEN_MESSAGE_IDS = 1_000
const DEFAULT_SEND_TIMEOUT_MS = 30_000
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_429_WAIT_MS = 1_000
const MAX_429_WAIT_MS = 10_000
const MAX_RATE_LIMIT_RETRIES = 1
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function codeOf(error) {
  return String(error?.code ?? error?.name ?? 'ERROR')
}

function stoppedError() {
  return Object.assign(new Error('discord backend stopped'), { code: 'STOPPED' })
}

function timeoutError() {
  return Object.assign(new Error('discord send deadline exceeded'), { code: 'TIMEOUT' })
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer = null
    const finish = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    timer?.unref?.()
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

export function createRuntime({
  config,
  logger,
  sendInput,
  api,
  gateway,
  now = () => Date.now(),
  sleep = defaultSleep,
  setTimeout: setTimeoutImpl = setTimeout,
  clearTimeout: clearTimeoutImpl = clearTimeout,
} = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('createRuntime: config is required')
  // Host `ctx.logger` is a callable function object (see gateway.mjs); judge by
  // the method, not by `typeof === 'object'`.
  if (typeof logger?.warn !== 'function') throw new TypeError('createRuntime: logger is required')
  if (typeof sendInput !== 'function') {
    throw new TypeError('createRuntime: sendInput must be a function')
  }
  if (!api || typeof api.createMessage !== 'function') {
    throw new TypeError('createRuntime: api.createMessage is required')
  }
  if (!gateway || typeof gateway.start !== 'function' || typeof gateway.stop !== 'function'
    || typeof gateway.setMessageHandler !== 'function'
    || typeof gateway.setReadyHandler !== 'function') {
    throw new TypeError('createRuntime: gateway is required')
  }
  if (typeof setTimeoutImpl !== 'function' || typeof clearTimeoutImpl !== 'function') {
    throw new TypeError('createRuntime: timers must be functions')
  }

  const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : []
  const outboundQuote = config.outboundQuote === 'last-input' ? 'last-input' : 'none'
  const sendTimeoutMs = Number.isInteger(config.sendTimeoutMs) && config.sendTimeoutMs > 0
    ? config.sendTimeoutMs
    : DEFAULT_SEND_TIMEOUT_MS
  const connectTimeoutMs = Number.isInteger(config.connectTimeoutMs) && config.connectTimeoutMs > 0
    ? config.connectTimeoutMs
    : DEFAULT_CONNECT_TIMEOUT_MS

  let started = false
  let starting = false
  let stopped = false
  let botId = null
  let botUsername = null
  let warnedNotReady = false
  let windowPin = null // pinned output channel id; only bootstrap or /set-window-here
  let anchor = null // { channelId, messageId } — quote anchor, follows input() only

  const seen = []
  const seenSet = new Set()

  let currentItem = null
  let serial = Promise.resolve()
  let signalStop
  const stoppedSignal = new Promise((resolve) => {
    signalStop = resolve
  })

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // Logging must never break the backend.
    }
  }

  // Outbound serial point (contract §1/§15): core-driven sends and the
  // backend-originated fixed-window receipt must never call the platform
  // concurrently. Every op is finite-time, so the chain cannot stall.
  function runSerial(op) {
    const run = serial.then(() => op())
    serial = run.catch((error) => {
      log('warn', `serial op failed (${codeOf(error)})`)
    })
  }

  function rememberSeen(messageId) {
    if (seenSet.has(messageId)) return
    seenSet.add(messageId)
    seen.push(messageId)
    while (seen.length > MAX_SEEN_MESSAGE_IDS) {
      const oldest = seen.shift()
      seenSet.delete(oldest)
    }
  }

  function callCore(text) {
    try {
      const result = sendInput(text)
      if (result && typeof result.then === 'function') {
        result.catch((error) => log('warn', `core input failed (${codeOf(error)})`))
      }
    } catch (error) {
      log('warn', `core input threw (${codeOf(error)})`)
    }
  }

  function settleItem(item, ok) {
    if (!item || item.settled) return
    item.settled = true
    if (item.timer !== null) {
      clearTimeoutImpl(item.timer)
      item.timer = null
    }
    item.resolve(ok)
  }

  // Backend-originated fixed-window receipt (contract §15): one short bubble on
  // the shared serial chain, single attempt, finite time (own deadline timer +
  // AbortController + stop race). Timeout/failure only logs and never rolls
  // back the pin. It is not an imi_backend_send call: no item, no settle duty.
  function sendWindowReply(channelId, messageId) {
    const quoteId = outboundQuote === 'last-input' ? messageId : undefined
    runSerial(async () => {
      if (stopped) return
      const deadline = now() + sendTimeoutMs
      const requestTimeoutMs = Math.max(1, Math.min(connectTimeoutMs, deadline - now()))
      const controller = new AbortController()
      let timer = null
      let outcome = 'fail'
      try {
        outcome = await Promise.race([
          Promise.resolve()
            .then(() => api.createMessage({
              channelId,
              content: WINDOW_REPLY_TEXT,
              ...(quoteId === undefined ? {} : { replyToMessageId: quoteId }),
              signal: controller.signal,
              timeoutMs: requestTimeoutMs,
            }))
            .then(() => 'ok', (error) => codeOf(error)),
          stoppedSignal.then(() => 'stopped'),
          new Promise((resolve) => {
            timer = setTimeoutImpl(() => resolve('timeout'), Math.max(1, deadline - now()))
            timer?.unref?.()
          }),
        ])
        if (outcome !== 'ok' && !stopped) {
          log('warn', `window reply abandoned (${outcome})`)
        }
      } finally {
        if (timer !== null) clearTimeoutImpl(timer)
        if (outcome !== 'ok') controller.abort()
      }
    })
  }

  function ensureActive(item) {
    if (stopped) throw stoppedError()
    if (item.settled) throw timeoutError()
  }

  function logSendFailure(error) {
    const status = Number.isFinite(error?.status) ? error.status : undefined
    const provider = error?.providerCode
    if (status === 401) {
      log('error', 'send unauthorized (401); check the bot token')
      return
    }
    if (status === 403) {
      log('warn', `send forbidden (403${provider === undefined ? '' : `, code ${provider}`})`)
      return
    }
    if (isDiscordRateLimited(error)) {
      log('warn', 'send rate limited')
      return
    }
    const detail = [
      codeOf(error),
      status === undefined ? '' : `HTTP ${status}`,
      provider === undefined ? '' : `code ${provider}`,
    ].filter(Boolean).join(' ')
    log('warn', `send failed (${detail})`)
  }

  // One platform attempt. The stop race only wraps this single API call so a
  // hung platform request cannot stall the serial chain drain; it never counts
  // as success and never changes the 429/timeout semantics below.
  async function attemptChunk(item, text, replyToMessageId) {
    ensureActive(item)
    const remaining = item.deadline - now()
    if (remaining <= 0) throw timeoutError()
    const requestTimeoutMs = Math.max(1, Math.min(connectTimeoutMs, remaining))

    const call = api.createMessage({
      channelId: item.target.channelId,
      content: text,
      ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
      signal: item.controller.signal,
      timeoutMs: requestTimeoutMs,
    })
    return await Promise.race([
      call,
      stoppedSignal.then(() => { throw stoppedError() }),
    ])
  }

  async function sendChunk(item, text, replyToMessageId) {
    let attempts = 0
    for (;;) {
      try {
        return await attemptChunk(item, text, replyToMessageId)
      } catch (error) {
        if (stopped) throw stoppedError()
        if (item.settled) throw timeoutError()
        if (isDiscordAbort(error)) throw stoppedError()
        if (!isDiscordRateLimited(error)) throw error

        attempts += 1
        if (attempts > MAX_RATE_LIMIT_RETRIES) throw error

        const rawWait = Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0
          ? error.retryAfterMs
          : DEFAULT_429_WAIT_MS
        const left = item.deadline - now()
        if (left <= 0 || rawWait >= left) throw timeoutError()
        const waitMs = Math.min(MAX_429_WAIT_MS, rawWait)
        if (waitMs >= left) throw timeoutError()
        log('warn', `rate limited; retrying in ${waitMs}ms`)
        await sleep(waitMs, item.controller.signal)
      }
    }
  }

  async function deliver(item) {
    const chunks = segmentText(item.text, DISCORD_TEXT_MAX)
    if (chunks.length === 0) throw new Error('empty outbound message')

    for (let index = 0; index < chunks.length; index += 1) {
      ensureActive(item)
      const remaining = item.deadline - now()
      if (remaining <= 0) throw timeoutError()

      const replyToMessageId = outboundQuote === 'last-input'
        && index === 0
        && item.target.lastMessageId
        ? item.target.lastMessageId
        : undefined
      await sendChunk(item, chunks[index], replyToMessageId)
      ensureActive(item)
    }
  }

  async function dispatchItem(item) {
    // D2/D8: queued ops observe stop; an item whose deadline fired while queued
    // already settled false (settle is idempotent) and must not be dispatched.
    if (stopped || item.settled) {
      settleItem(item, false)
      return
    }
    currentItem = item
    let ok = false
    try {
      await deliver(item)
      ok = !stopped && !item.settled
    } catch (error) {
      if (!item.settled && !stopped) logSendFailure(error)
      ok = false
    } finally {
      currentItem = null
      settleItem(item, ok)
    }
  }

  function handleReady(user) {
    if (stopped) return
    const id = nonEmptyString(user?.id)
    if (!id) {
      log('warn', 'ignored READY without a usable bot user id')
      return
    }
    botId = id
    botUsername = nonEmptyString(user?.username)
    warnedNotReady = false
    log('info', botUsername ? `ready as @${botUsername}` : `ready as ${id}`)
  }

  function handleMessageCreate(message) {
    if (stopped || !started) return
    if (botId === null) {
      if (!warnedNotReady) {
        warnedNotReady = true
        log('warn', 'ignored inbound message before Gateway READY')
      }
      return
    }

    const messageId = nonEmptyString(message?.id)
    if (!messageId) return
    if (seenSet.has(messageId)) return
    rememberSeen(messageId)

    const inbound = normalizeInbound(message, { botId, allowedUsers })
    if (!inbound) return

    // /set-window-here is the only backend-owned command (contract §15). It is
    // matched on the body after allowedUsers/mention/body filtering and before
    // quote assembly, so a platform quote never hides it and a user-typed "> "
    // line stays part of the body. Any chat may pin/re-pin; the command never
    // reaches input().
    if (inbound.body === SET_WINDOW_HERE) {
      windowPin = inbound.channelId
      log('info', `pinned window via command (${inbound.direct ? 'DM' : 'guild'})`)
      sendWindowReply(inbound.channelId, inbound.messageId)
      return
    }

    // Window filter (contract §5/§7): the bootstrap pins the first valid input;
    // afterwards input from other chats is silently ignored (no input, no reply).
    if (windowPin === null) windowPin = inbound.channelId
    else if (windowPin !== inbound.channelId) return

    // The pin and quote anchor must be visible before core can synchronously
    // enqueue a reply from inside its input handler. The anchor follows only
    // messages that reach input(); command messages never update it (D5).
    anchor = { channelId: inbound.channelId, messageId: inbound.messageId }
    log('info', `accepted ${inbound.direct ? 'DM' : 'guild'} message`)
    callCore(inbound.text)
  }

  async function stopRuntime() {
    if (stopped) return
    stopped = true
    started = false
    // Unblocks a hung platform call and a pending receipt race.
    signalStop()

    if (currentItem) {
      currentItem.controller.abort()
      settleItem(currentItem, false)
      currentItem = null
    }

    try {
      gateway.stop()
    } catch (error) {
      log('warn', `gateway stop failed (${codeOf(error)})`)
    }

    // D2: queued ops observe `stopped` (send ops settle false, receipt ops
    // skip); awaiting the drained chain guarantees no backend send code runs
    // after stop() returns. Every op is finite-time: item deadlines, the
    // receipt deadline and the stop race.
    await serial
  }

  return Object.freeze({
    async start() {
      if (started || starting) throw new Error('dsh-imi discord: runtime already started')
      if (stopped) throw new Error('dsh-imi discord: runtime already stopped')

      starting = true
      try {
        gateway.setMessageHandler(handleMessageCreate)
        gateway.setReadyHandler(handleReady)
        await gateway.start()
        if (stopped) throw new Error('dsh-imi discord: runtime stopped during start')
        started = true
        log('info', 'started; waiting for Gateway READY')
      } finally {
        starting = false
      }
    },

    stop: stopRuntime,

    send(text) {
      if (!started || stopped || !windowPin) return Promise.resolve(false)
      if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

      // Same synchronous block: target and quote id are a consistent snapshot.
      // The anchor is quoted only when it belongs to the pinned window; command
      // messages never become the anchor, so old-window input is not quoted
      // after a re-pin (D5).
      const target = {
        channelId: windowPin,
        lastMessageId: outboundQuote === 'last-input' && anchor?.channelId === windowPin
          ? anchor.messageId
          : undefined,
      }
      const deadline = now() + sendTimeoutMs
      let resolve
      const promise = new Promise((done) => {
        resolve = done
      })
      const item = {
        text,
        target,
        deadline,
        settled: false,
        resolve,
        controller: new AbortController(),
        timer: null,
      }

      try {
        item.timer = setTimeoutImpl(() => {
          if (item.settled) return
          log('warn', 'send timed out')
          item.controller.abort()
          settleItem(item, false)
        }, sendTimeoutMs)
        item.timer?.unref?.()
        // Dispatch through the shared serial point so a receipt never overlaps
        // this send (the core's serial-call contract is unchanged). The deadline
        // timer starts here and keeps running while the op waits on the chain.
        runSerial(() => dispatchItem(item))
      } catch (error) {
        log('warn', `send dispatch failed (${codeOf(error)})`)
        settleItem(item, false)
      }
      return promise
    },

    handleMessageCreate,
    handleReady,
  })
}
