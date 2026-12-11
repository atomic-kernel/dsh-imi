// WhatsApp backend runtime: lifecycle, generation guards, background fatal
// handling, reconnect backoff, window pinning (/set-window-here), dedupe/echo
// caches and serial lossless delivery per send call with 4000-UTF-16
// segmentation.
//
// Window pinning (backend contract §15): the output point is the pinned window,
// written only by the bootstrap (first valid input) or by the backend-owned
// /set-window-here command. Normal input never moves it; input from other chats
// is silently ignored.
//
// Outbound serial chain: the core serializes send calls (backend contract §1),
// but the backend-originated fixed-window receipt shares the same chain so the
// two paths never issue concurrent platform calls. Every chain op is finite-time
// (send deadline / receipt deadline or stop signal) so stop() can drain it.
// createRuntime is injectable for tests (fake session/timers/clock).
// The public backend contract is implemented by index.mjs only.

import { randomBytes } from 'node:crypto'
import { normalizeInbound, buildAccountContext, normalizeJid } from './inbound.mjs'
import { WHATSAPP_TEXT_MAX, segmentText } from './segment.mjs'

const TAG = '[dsh-imi:backend:whatsapp]'
const DEFAULT_SEND_TIMEOUT_MS = 30_000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'
const SEEN_LIMIT = 1_000
const OUTBOUND_LIMIT = 256
const OUTBOUND_TTL_MS = 5 * 60_000
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 30_000
const STOP_WAIT_MS = 2_000
const CLOSE_TIMEOUT_MS = 2_000

function codeOf(error) {
  return String(error?.code ?? error?.name ?? 'ERROR')
}

function stoppedError() {
  return Object.assign(new Error('whatsapp backend stopped'), { code: 'STOPPED' })
}

function timeoutError() {
  return Object.assign(new Error('whatsapp send deadline exceeded'), { code: 'TIMEOUT' })
}

function maskJid(user) {
  const jid = normalizeJid(user?.id) ?? normalizeJid(user?.lid)
  if (!jid) return '***'
  const digits = jid.split('@')[0]
  if (digits.length <= 7) return `${digits.slice(0, 2)}•••${digits.slice(-2)}`
  return `${digits.slice(0, 4)}••••${digits.slice(-4)}`
}

function createRecentIds(limit, ttlMs = 0, clock = Date.now) {
  const entries = new Map()
  const purge = () => {
    if (ttlMs <= 0) return
    const cutoff = clock()
    for (const [key, expiresAt] of entries) {
      if (expiresAt <= cutoff) entries.delete(key)
    }
  }
  return {
    has(key) {
      purge()
      return entries.has(key)
    },
    remember(key) {
      if (typeof key !== 'string' || !key) return
      purge()
      entries.delete(key)
      entries.set(key, ttlMs > 0 ? clock() + ttlMs : 0)
      while (entries.size > limit) entries.delete(entries.keys().next().value)
    },
  }
}

export function createRuntime({
  config,
  logger,
  sendInput,
  createSession,
  now = Date.now,
  setTimeout = globalThis.setTimeout,
  clearTimeout = globalThis.clearTimeout,
  reconnectBaseMs = RECONNECT_BASE_MS,
  reconnectMaxMs = RECONNECT_MAX_MS,
  stopWaitMs = STOP_WAIT_MS,
  replyTimeoutMs: replyTimeoutMsOption,
} = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('createRuntime: config is required')
  if (!logger) throw new TypeError('createRuntime: logger is required')
  if (typeof sendInput !== 'function') throw new TypeError('createRuntime: sendInput must be a function')
  if (typeof createSession !== 'function') throw new TypeError('createRuntime: createSession must be a function')
  if (typeof now !== 'function' || typeof setTimeout !== 'function'
    || typeof clearTimeout !== 'function') {
    throw new TypeError('createRuntime: clock/timers must be functions')
  }

  const accessMode = config.accessMode ?? 'self-only'
  const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : []
  const sendTimeoutMs = Number.isInteger(config.sendTimeoutMs) && config.sendTimeoutMs > 0
    ? config.sendTimeoutMs
    : DEFAULT_SEND_TIMEOUT_MS
  const replyTimeoutMs = Number.isInteger(replyTimeoutMsOption) && replyTimeoutMsOption > 0
    ? replyTimeoutMsOption
    : sendTimeoutMs
  const authDir = config.authDir
  const webVersion = config.webVersion
  const closeTimeoutMs = Number.isInteger(stopWaitMs) && stopWaitMs > 0 ? stopWaitMs : CLOSE_TIMEOUT_MS

  let started = false
  let starting = false
  let stopped = false
  let terminal = false
  let ready = false
  let currentSession = null
  let account = null
  let output = null // pinned window: { remoteJid } — the only output point
  let generation = 0
  let reconnectTimer = null
  let reconnectAttempt = 0
  let pendingReconnect = false
  let connecting = false
  let closing = null
  let stopPromise = null

  const seen = createRecentIds(SEEN_LIMIT, 0, now)
  const outboundRaw = createRecentIds(OUTBOUND_LIMIT, OUTBOUND_TTL_MS, now)
  const outbound = {
    has: (id) => typeof id === 'string' && outboundRaw.has(id.toUpperCase()),
    remember: (id) => {
      if (typeof id !== 'string' || !id) return
      outboundRaw.remember(id.toUpperCase())
    },
  }

  let currentItem = null

  // Outbound serial point (contract §1/§15): core-driven sends and the
  // backend-originated fixed-window receipt never call the platform
  // concurrently. Every op is finite-time; op errors are logged, not rethrown.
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
      log('warn', `serial op failed (${codeOf(error)})`)
    })
  }

  const withTimeout = (promise, timeoutMs) => new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(timeoutError())
    }, timeoutMs)
    timer?.unref?.()
    Promise.resolve(promise).then(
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
    if (item.timer) {
      clearTimeout(item.timer)
      item.timer = null
    }
    item.resolve(ok)
  }

  function cancelItem(item) {
    if (!item || item.cancelled) return
    item.cancelled = true
    try {
      item.rejectCancel(Object.assign(new Error('whatsapp send cancelled'), { code: 'STOPPED' }))
    } catch {
      // cancel rejection is observed by sendChunk and a no-op catch
    }
  }

  function failPendingSends() {
    const current = currentItem
    currentItem = null
    if (current) {
      cancelItem(current)
      settleItem(current, false)
    }
  }

  // Backend-originated fixed-window receipt (contract §15): one short bubble on
  // the shared serial chain, finite time. Timeout/failure only logs and never
  // rolls back the pin. The session/generation snapshot is the one that
  // delivered the command; a reconnect in between abandons the receipt.
  function sendWindowReply(target, session, sessionGeneration) {
    runSerial(async () => {
      if (stopped) return
      let timer
      let outcome = 'fail'
      try {
        outcome = await Promise.race([
          deliverWindowReply(target, session, sessionGeneration).then(
            () => 'ok',
            (error) => (stopped ? 'stopped' : codeOf(error)),
          ),
          stoppedSignal.then(() => 'stopped'),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), replyTimeoutMs)
            timer?.unref?.()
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

  async function deliverWindowReply(target, session, sessionGeneration) {
    if (stopped || !ready || generation !== sessionGeneration
      || currentSession !== session) {
      throw stoppedError()
    }
    if (!session || typeof session.sendText !== 'function') {
      throw new Error('session sendText is unavailable')
    }
    const messageId = randomBytes(10).toString('hex').toUpperCase()
    outbound.remember(messageId)
    const pending = session.sendText(target.remoteJid, WINDOW_REPLY_TEXT, { messageId })
    // Register the late result id too (same shape as sendChunk): a self-chat
    // echo may carry the server id instead of the requested one.
    Promise.resolve(pending).then(
      (result) => {
        const id = result?.key?.id
        if (typeof id === 'string' && id) outbound.remember(id)
      },
      () => {},
    )
    await pending
  }

  async function closeSession(session) {
    if (!session) return
    if (currentSession === session) currentSession = null
    const promise = Promise.resolve()
      .then(() => session.close())
      .catch((error) => {
        log('warn', `session close failed (${codeOf(error)})`)
      })
    closing = promise
    try {
      await withTimeout(promise, closeTimeoutMs)
    } catch (error) {
      log('warn', `session close timed out (${codeOf(error)})`)
    } finally {
      if (closing === promise) closing = null
    }
  }

  function clearReconnectTimer() {
    if (!reconnectTimer) return
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  function scheduleReconnect() {
    if (stopped || terminal) return
    if (starting || connecting) {
      pendingReconnect = true
      return
    }
    if (reconnectTimer || currentSession) return
    const scheduledGeneration = generation
    reconnectAttempt += 1
    const delay = Math.min(
      reconnectMaxMs,
      reconnectBaseMs * 2 ** Math.min(reconnectAttempt - 1, 8),
    )
    log('warn', `connection closed; reconnecting in ${delay}ms`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void reconnect(scheduledGeneration)
    }, delay)
    reconnectTimer?.unref?.()
  }

  async function reconnect(scheduledGeneration) {
    if (stopped || terminal || connecting || currentSession) return
    if (scheduledGeneration !== generation) return
    connecting = true
    try {
      if (closing) {
        await withTimeout(closing.catch(() => undefined), closeTimeoutMs).catch(() => undefined)
      }
      if (stopped || terminal || currentSession || scheduledGeneration !== generation) return
      await connectSession()
      if (stopped || terminal) return
      log('info', 'reconnected')
    } catch (error) {
      ready = false
      account = null
      if (stopped || terminal) return
      if (error?.fatal === true) {
        ready = false
        terminal = true
        failPendingSends()
        clearReconnectTimer()
        log('error', `reconnect terminated (${codeOf(error)})`)
        return
      }
      log('warn', `reconnect failed (${codeOf(error)})`)
      scheduleReconnect()
    } finally {
      connecting = false
      if (pendingReconnect) {
        if (!stopped && !terminal && !currentSession && !reconnectTimer) {
          pendingReconnect = false
          scheduleReconnect()
        } else if (stopped || terminal || currentSession || reconnectTimer) {
          pendingReconnect = false
        }
      }
    }
  }

  function handleOpen(user) {
    const nextAccount = buildAccountContext(user)
    if (!nextAccount) {
      ready = false
      terminal = true
      failPendingSends()
      clearReconnectTimer()
      log('error', 'linked account identity is invalid')
      const session = currentSession
      if (session) {
        generation += 1
        currentSession = null
        void closeSession(session)
      }
      return
    }
    account = nextAccount
    ready = true
    reconnectAttempt = 0
    log('info', `connected as ${maskJid(user)}`)
  }

  function handleSessionClose(session, info) {
    if (stopped || terminal) return
    ready = false
    if (info?.fatal === true) {
      terminal = true
      failPendingSends()
      clearReconnectTimer()
      log('error', `connection terminated (${info.code ?? 'ERROR'})`)
      if (currentSession === session) {
        generation += 1
        currentSession = null
      }
      void closeSession(session)
      return
    }

    failPendingSends()
    if (currentSession === session) {
      generation += 1
      currentSession = null
    }
    log('warn', `connection closed (${info?.statusCode ?? info?.code ?? 'ERROR'})`)
    void closeSession(session).finally(() => scheduleReconnect())
  }

  function handleInbound(rawMessage) {
    if (stopped || terminal || !ready || !account) return
    const key = rawMessage?.key
    if (key?.fromMe === true && typeof key.id === 'string' && outbound.has(key.id)) return
    const inbound = normalizeInbound(rawMessage, {
      account,
      accessMode,
      allowedUsers,
    })
    if (!inbound) return
    const dedupeKey = `${inbound.remoteJid}:${inbound.messageId}`
    if (seen.has(dedupeKey)) return
    seen.remember(dedupeKey)

    // Window pinning (contract §15). Command matching uses the mention-stripped
    // trimmed body BEFORE quote assembly: a platform quote never hides the
    // command and user-typed "> " lines stay ordinary input. It runs after
    // accessMode/allowedUsers and never reaches core. Any chat may pin.
    const windowKey = inbound.remoteJid
    if (inbound.body === SET_WINDOW_HERE) {
      const target = { remoteJid: windowKey }
      output = target
      log('info', `window pinned by command (${inbound.kind})`)
      sendWindowReply(target, currentSession, generation)
      return
    }

    // Pinned-window filter (contract §5/§7): the first valid input pins the
    // window (bootstrap, no receipt); later input from other chats is silently
    // ignored — no input(), no reply, no hint to the pinned window.
    if (output && output.remoteJid !== windowKey) return
    if (!output) output = { remoteJid: windowKey }
    log('info', `accepted ${inbound.kind} message`)
    callCore(inbound.text)
  }

  async function connectSession() {
    if (stopped || terminal || currentSession) return currentSession
    const sessionGeneration = ++generation
    const ref = { session: null }
    const session = createSession({
      authDir,
      webVersion,
      logger,
      onOpen: (user) => {
        if (stopped || terminal || generation !== sessionGeneration
          || currentSession !== ref.session) return
        handleOpen(user)
      },
      onMessage: (message) => {
        if (stopped || terminal || generation !== sessionGeneration
          || currentSession !== ref.session || !ready) return
        handleInbound(message)
      },
      onClose: (info) => {
        if (stopped || terminal || generation !== sessionGeneration
          || currentSession !== ref.session) return
        handleSessionClose(ref.session, info)
      },
    })
    ref.session = session
    currentSession = session
    try {
      await session.start()
      return session
    } catch (error) {
      ready = false
      account = null
      if (currentSession === session) {
        currentSession = null
        generation += 1
      }
      await closeSession(session)
      throw error
    }
  }

  function onItemDeadline(item) {
    if (!item || item.settled) return
    // Capture before any settle: the B3 damage decision must not depend on
    // item.settled being false after we already settled it. Only a dispatched
    // current item reached the platform; a send still queued behind a receipt
    // is skipped by dispatchItem (D8) without tearing the connection down.
    const wasCurrent = item === currentItem && item.dispatched === true && !item.settled
    if (wasCurrent) damageConnection('send deadline exceeded')
    item.timedOut = true
    cancelItem(item)
    settleItem(item, false)
  }

  function damageConnection(reason) {
    if (stopped || terminal || !currentSession || !ready) return false
    const session = currentSession
    ready = false
    failPendingSends()
    generation += 1
    currentSession = null
    clearReconnectTimer()
    log('warn', `${reason}; closing connection and reconnecting`)
    void closeSession(session).finally(() => scheduleReconnect())
    return true
  }

  async function sendChunk(item, session, sessionGeneration, chunk) {
    if (stopped || item.settled || !ready || generation !== sessionGeneration
      || currentSession !== session) {
      throw stoppedError()
    }
    const remaining = item.deadline - now()
    if (remaining <= 0) throw timeoutError()
    const messageId = randomBytes(10).toString('hex').toUpperCase()
    outbound.remember(messageId)
    const pending = session.sendText(item.target.remoteJid, chunk, { messageId })
    // Register a late result id too; the send may resolve after cancellation.
    Promise.resolve(pending).then(
      (result) => {
        const id = result?.key?.id
        if (typeof id === 'string' && id) outbound.remember(id)
      },
      () => {},
    )
    const result = await Promise.race([pending, item.cancel])
    if (item.timedOut || item.settled || stopped) throw timeoutError()
    return result
  }

  async function deliver(item, session, sessionGeneration) {
    const chunks = segmentText(item.text, WHATSAPP_TEXT_MAX)
    if (chunks.length === 0) throw new Error('empty outbound message')
    for (const chunk of chunks) {
      if (stopped || item.settled || !ready || generation !== sessionGeneration
        || currentSession !== session) {
        throw stoppedError()
      }
      await sendChunk(item, session, sessionGeneration, chunk)
    }
  }

  async function dispatchItem(item, session, sessionGeneration) {
    // D2/D8: queued ops observe stop; a deadline that fired while queued already
    // settled the item (settle is idempotent), so nothing is delivered.
    if (stopped || item.settled) {
      if (currentItem === item) currentItem = null
      settleItem(item, false)
      return
    }
    currentItem = item
    item.dispatched = true
    try {
      await deliver(item, session, sessionGeneration)
      // A timeout/damage may have settled the item while the last chunk was
      // in flight. Never report a failed item as a success.
      if (item.settled || !ready || sessionGeneration !== generation) return
      // R3: a successful send must clear its timer before resolving true.
      if (item.timer) {
        clearTimeout(item.timer)
        item.timer = null
      }
      settleItem(item, true)
    } catch (error) {
      if (!item.settled && !stopped) log('warn', `send failed (${codeOf(error)})`)
    } finally {
      if (currentItem === item) currentItem = null
      if (!item.settled) settleItem(item, false)
    }
  }

  function send(text) {
    if (!started || stopped || terminal || !ready || !currentSession || !output) {
      return Promise.resolve(false)
    }
    if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

    const target = { remoteJid: output.remoteJid }
    const deadline = now() + sendTimeoutMs
    // Snapshot session + generation in the same synchronous block as the
    // target: a reconnect before dispatch must not send on the new session.
    const session = currentSession
    const sessionGeneration = generation
    let resolve
    let rejectCancel
    const promise = new Promise((done) => {
      resolve = done
    })
    const cancel = new Promise((_, reject) => {
      rejectCancel = reject
    })
    cancel.catch(() => {})
    const item = {
      text,
      target,
      deadline,
      settled: false,
      timedOut: false,
      cancelled: false,
      dispatched: false,
      timer: null,
      resolve,
      rejectCancel,
      cancel,
    }
    item.timer = setTimeout(() => onItemDeadline(item), sendTimeoutMs)
    item.timer?.unref?.()
    currentItem = item
    // Dispatch through the shared serial point so a receipt never overlaps this
    // send. The deadline timer starts here, queue wait included.
    runSerial(() => dispatchItem(item, session, sessionGeneration))
    return promise
  }

  async function stop() {
    if (stopped) return stopPromise ?? Promise.resolve()
    stopped = true
    started = false
    ready = false
    terminal = true
    // Unblock a hung receipt so the serial chain can drain without waiting for
    // its deadline; queued send/receipt ops observe `stopped` when they start.
    signalStop()
    clearReconnectTimer()
    pendingReconnect = false
    failPendingSends()
    generation += 1
    const session = currentSession
    currentSession = null
    stopPromise = (async () => {
      await closeSession(session)
      if (closing) {
        await withTimeout(closing.catch(() => undefined), closeTimeoutMs).catch(() => undefined)
      }
      // Queued send ops settle false in dispatchItem's first-line guard; queued
      // receipts skip. The drain is finite: an in-flight send is cancelled
      // above, and every receipt races its deadline and the stop signal.
      await serial
    })()
    return stopPromise
  }

  async function start() {
    if (started) throw new Error('dsh-imi whatsapp: runtime already started')
    if (stopped) throw new Error('dsh-imi whatsapp: runtime already stopped')
    starting = true
    started = true
    try {
      await connectSession()
      if (!terminal) {
        log('info', `started (accessMode=${accessMode})`)
        if (accessMode === 'open') {
          log('warn', 'accessMode=open: anyone who can message this account can drive the agent')
        } else if (accessMode === 'allowlist') {
          log('warn', 'accessMode=allowlist covers group senders; replies/approvals are visible to the whole group')
        }
      }
    } catch (error) {
      started = false
      ready = false
      account = null
      clearReconnectTimer()
      pendingReconnect = false
      const session = currentSession
      currentSession = null
      if (session) await closeSession(session)
      throw error
    } finally {
      starting = false
      if (!stopped && !terminal && pendingReconnect) {
        pendingReconnect = false
        scheduleReconnect()
      }
    }
  }

  return {
    start,
    stop,
    send,
    debugState() {
      return Object.freeze({
        generation,
        ready,
        currentItem: Boolean(currentItem),
      })
    },
  }
}
