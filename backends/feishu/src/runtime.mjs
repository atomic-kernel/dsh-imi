// Feishu backend runtime: SDK lifecycle, inbound filtering/quote assembly,
// output point, and one FIFO outbound queue with lossless segmentation.
//
// createRuntime is injectable for tests (fake SDK, clock, sleep, state).
// index.mjs is the only public backend surface.

import {
  fetchBotInfo,
  fetchMessageItem,
  isRateLimited,
  sendCreate,
  sendReply,
  sendResult,
  withTimeout,
} from './api.mjs'
import { analyzeInbound } from './inbound.mjs'
import { buildQuote } from './quote.mjs'
import { FEISHU_TEXT_MAX, segmentText } from './segment.mjs'
import { loadSdk as defaultLoadSdk, sdkDomain } from './sdk.mjs'

const TAG = '[dsh-imi:backend:feishu]'
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_SEND_TIMEOUT_MS = 30_000
const DEFAULT_SEND_INTERVAL_MS = 250
const DEFAULT_QUOTE_TIMEOUT_MS = 2_000
const RATE_LIMIT_RETRY_MS = 500
const SEEN_LIMIT = 1000

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error) {
  const code = error?.providerCode ?? error?.code
  return code === undefined || code === null ? 'ERROR' : String(code)
}

/** Structured rate-limit code on a thrown SDK error, if any. */
function rateLimitOf(error) {
  for (const value of [
    error?.providerCode,
    error?.feishuCode,
    error?.code,
    error?.response?.data?.code,
    error?.data?.code,
  ]) {
    const code = Number(value)
    if (Number.isFinite(code) && isRateLimited(code)) return code
  }
  const message = reasonOf(error)
  const match = message.match(/230020|230006/)
  return match ? Number(match[0]) : null
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** Resolve with an SDK call unless it finishes after the send deadline. */
function callWithDeadline(call, deadline, now) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - now()
    if (remaining <= 0) {
      reject(new Error('send deadline exceeded'))
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('send deadline exceeded'))
    }, remaining)
    timer.unref?.()
    Promise.resolve().then(call).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function createRuntime({
  config,
  logger,
  sendInput,
  state,
  loadSdk = defaultLoadSdk,
  now = () => Date.now(),
  sleep = defaultSleep,
  quoteTimeoutMs = DEFAULT_QUOTE_TIMEOUT_MS,
}) {
  if (!config || typeof config !== 'object') throw new TypeError('createRuntime: config is required')
  if (!logger) throw new TypeError('createRuntime: logger is required')
  if (typeof sendInput !== 'function') throw new TypeError('createRuntime: sendInput must be a function')
  if (typeof loadSdk !== 'function') throw new TypeError('createRuntime: loadSdk must be a function')
  if (typeof now !== 'function') throw new TypeError('createRuntime: now must be a function')
  if (typeof sleep !== 'function') throw new TypeError('createRuntime: sleep must be a function')
  if (!state || typeof state.load !== 'function' || typeof state.save !== 'function') {
    throw new TypeError('createRuntime: state is required')
  }

  const connectTimeoutMs = config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const sendTimeoutMs = config.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
  const sendIntervalMs = Number.isInteger(config.sendIntervalMs)
    ? config.sendIntervalMs
    : DEFAULT_SEND_INTERVAL_MS
  const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : []

  let client = null
  let ws = null
  let botOpenId = ''
  let started = false
  let stopped = false

  let output = null // { chatId, threadId, lastMessageId }
  const seenIds = []
  const seenSet = new Set()
  let persistChain = Promise.resolve()

  const queue = []
  let pumping = false
  let activeItem = null
  const pendingInbound = []
  let inboundBusy = false
  const lastSendByChat = new Map()

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  function rememberSeen(messageId) {
    if (!messageId) return true
    if (seenSet.has(messageId)) return false
    seenSet.add(messageId)
    seenIds.push(messageId)
    while (seenIds.length > SEEN_LIMIT) {
      seenSet.delete(seenIds.shift())
    }
    return true
  }

  function persistSeen() {
    const snapshot = seenIds.slice()
    persistChain = persistChain
      .then(() => state.save(snapshot))
      .catch((error) => log('warn', `state save failed: ${reasonOf(error)}`))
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

  async function closeSocket() {
    const closing = ws
    ws = null
    if (!closing || typeof closing.close !== 'function') return
    try {
      // Some SDK builds can leave close() pending during a handshake; stop()
      // must still return in finite time.
      await withTimeout(
        Promise.resolve(closing.close({ force: true })),
        2_000,
        { code: 'WS_CLOSE_TIMEOUT', message: 'websocket close timed out' },
      )
    } catch (error) {
      log('warn', `websocket close failed: ${reasonOf(error)}`)
    }
  }

  async function resolveBotOpenId() {
    let info
    try {
      info = await fetchBotInfo(client, { timeoutMs: connectTimeoutMs })
    } catch (error) {
      throw new Error(`dsh-imi feishu: cannot read bot info: ${reasonOf(error)}`, { cause: error })
    }
    log('info', `bot information loaded${info.name ? ` (${info.name})` : ''}`)
    return info.openId
  }

  function connect(gateway) {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(
          `dsh-imi feishu: websocket not ready within ${connectTimeoutMs}ms`,
        ))
      }, connectTimeoutMs)
      timer.unref?.()

      const finish = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }

      let dispatcher
      try {
        dispatcher = new gateway.EventDispatcher({}).register({
          'im.message.receive_v1': (event) => {
            handleEvent(event)
          },
        })
        ws = new gateway.WSClient({
          appId: config.appId,
          appSecret: config.appSecret,
          domain: gateway.domain,
          onReady: () => {
            log('info', 'websocket ready')
            finish()
          },
          onError: (error) => {
            log('error', `websocket error: ${reasonOf(error)}`)
          },
          onReconnecting: () => {
            log('warn', 'websocket reconnecting')
          },
          onReconnected: () => {
            log('info', 'websocket reconnected')
            finish()
          },
        })
      } catch (error) {
        finish(error)
        return
      }

      let starting
      try {
        starting = ws.start({ eventDispatcher: dispatcher })
      } catch (error) {
        finish(error)
        return
      }
      Promise.resolve(starting).then(
        () => {
          if (!settled) log('info', 'websocket start resolved before ready')
        },
        (error) => {
          if (!settled) {
            log('error', `websocket start failed: ${reasonOf(error)}`)
            finish(error)
          } else if (!stopped) {
            log('warn', `websocket ended: ${reasonOf(error)}`)
          }
        },
      )
    })
  }

  async function startRuntime() {
    if (started) throw new Error('dsh-imi feishu: runtime already started')
    if (stopped) throw new Error('dsh-imi feishu: runtime already stopped')

    try {
      const sdk = await loadSdk()
      if (!sdk || typeof sdk.Client !== 'function') {
        throw new Error('dsh-imi feishu: SDK does not export Client')
      }
      if (typeof sdk.EventDispatcher !== 'function' || typeof sdk.WSClient !== 'function') {
        throw new Error('dsh-imi feishu: SDK does not export EventDispatcher/WSClient')
      }
      const domain = sdkDomain(sdk, config.domain ?? 'feishu')
      client = new sdk.Client({
        appId: config.appId,
        appSecret: config.appSecret,
        domain,
      })
      botOpenId = await resolveBotOpenId()

      const saved = await state.load()
      if (Array.isArray(saved)) {
        for (const id of saved) rememberSeen(id)
      }

      // Accept events as soon as the socket starts; the readiness wait below
      // only controls when start() returns, not whether a fast event is lost.
      started = true
      await connect({ ...sdk, domain })
    } catch (error) {
      started = false
      stopped = true
      await closeSocket()
      throw error
    }
  }

  async function stopRuntime() {
    if (stopped) return
    stopped = true
    started = false

    // Resolve pending sends before the network close: a slow close must not
    // leave the core waiting on a send that can no longer be delivered.
    if (activeItem) settle(activeItem, false)
    for (const item of queue.splice(0)) settle(item, false)
    await closeSocket()

    try {
      await persistChain
    } catch {
      // persistSeen already reported the failure.
    }
    try {
      await state.flush?.()
    } catch (error) {
      log('warn', `state flush failed: ${reasonOf(error)}`)
    }
  }

  function handleEvent(event) {
    if (!started || stopped) return

    const inbound = analyzeInbound(event, { botOpenId, allowedUsers })
    if (!inbound.accepted) {
      if (inbound.reason === 'not-allowed') log('info', 'ignored inbound message (allowedUsers)')
      return
    }

    // Dedupe is synchronous: duplicate events can arrive before a quote read
    // for an earlier event finishes.
    if (!rememberSeen(inbound.lastMessageId)) return
    persistSeen()

    enqueueInbound(inbound)
  }

  function deliverInbound(inbound, quote) {
    if (!started || stopped) return
    output = {
      chatId: inbound.chatId,
      threadId: inbound.threadId,
      lastMessageId: inbound.lastMessageId,
    }
    log('info', `accepted ${inbound.chatType} message`)
    callCore(`${quote}${inbound.text}`)
  }

  /**
   * Keep arrival order across quote reads without delaying messages that need
   * no quote: those are delivered synchronously, and only a quoted event (or
   * an event queued behind one) is deferred.
   */
  function enqueueInbound(inbound) {
    if (inboundBusy) {
      pendingInbound.push(inbound)
      return
    }
    if (!inbound.quoteSourceId) {
      deliverInbound(inbound, '')
      return
    }
    inboundBusy = true
    startQuoted(inbound)
  }

  function startQuoted(inbound) {
    void loadQuoteAndDeliver(inbound).catch((error) => {
      log('warn', `inbound quote processing failed: ${reasonOf(error)}`)
    })
  }

  async function loadQuoteAndDeliver(inbound) {
    let quote = ''
    try {
      try {
        const item = await fetchMessageItem(client, inbound.quoteSourceId, {
          timeoutMs: quoteTimeoutMs,
        })
        if (item) quote = buildQuote(item)
      } catch (error) {
        // Permission/not-found/timeout: send the body without a quote.
        log('warn', `quote unavailable (${errorCodeOf(error)}); sending body only`)
      }
      deliverInbound(inbound, quote)
    } finally {
      inboundBusy = false
      drainPendingInbound()
    }
  }

  function drainPendingInbound() {
    while (!stopped && !inboundBusy && pendingInbound.length > 0) {
      const next = pendingInbound.shift()
      if (!next.quoteSourceId) {
        deliverInbound(next, '')
        continue
      }
      inboundBusy = true
      startQuoted(next)
    }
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

  async function waitForInterval(chatId) {
    if (!(sendIntervalMs > 0)) return
    const last = lastSendByChat.get(chatId)
    if (last === undefined) return
    const wait = last + sendIntervalMs - now()
    if (wait > 0) await sleep(wait)
  }

  function markSent(chatId) {
    lastSendByChat.set(chatId, now())
  }

  async function attempt(item, chatId, mode, call) {
    for (let attemptIndex = 0; attemptIndex < 2; attemptIndex += 1) {
      if (stopped || item.settled) return false
      if (now() >= item.deadline) return false
      try {
        await waitForInterval(chatId)
        if (stopped || item.settled) return false
        if (now() >= item.deadline) return false

        const response = await callWithDeadline(call, item.deadline, now)
        markSent(chatId)
        const result = sendResult(response)
        if (result.ok) return true

        log(
          'warn',
          `${mode} failed: code ${result.code ?? 'unknown'}${result.message ? ` ${result.message}` : ''}`,
        )
        if (attemptIndex === 0 && isRateLimited(result.code)) {
          const wait = Math.min(RATE_LIMIT_RETRY_MS, item.deadline - now())
          if (wait > 0) {
            await sleep(wait)
            continue
          }
        }
        return false
      } catch (error) {
        markSent(chatId)
        log('warn', `${mode} failed: ${reasonOf(error)}`)
        if (attemptIndex === 0 && rateLimitOf(error) !== null) {
          const wait = Math.min(RATE_LIMIT_RETRY_MS, item.deadline - now())
          if (wait > 0) {
            await sleep(wait)
            continue
          }
        }
        return false
      }
    }
    return false
  }

  async function sendChunk(item, chunk) {
    const target = item.target
    const hasTopic = typeof target.threadId === 'string' && target.threadId !== ''
    const lastMessageId = target.lastMessageId
    const useReply = Boolean(lastMessageId) && (hasTopic || config.outboundQuote === 'last-input')

    if (useReply) {
      const ok = await attempt(
        item,
        target.chatId,
        hasTopic ? 'reply (topic)' : 'reply',
        () => sendReply(client, lastMessageId, chunk, { inThread: hasTopic }),
      )
      if (ok) return true
      if (stopped || item.settled || now() >= item.deadline) return false
      log('warn', 'reply failed; falling back to message.create')
    }

    return attempt(
      item,
      target.chatId,
      'create',
      () => sendCreate(client, target.chatId, chunk),
    )
  }

  function pump() {
    if (pumping) return
    pumping = true
    const run = (async () => {
      try {
        while (!stopped && queue.length > 0) {
          const item = queue.shift()
          if (!item || item.settled) continue
          activeItem = item
          let ok = true
          try {
            const chunks = segmentText(item.text, FEISHU_TEXT_MAX)
            if (chunks.length === 0) throw new Error('empty outbound message')
            for (const chunk of chunks) {
              if (stopped || item.settled) {
                ok = false
                break
              }
              if (now() >= item.deadline) throw new Error('send deadline exceeded')
              const sent = await sendChunk(item, chunk)
              if (!sent) {
                ok = false
                break
              }
            }
          } catch (error) {
            ok = false
            if (!stopped && !item.settled) log('warn', `send failed: ${reasonOf(error)}`)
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
    run.catch((error) => log('warn', `send queue failed: ${reasonOf(error)}`))
  }

  function send(text) {
    if (!started || stopped || !output) return Promise.resolve(false)
    if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

    const target = { ...output }
    let resolve
    const promise = new Promise((done) => {
      resolve = done
    })
    const item = {
      text,
      target,
      deadline: now() + sendTimeoutMs,
      settled: false,
      resolve,
      timer: null,
    }
    item.timer = setTimeout(() => {
      if (item.settled) return
      log('warn', 'send timed out')
      settle(item, false)
    }, sendTimeoutMs)
    item.timer.unref?.()

    queue.push(item)
    pump()
    return promise
  }

  return {
    start: startRuntime,
    stop: stopRuntime,
    send,
  }
}
