// Feishu backend runtime: SDK lifecycle, inbound filtering/quote assembly,
// window pinning (/set-window-here), and serial lossless segmentation per send
// call.
//
// Window pinning (backend contract §15): the output point is the pinned window
// `{ chatId, threadId }` (a topic is its own window). It is written only by the
// bootstrap (first valid input) or by the backend-owned /set-window-here
// command; normal input never moves it and input from other windows is silently
// ignored. The command is matched on the mention-stripped body before quote
// assembly and after allowedUsers, and never reaches core.
//
// Inbound order across quote reads is still preserved via pendingInbound (the
// injected `input` callback must be called in arrival order); pin decisions run
// inside that ordered pipeline, so they are ordered with input() as well.
//
// Outbound serial chain: the core serializes send calls (contract §1), but the
// backend-originated fixed-window receipt shares the same promise chain so the
// two paths never issue concurrent platform calls. Every chain op is
// finite-time (send deadline / receipt deadline) so the chain cannot stall;
// stop() settles live and queued sends false and awaits the drained chain.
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
const STOP_DRAIN_TIMEOUT_MS = 2_000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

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
  replyTimeoutMs,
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
  const replyDeadlineMs = replyTimeoutMs ?? sendTimeoutMs
  const sendIntervalMs = Number.isInteger(config.sendIntervalMs)
    ? config.sendIntervalMs
    : DEFAULT_SEND_INTERVAL_MS
  const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : []

  let client = null
  let ws = null
  let botOpenId = ''
  let started = false
  let stopped = false

  // Pinned window = output point, written only by bootstrap or the command.
  let windowPin = null // { chatId, threadId }
  // Topic routing anchor of the pinned window: the command message id right
  // after a re-pin, then the latest input message id. Separate from the quote
  // anchor so a re-pin never routes the next bubble to the main timeline (D5:
  // the command message is used for routing only, never as a core quote).
  let routeMessageId = null
  // Quote anchor: follows only messages that reach input().
  let anchor = null // { chatId, threadId, messageId }
  const seenIds = []
  const seenSet = new Set()
  let persistChain = Promise.resolve()

  let activeItem = null
  const pendingItems = new Set()
  let serial = Promise.resolve()
  let signalStop
  const stoppedSignal = new Promise((resolve) => {
    signalStop = resolve
  })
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

  // Outbound serial point (contract §1/§15): core-driven sends and the
  // backend-originated fixed-window receipt must never call the platform
  // concurrently. Each op is finite-time; op errors are logged, not rethrown.
  function runSerial(op) {
    const run = serial.then(() => op())
    serial = run.catch((error) => {
      log('warn', `serial op failed: ${reasonOf(error)}`)
    })
  }

  // Window identity = output-point identity: chat id + topic/thread. A null
  // thread id is exactly "no topic" (ordinary group / private chat).
  function windowKeyOf(target) {
    const chat = String(target.chatId)
    const thread = typeof target.threadId === 'string' && target.threadId !== ''
      ? target.threadId
      : null
    return thread === null ? chat : `${chat}:thread:${thread}`
  }

  function sameWindow(a, b) {
    if (!a || !b) return false
    return windowKeyOf(a) === windowKeyOf(b)
  }

  function pinWindow(target, messageId) {
    windowPin = { chatId: target.chatId, threadId: target.threadId }
    routeMessageId = messageId
  }

  function targetOf(inbound) {
    return { chatId: inbound.chatId, threadId: inbound.threadId }
  }

  // Stateless command test on the mention-stripped body (quote assembly must
  // not run before this, and user-typed "> " lines are body, so no stripping).
  function isWindowCommand(inbound) {
    return inbound.text === SET_WINDOW_HERE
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
    // Unblocks a hung receipt so the serial chain can drain without waiting
    // for its deadline.
    signalStop()

    // Resolve pending sends before the network close: a slow close must not
    // leave the core waiting on a send that can no longer be delivered. Queued
    // (not yet started) ops are settled here too, instead of relying on the
    // drain, because a Feishu HTTP call cannot be aborted (contract §1: an
    // unstarted send settles false).
    if (activeItem) settle(activeItem, false)
    for (const item of [...pendingItems]) settle(item, false)

    await closeSocket()

    // Every serial op is finite-time; bound the drain as well so a platform
    // call that ignores its deadline cannot stall shutdown.
    try {
      await withTimeout(serial.catch(() => {}), STOP_DRAIN_TIMEOUT_MS, {
        code: 'STOP_DRAIN_TIMEOUT',
        message: 'serial chain did not drain',
      })
    } catch {
      log('warn', `serial chain did not drain within ${STOP_DRAIN_TIMEOUT_MS}ms`)
    }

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
    const target = targetOf(inbound)

    // Backend-owned command (contract §15), matched on the mention-stripped
    // body before quote assembly: a platform quote never hides the command and
    // user-typed "> " lines stay part of the body. It never reaches input().
    if (isWindowCommand(inbound)) {
      pinWindow(target, inbound.lastMessageId)
      sendWindowReply(target, inbound.lastMessageId)
      log('info', `window pinned by command (${inbound.chatType})`)
      return
    }

    // Window filter (contract §5/§7): the first valid input pins the window
    // (bootstrap); afterwards input from other windows is silently ignored —
    // no input(), no reply, no hint to the pinned window.
    if (windowPin && !sameWindow(windowPin, target)) return
    if (!windowPin) pinWindow(target, inbound.lastMessageId)

    // Both anchors follow only messages that reach input() (D5). The routing
    // anchor keeps topic sends inside the topic after a command re-pin.
    routeMessageId = inbound.lastMessageId
    anchor = { ...target, messageId: inbound.lastMessageId }
    log('info', `accepted ${inbound.chatType} message`)
    callCore(`${quote}${inbound.text}`)
  }

  /**
   * Keep arrival order across quote reads without delaying messages that need
   * no quote: those are delivered synchronously, and only a quoted event (or
   * an event queued behind one) is deferred. Commands never read a quote, so
   * they skip that read but still queue behind a busy one (arrival order).
   */
  function enqueueInbound(inbound) {
    if (inboundBusy) {
      pendingInbound.push(inbound)
      return
    }
    if (isWindowCommand(inbound) || !inbound.quoteSourceId) {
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
      if (isWindowCommand(next) || !next.quoteSourceId) {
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
    pendingItems.delete(item)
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

  // Backend-originated fixed-window receipt (contract §15): one short bubble on
  // the shared serial chain, single attempt, finite time. It is not an
  // imi_backend_send call: no item, no settle duty. Timeout/failure/stop only
  // logs and never rolls back the pin; there is deliberately no retry and no
  // reply→create fallback (D9: one attempt, no second platform call).
  function sendWindowReply(target, commandMessageId) {
    runSerial(async () => {
      if (stopped) return
      const hasTopic = typeof target.threadId === 'string' && target.threadId !== ''
      // A topic receipt must reply (the only way to land inside the topic);
      // otherwise reply only when outboundQuote is enabled. The command message
      // is permitted as the receipt's quote object (D5).
      const replyTo = hasTopic || config.outboundQuote === 'last-input'
        ? commandMessageId
        : undefined
      const deadline = now() + replyDeadlineMs
      let timer = null
      let failure = ''
      let outcome = 'fail'
      try {
        const delivery = deliverWindowReply(target, replyTo, hasTopic, deadline)
          .then(() => 'ok', (error) => {
            failure = reasonOf(error)
            return 'fail'
          })
        outcome = await Promise.race([
          delivery,
          stoppedSignal.then(() => 'stopped'),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), replyDeadlineMs)
            timer.unref?.()
          }),
        ])
        // A stop is not a failure: stop() abandons pending receipts silently.
        if (!stopped && outcome === 'fail') {
          log('warn', `window reply failed: ${failure || 'unknown'}`)
        } else if (!stopped && outcome === 'timeout') {
          log('warn', 'window reply abandoned: send deadline exceeded')
        }
      } finally {
        clearTimeout(timer)
      }
    })
  }

  async function deliverWindowReply(target, replyTo, hasTopic, deadline) {
    if (stopped) throw new Error('stopped')
    await waitForInterval(target.chatId)
    if (stopped) throw new Error('stopped')
    const response = replyTo === undefined
      ? await callWithDeadline(
        () => sendCreate(client, target.chatId, WINDOW_REPLY_TEXT),
        deadline,
        now,
      )
      : await callWithDeadline(
        () => sendReply(client, replyTo, WINDOW_REPLY_TEXT, { inThread: hasTopic }),
        deadline,
        now,
      )
    markSent(target.chatId)
    const result = sendResult(response)
    if (!result.ok) {
      throw new Error(
        `code ${result.code ?? 'unknown'}${result.message ? ` ${result.message}` : ''}`,
      )
    }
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
    // Topic routing (stay inside the thread) and the optional last-input quote
    // are separate anchors: after a re-pin, routing uses the command message
    // while a core quote only ever follows input() (D5).
    const replyTo = hasTopic
      ? target.routingMessageId
      : (config.outboundQuote === 'last-input' ? target.quoteId : undefined)
    const mode = hasTopic ? 'reply (topic)' : 'reply'

    if (replyTo) {
      const ok = await attempt(
        item,
        target.chatId,
        mode,
        () => sendReply(client, replyTo, chunk, { inThread: hasTopic }),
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

  async function dispatchItem(item) {
    // D2 + D8: a queued op observes stop, and an item whose deadline fired
    // while queued was already settled (settle is idempotent) — nothing is sent.
    if (stopped || item.settled) {
      settle(item, false)
      return
    }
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

  function send(text) {
    if (!started || stopped || !windowPin) return Promise.resolve(false)
    if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

    // Same synchronous block: pin, routing anchor and quote anchor are a
    // consistent snapshot. The quote anchor only ever follows input(); the
    // topic routing anchor may be the command message right after a re-pin so
    // the first bubble still lands inside the pinned topic.
    const hasTopic = typeof windowPin.threadId === 'string' && windowPin.threadId !== ''
    const target = {
      chatId: windowPin.chatId,
      threadId: windowPin.threadId,
      routingMessageId: hasTopic ? routeMessageId : undefined,
      quoteId: anchor && sameWindow(anchor, windowPin) ? anchor.messageId : undefined,
    }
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
    pendingItems.add(item)

    runSerial(() => dispatchItem(item))
    return promise
  }

  return {
    start: startRuntime,
    stop: stopRuntime,
    send,
  }
}
