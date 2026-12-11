// Slack backend runtime: background Socket Mode connection loop, envelope ack,
// event dedupe, window pinning (/set-window-here), and serial outbound delivery
// per send call with 4000-unit lossless segmentation.
//
// Window pinning (backend contract §15): the output point is the pinned window
// `{ channelId, threadTs }` — channel plus thread; a channel root @mention roots
// a thread at its own ts (existing output point), so each root mention is its
// own window. The pin is written only by the bootstrap (first valid input) or
// by the backend-owned /set-window-here command; normal input never moves it and
// input from other windows is silently ignored.
//
// Outbound serial chain: the core serializes send calls (backend contract §1),
// but the backend-originated fixed-window receipt shares the same chain so the
// two paths never call chat.postMessage concurrently. Every chain op is
// finite-time (send deadline / receipt deadline or stop race), so the chain can
// never stall; stop() settles the live item, skips queued ops and awaits the
// drained chain. createRuntime is injectable for tests (fake api/socket/clock/
// timer). The public backend contract is only implemented by index.mjs.

import { isSlackAbort } from './api.mjs'
import { normalizeInbound } from './inbound.mjs'
import { SLACK_TEXT_MAX, sanitizeOutboundText, segmentText } from './segment.mjs'

const TAG = '[dsh-imi:backend:slack]'
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

export const RECONNECT_DELAYS_MS = Object.freeze([1_000, 3_000, 5_000, 10_000, 30_000])
export const MAX_SEEN_EVENT_IDS = 1000

const AUTH_FATAL_PROVIDER_CODES = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'account_inactive',
  'invalid_token',
  'token_expired',
  'missing_scope',
  'not_allowed_token_type',
])

const REQUIRED_BOT_SCOPES = Object.freeze(['app_mentions:read', 'chat:write', 'im:history'])

function codeOf(error) {
  return String(error?.providerCode ?? error?.code ?? error?.name ?? 'ERROR')
}

function stoppedError() {
  return Object.assign(new Error('slack backend stopped'), { code: 'STOPPED' })
}

function timeoutError() {
  return Object.assign(new Error('slack send deadline exceeded'), { code: 'TIMEOUT' })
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
    timer.unref?.()
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

function addSocketListener(socket, event, listener) {
  if (typeof socket.addEventListener === 'function') socket.addEventListener(event, listener)
  else if (typeof socket.on === 'function') socket.on(event, listener)
  else throw new TypeError('Slack WebSocket does not support events')
}

function eventData(event) {
  const value = event?.data ?? event
  if (typeof value === 'string') return value
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return value.toString('utf8')
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('utf8')
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8')
  }
  return null
}

function safeClose(socket, code, reason) {
  try {
    if (socket && socket.readyState < 2) socket.close(code, reason)
  } catch {
    // Closing is best-effort; stop/close handling must continue.
  }
}

function isAuthFatal(error) {
  if (AUTH_FATAL_PROVIDER_CODES.has(error?.providerCode)) return true
  return error?.status === 401 || error?.status === 403
}

function isPermanentConnectionError(error) {
  return error?.code === 'INVALID_SOCKET_URL'
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function createRuntime({
  config,
  logger,
  sendInput,
  api,
  createWebSocket = (url) => new WebSocket(url),
  now = () => Date.now(),
  sleep = defaultSleep,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  replyTimeoutMs: replyTimeoutMsOption,
} = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('createRuntime: config is required')
  if (!logger) throw new TypeError('createRuntime: logger is required')
  if (typeof sendInput !== 'function') {
    throw new TypeError('createRuntime: sendInput must be a function')
  }
  if (!api || typeof api.authTest !== 'function' || typeof api.openConnection !== 'function'
    || typeof api.postMessage !== 'function') {
    throw new TypeError('createRuntime: api is required')
  }
  if (typeof createWebSocket !== 'function') {
    throw new TypeError('createRuntime: createWebSocket must be a function')
  }

  const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : []
  const sendTimeoutMs = Number.isSafeInteger(config.sendTimeoutMs) && config.sendTimeoutMs > 0
    ? config.sendTimeoutMs
    : 30_000
  const replyTimeoutMs = Number.isSafeInteger(replyTimeoutMsOption) && replyTimeoutMsOption > 0
    ? replyTimeoutMsOption
    : sendTimeoutMs
  const connectTimeoutMs = Number.isSafeInteger(config.connectTimeoutMs)
    && config.connectTimeoutMs > 0
    ? config.connectTimeoutMs
    : 15_000
  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // Logging must never break the backend.
    }
  }

  let started = false
  let stopped = false
  let ready = false
  let socket = null
  let socketGeneration = 0
  let helloTimer = null
  let botUserId = null
  let botId = null
  let teamId = null
  let appId = null
  let everReady = false
  let linkDisabled = false

  let windowPin = null // pinned output point { channelId, threadTs } | null

  const seenSet = new Set()
  const seenOrder = []

  let currentItem = null
  let serial = Promise.resolve()
  let signalStop
  const stoppedSignal = new Promise((resolve) => {
    signalStop = resolve
  })

  let connectionController = null
  let connectionLoopPromise = null
  let connectionAttempt = 0

  // Window identity = output-point identity: channel plus thread. A threadTs of
  // null is the DM top level; channel root mentions root a thread at the mention
  // ts (existing output point), so each root mention is its own window.
  function windowKeyOf(target) {
    const channel = String(target.channelId)
    const thread = typeof target.threadTs === 'string' && target.threadTs !== ''
      ? target.threadTs
      : null
    return thread === null ? channel : `${channel}:thread:${thread}`
  }

  function sameWindow(a, b) {
    if (!a || !b) return false
    return windowKeyOf(a) === windowKeyOf(b)
  }

  // Outbound serial point (contract §1/§15): core-driven sends and the
  // backend-originated fixed-window receipt must never call chat.postMessage
  // concurrently. Every op is finite-time; op errors are logged, not rethrown.
  function runSerial(op) {
    const run = serial.then(() => op())
    serial = run.catch((error) => {
      log('warn', `serial op failed (${codeOf(error)})`)
    })
  }

  function rememberSeen(eventId) {
    if (seenSet.has(eventId)) return
    seenSet.add(eventId)
    seenOrder.push(eventId)
    while (seenOrder.length > MAX_SEEN_EVENT_IDS) {
      const oldest = seenOrder.shift()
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

  function processEvent(payload) {
    if (stopped) return
    const eventId = nonEmptyString(payload?.event_id)
    if (!eventId) return
    if (seenSet.has(eventId)) return
    rememberSeen(eventId)

    const inbound = normalizeInbound(payload, { botUserId, allowedUsers })
    if (!inbound) return

    // normalizeInbound has already applied every existing filter (event type,
    // bot/self, allowedUsers, non-empty body) and trimmed the mention-stripped
    // body. Slack events carry no quoted body and this backend never assembles
    // a quote block, so the command is matched directly on the normalized body
    // before input: a thread context never hides it and user-typed "> " lines
    // stay part of the body.
    const target = { channelId: inbound.channelId, threadTs: inbound.threadTs }

    // Backend-owned command (contract §15): any window may pin/re-pin; the
    // command never reaches input().
    if (inbound.text === SET_WINDOW_HERE) {
      windowPin = target
      log('info', 'window pinned by command')
      sendWindowReply(target)
      return
    }

    // Window filter (contract §5/§7): the first valid input pins the window
    // (bootstrap); afterwards input from other windows is silently ignored —
    // no input(), no reply, no hint to the pinned window.
    if (windowPin && !sameWindow(windowPin, target)) return
    if (!windowPin) windowPin = target

    // The pinned window must be visible before core can synchronously enqueue a
    // reply from inside its input handler.
    log('info', inbound.direct ? 'accepted direct message' : 'accepted app_mention')
    callCore(inbound.text)
  }

  function handlePacket(packet, ws, generation) {
    if (stopped || generation !== socketGeneration) return

    // Ack every envelope first, including interactive/slash_commands payloads,
    // so Slack does not retry within its 3-second window.
    if (typeof packet?.envelope_id === 'string' && packet.envelope_id) {
      if (ws?.readyState === 1) {
        try {
          ws.send(JSON.stringify({ envelope_id: packet.envelope_id }))
        } catch (error) {
          log('warn', `ack failed (${codeOf(error)})`)
        }
      }
    }

    if (packet?.type === 'disconnect') {
      const reason = typeof packet.reason === 'string' ? packet.reason : ''
      if (reason === 'link_disabled') linkDisabled = true
      else log('info', `Socket Mode disconnect (${reason || 'unknown'})`)
      safeClose(ws, 4000, reason.slice(0, 100) || 'disconnect')
      return
    }

    if (!ready) return
    if (packet?.type === 'events_api' && packet.payload?.type === 'event_callback') {
      processEvent(packet.payload)
    }
  }

  function checkScopes(identity) {
    const scopes = identity?.oauthScopes
    if (!Array.isArray(scopes)) return
    const missing = REQUIRED_BOT_SCOPES.filter((scope) => !scopes.includes(scope))
    if (missing.length > 0) {
      log('warn', `missing Slack bot scopes: ${missing.join(', ')}`)
    }
  }

  async function backoff(signal) {
    const delay = RECONNECT_DELAYS_MS[Math.min(connectionAttempt, RECONNECT_DELAYS_MS.length - 1)]
    connectionAttempt += 1
    log('warn', `retrying in ${delay}ms`)
    await sleep(delay, signal)
    return !stopped && !signal.aborted
  }

  async function connectSocket(url, signal, timeoutMs = connectTimeoutMs) {
    if (stopped || signal.aborted) throw stoppedError()

    const ws = createWebSocket(url)
    const generation = ++socketGeneration
    socket = ws

    // Narrow stop race: the socket may have been created after stop.
    if (stopped || signal.aborted) {
      safeClose(ws, 1000, 'backend stopped')
      throw stoppedError()
    }

    let helloResolve
    let helloReject
    const hello = new Promise((resolve, reject) => {
      helloResolve = resolve
      helloReject = reject
    })
    let closeResolve
    const closed = new Promise((resolve) => {
      closeResolve = resolve
    })
    let helloDone = false
    let closeInfo = { code: 0, reason: '' }

    const onMessage = (event) => {
      if (stopped || generation !== socketGeneration) return
      const raw = eventData(event)
      if (typeof raw !== 'string') return
      let packet
      try {
        packet = JSON.parse(raw)
      } catch {
        log('warn', 'ignored malformed Socket Mode JSON')
        return
      }
      if (packet?.type === 'hello') {
        if (helloDone) return
        helloDone = true
        ready = true
        appId = typeof packet.connection_info?.app_id === 'string'
          ? packet.connection_info.app_id
          : null
        connectionAttempt = 0
        helloResolve()
        return
      }
      try {
        handlePacket(packet, ws, generation)
      } catch (error) {
        log('warn', `socket packet failed (${codeOf(error)})`)
      }
    }

    const onClose = (event) => {
      // A late close from a replaced/superseded socket must not touch the
      // current connection's state. stop() is the exception: it clears the
      // current socket and must still release a pending hello/close waiter.
      const isCurrent = ws === socket && generation === socketGeneration
      if (!isCurrent && !stopped) return
      if (socket === ws) socket = null
      ready = false
      const code = Number.isFinite(Number(event?.code)) ? Number(event.code) : 0
      const reason = typeof event?.reason === 'string' ? event.reason : ''
      closeInfo = { code, reason }
      if (reason.toLowerCase().includes('link_disabled')) linkDisabled = true
      if (!helloDone) {
        helloDone = true
        helloReject(Object.assign(new Error('slack socket closed before hello'), {
          code: 'SOCKET_CLOSED',
        }))
      }
      closeResolve(closeInfo)
    }

    const onError = (event) => {
      if (stopped || generation !== socketGeneration) return
      log('warn', `socket error (${codeOf(event?.error ?? event)})`)
    }

    addSocketListener(ws, 'message', onMessage)
    addSocketListener(ws, 'close', onClose)
    addSocketListener(ws, 'error', onError)

    const helloTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : connectTimeoutMs
    const timer = setTimer(() => {
      if (helloDone) return
      helloDone = true
      helloReject(Object.assign(new Error('slack Socket Mode hello timed out'), {
        code: 'HELLO_TIMEOUT',
      }))
      safeClose(ws, 4000, 'hello timeout')
    }, helloTimeout)
    helloTimer = timer

    try {
      await hello
    } catch (error) {
      safeClose(ws, 1000, 'hello failed')
      throw error
    } finally {
      if (helloTimer === timer) helloTimer = null
      clearTimer(timer)
    }

    if (stopped || signal.aborted) {
      safeClose(ws, 1000, 'backend stopped')
      throw stoppedError()
    }
    return closed
  }

  async function runConnectionLoop(signal) {
    try {
      while (!stopped && !signal.aborted) {
        const attemptDeadline = now() + connectTimeoutMs
        const remaining = () => attemptDeadline - now()

        if (!botUserId) {
          const left = remaining()
          if (left <= 0) {
            log('warn', 'auth.test budget exhausted; will retry')
            if (!(await backoff(signal))) return
            continue
          }
          let identity
          try {
            identity = await api.authTest({ signal, timeoutMs: left })
          } catch (error) {
            if (stopped || signal.aborted) return
            if (isAuthFatal(error)) {
              log('error', `auth.test failed (${codeOf(error)}); giving up`)
              return
            }
            log('warn', `auth.test failed (${codeOf(error)}); will retry`)
            if (!(await backoff(signal))) return
            continue
          }

          const team = nonEmptyString(identity?.team_id)
          const user = nonEmptyString(identity?.user_id)
          const bot = nonEmptyString(identity?.bot_id)
          if (!team || !user || !bot) {
            // Permanent identity/protocol error: retrying every 30s cannot fix
            // a token that is not a bot token (N10).
            log('error', 'auth.test did not return a complete bot identity; giving up')
            return
          }
          teamId = team
          botUserId = user
          botId = bot
          checkScopes(identity)
        }
        if (stopped || signal.aborted) return

        const openLeft = remaining()
        if (openLeft <= 0) {
          log('warn', 'apps.connections.open budget exhausted; will retry')
          if (!(await backoff(signal))) return
          continue
        }
        let url
        try {
          url = await api.openConnection({ signal, timeoutMs: openLeft })
        } catch (error) {
          if (stopped || signal.aborted) return
          if (isAuthFatal(error) || isPermanentConnectionError(error)) {
            log('error', `apps.connections.open failed (${codeOf(error)}); giving up`)
            return
          }
          log('warn', `apps.connections.open failed (${codeOf(error)}); will retry`)
          if (!(await backoff(signal))) return
          continue
        }
        if (stopped || signal.aborted) return

        const helloLeft = remaining()
        if (helloLeft <= 0) {
          log('warn', 'Socket Mode hello budget exhausted; will retry')
          if (!(await backoff(signal))) return
          continue
        }

        let closed
        try {
          closed = await connectSocket(url, signal, helloLeft)
        } catch (error) {
          if (stopped || signal.aborted) return
          if (linkDisabled) {
            log('error', 'Socket Mode link disabled; giving up')
            return
          }
          log('warn', `Socket Mode connect failed (${codeOf(error)}); will retry`)
          if (!(await backoff(signal))) return
          continue
        }

        if (!everReady) {
          everReady = true
          const suffix = [
            appId ? `app=${appId}` : '',
            botId ? `bot=${botId}` : '',
          ].filter(Boolean).join(', ')
          log('info', `started as ${teamId}/${botUserId}${suffix ? ` (${suffix})` : ''}`)
        } else {
          log('info', 'Socket Mode reconnected')
        }

        const info = await closed
        ready = false
        if (stopped || signal.aborted) return
        if (linkDisabled || info.reason.toLowerCase().includes('link_disabled')) {
          log('error', 'Socket Mode link disabled; giving up')
          return
        }
        log('warn', `Socket Mode closed (${info.code || 'unknown'}); will retry`)
        if (!(await backoff(signal))) return
      }
    } catch (error) {
      if (!stopped) log('error', `connection loop failed (${codeOf(error)})`)
    }
  }

  function settleItem(item, ok) {
    if (!item || item.settled) return
    item.settled = true
    if (item.timer !== null) {
      clearTimer(item.timer)
      item.timer = null
    }
    item.resolve(ok)
  }

  // Backend-originated fixed-window receipt (contract §15): one short bubble on
  // the shared serial chain, single attempt, finite time (own deadline timer +
  // AbortController + stop race). Timeout/failure only logs and never rolls back
  // the pin. It is not an imi_backend_send call: no item, no settle duty, no
  // footer, no segmentation and no 429 retry.
  function sendWindowReply(target) {
    runSerial(async () => {
      if (stopped) return
      const controller = new AbortController()
      let timer = null
      let outcome = 'fail'
      try {
        const delivery = api.postMessage({
          channelId: target.channelId,
          text: WINDOW_REPLY_TEXT,
          threadTs: target.threadTs,
          signal: controller.signal,
          timeoutMs: replyTimeoutMs,
        }).then(() => 'ok', (error) => (stopped ? 'stopped' : codeOf(error)))
        outcome = await Promise.race([
          delivery,
          stoppedSignal.then(() => 'stopped'),
          new Promise((resolve) => {
            timer = setTimer(() => resolve('timeout'), replyTimeoutMs)
            timer?.unref?.()
          }),
        ])
        if (outcome !== 'ok' && outcome !== 'stopped' && !stopped) {
          log('warn', `window reply abandoned (${outcome})`)
        }
      } finally {
        if (timer !== null) clearTimer(timer)
        if (outcome !== 'ok') controller.abort()
      }
    })
  }

  async function postChunk(item, text) {
    let attempts = 0
    for (;;) {
      if (stopped || item.settled) throw stoppedError()
      const remaining = item.deadline - now()
      if (remaining <= 0) throw timeoutError()

      try {
        // Race the platform call with the stop signal so stop() can await the
        // serial chain even when a platform request never settles (test fake or
        // a transport that ignores abort). It never counts as success and never
        // changes the 429/timeout semantics below.
        await Promise.race([
          api.postMessage({
            channelId: item.target.channelId,
            text,
            threadTs: item.target.threadTs,
            signal: item.controller.signal,
            timeoutMs: remaining,
          }),
          stoppedSignal.then(() => {
            throw stoppedError()
          }),
        ])
        return
      } catch (error) {
        if (stopped || item.settled || isSlackAbort(error)) throw stoppedError()

        const rateLimited = error?.code === 'RATE_LIMITED' || error?.status === 429
        if (!rateLimited || attempts > 0) throw error
        attempts += 1

        const seconds = Number(error?.retryAfter)
        const waitMs = Number.isFinite(seconds) && seconds >= 0
          ? Math.ceil(seconds * 1_000)
          : 1_000
        if (waitMs >= item.deadline - now()) throw timeoutError()
        log('warn', `rate limited; retrying in ${waitMs}ms`)
        await sleep(waitMs, item.controller.signal)
      }
    }
  }

  async function deliver(item) {
    const prepared = sanitizeOutboundText(item.text)
    if (!prepared.trim()) throw Object.assign(new Error('empty outbound message'), { code: 'EMPTY' })
    const chunks = segmentText(prepared, SLACK_TEXT_MAX)
    if (chunks.length === 0) {
      throw Object.assign(new Error('empty outbound message'), { code: 'EMPTY' })
    }

    for (const chunk of chunks) {
      if (stopped || item.settled) throw stoppedError()
      const remaining = item.deadline - now()
      if (remaining <= 0) throw timeoutError()
      await postChunk(item, chunk)
    }
  }

  async function dispatchItem(item) {
    // D2/D8: queued ops observe stop; a deadline that fired while queued
    // already settled the item (settle is idempotent), so nothing is sent.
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
      if (!item.settled && !stopped) log('warn', `send failed (${codeOf(error)})`)
      ok = false
    } finally {
      if (currentItem === item) currentItem = null
      settleItem(item, ok)
    }
  }

  async function stopRuntime() {
    if (stopped) return
    stopped = true
    started = false
    ready = false
    // Unblocks a hung platform call and a pending receipt race so the serial
    // chain can drain without waiting for their deadlines.
    signalStop()

    try {
      connectionController?.abort()
    } catch {
      // ignore
    }
    if (helloTimer !== null) {
      clearTimer(helloTimer)
      helloTimer = null
    }

    socketGeneration += 1
    const ws = socket
    socket = null
    safeClose(ws, 1000, 'backend stopped')

    if (currentItem) {
      currentItem.controller.abort()
      settleItem(currentItem, false)
      currentItem = null
    }

    windowPin = null

    // Queued ops observe `stopped`: send items settle false and receipt ops
    // skip. Awaiting the drained chain guarantees no backend send code runs
    // after stop() returns; every op is finite-time (deadline/stop race).
    await serial
    log('info', 'stopped')
  }

  return {
    async start() {
      if (started) throw new Error('dsh-imi slack: runtime already started')
      if (stopped) throw new Error('dsh-imi slack: runtime already stopped')

      started = true
      stopped = false
      ready = false
      linkDisabled = false
      connectionAttempt = 0
      connectionController = new AbortController()
      log('info', 'starting Socket Mode')
      connectionLoopPromise = runConnectionLoop(connectionController.signal)
      connectionLoopPromise.catch((error) => {
        if (!stopped) log('warn', `connection loop failed (${codeOf(error)})`)
      })
    },

    stop: stopRuntime,

    send(text) {
      if (!started || stopped || !windowPin) return Promise.resolve(false)
      if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

      // Same synchronous block: target snapshot of the pinned window.
      const target = { ...windowPin }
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
      item.timer = setTimer(() => {
        if (item.settled) return
        log('warn', 'send timed out')
        item.controller.abort()
        settleItem(item, false)
      }, sendTimeoutMs)

      // Dispatch through the shared serial point so a receipt never overlaps
      // this send (the core's serial-call contract is unchanged). The deadline
      // timer starts here and keeps running while the op waits on the chain.
      runSerial(() => dispatchItem(item))
      return promise
    },
  }
}
