// Test-only backend: the test harness is the backend.
//
// It has no platform connection and no accounts. The harness binds a sink to
// receive `imi_backend_send(text)` bubbles and submits user input through the
// `input` callback injected by the core via the start context. This module
// exists because dsh-imi loads a backend by short name; it is not a simulated
// chat service.
//
// Window pinning (/set-window-here, backend contract §15): manual has no
// platform chats, so its output point is the one implicit window (`WINDOW_KEY`).
// The harness acts as the platform: it reads the injected callback with
// getInput() and submits bubbles, so the command must be intercepted inside
// that callback wrapper, before the core input is called. The first submitted
// bubble bootstraps the pin silently; afterwards the command is the only
// explicit pin write. Because manual has no chat/topic identity, the contract's
// "other window: silently ignore" filter is unreachable here, as are @bot/DM
// addressing, allowedUsers, quote assembly and attachment filtering.
//
// Outbound serial chain: `imi_backend_send` and the backend-originated fixed
// reply share one serial chain (contract §1/§15) so they never touch the sink
// concurrently. Every chain op is finite-time (send deadline / reply deadline /
// stop signal); stop() settles queued and active sends false, never starts a
// pending reply, and awaits the drained chain.

const TAG = '[dsh-imi:backend:manual]'
const SEND_TIMEOUT_MS = 30_000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'
// windowKey (D10): manual has no multi-chat concept, so the only possible
// pinned window is this constant. `windowPin` is still a string key so the
// bootstrap/command write rule matches the other backends.
const WINDOW_KEY = 'manual'

let sink = null
let input = null // wrapper exposed by getInput(); null before start/after stop
let coreInput = null // callback injected by the core through the start context
let started = false
let stopped = true // no runtime before the first start; stop() is idempotent
let logger = null
let windowPin = null // string key | null — the only output point
let sendTimeoutMs = SEND_TIMEOUT_MS
let replyTimeoutMs = SEND_TIMEOUT_MS
let activeItem = null
let serial = Promise.resolve()
let signalStop = null
let stoppedSignal = Promise.resolve()

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function log(level, message) {
  try {
    logger?.[level]?.(`${TAG} ${message}`)
  } catch {
    // Logging must never break the backend.
  }
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/** Bind the bubble sink. Returns an idempotent unbind. */
export function bindSink(handler) {
  if (handler !== null && typeof handler !== 'function') {
    throw new TypeError('manual backend: sink must be a function or null')
  }
  sink = handler
  return () => {
    if (sink === handler) sink = null
  }
}

export function isStarted() {
  return started
}

/**
 * The `input` callback injected by imi_backend_start, wrapped so the backend
 * can intercept `/set-window-here`. Test-only accessor for the L4 harness: it
 * still returns a callable function, or null before start/after stop.
 */
export function getInput() {
  return input
}

function runSerial(op) {
  const run = serial.then(() => op())
  serial = run.catch((error) => log('warn', `serial op failed: ${reasonOf(error)}`))
}

function settleItem(item, ok) {
  if (item.settled) return
  item.settled = true
  if (item.timer) {
    clearTimeout(item.timer)
    item.timer = null
  }
  // Unblock a dispatch op that raced a sink which may never settle. The
  // `settled` check above keeps this idempotent.
  item.expire?.()
  if (activeItem === item) activeItem = null
  item.resolve(ok && !stopped)
}

function callCore(text) {
  try {
    return coreInput(text)
  } catch (error) {
    log('warn', `core input threw: ${reasonOf(error)}`)
    return undefined
  }
}

// The harness plays the platform, so this wrapper is the inbound pipeline:
// command interception happens before the core input call (contract §15);
// every other submission bootstraps the pin on first use and then reaches the
// core unchanged. manual has no other window, so there is no filter branch.
function submit(text) {
  if (!started || stopped) return undefined
  if (typeof text === 'string' && text.trim() === SET_WINDOW_HERE) {
    // Commands are the only explicit pin write. A same-window re-pin is a
    // no-op for the pin but still acknowledges.
    windowPin = WINDOW_KEY
    sendWindowReply()
    return undefined
  }
  if (typeof text === 'string' && windowPin === null) {
    // Bootstrap: the first submitted string pins silently. manual has no
    // filtering layer, so every string the harness submits is a valid input.
    windowPin = WINDOW_KEY
  }
  return callCore(text)
}

async function dispatchItem(item) {
  // D2/D8: stop skips queued sends; a deadline that fired while queued already
  // settled the item (settle is idempotent), so nothing is delivered.
  if (stopped || item.settled) {
    settleItem(item, false)
    return
  }
  activeItem = item
  let ok = false
  try {
    const handler = sink
    if (typeof handler !== 'function') throw new Error('sink is not bound')
    // `delivered` always settles and never rejects: a throwing/rejecting sink
    // must not surface as an unhandled rejection when the stop signal wins the
    // race.
    const delivered = Promise.resolve()
      .then(() => handler(item.text))
      .then(
        (result) => result !== false,
        (error) => {
          log('warn', `send failed: ${reasonOf(error)}`)
          return false
        },
      )
    ok = await Promise.race([
      delivered,
      stoppedSignal.then(() => false),
      item.expired.then(() => false),
    ])
  } catch (error) {
    log('warn', `send failed: ${reasonOf(error)}`)
  } finally {
    settleItem(item, ok)
  }
}

async function deliverReply() {
  const handler = sink
  if (typeof handler !== 'function') throw new Error('sink is not bound')
  const result = await handler(WINDOW_REPLY_TEXT)
  if (result === false) throw new Error('sink rejected the window reply')
}

// Backend-originated fixed reply (contract §15): one short bubble through the
// shared serial chain, finite-time; timeout/failure only logs and never rolls
// back the pin. manual has one window, so the reply has no target to resolve.
function sendWindowReply() {
  runSerial(async () => {
    if (stopped) return
    let timer
    try {
      const outcome = await Promise.race([
        deliverReply().then(
          () => 'ok',
          (error) => `failed (${reasonOf(error)})`,
        ),
        stoppedSignal.then(() => 'stopped'),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('timeout'), replyTimeoutMs)
          timer.unref?.()
        }),
      ])
      if (outcome !== 'ok' && outcome !== 'stopped') {
        log('warn', `window reply failed: ${outcome}`)
      }
    } finally {
      clearTimeout(timer)
    }
  })
}

export async function imi_backend_start(config, context) {
  const nextLogger = context?.logger
  const injected = context?.input
  if (!nextLogger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof injected !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (started) throw new Error('imi_backend_start: backend already started')

  logger = nextLogger
  coreInput = injected
  // Optional test-only timing knobs; the L4 profile does not set them, so the
  // defaults apply. Invalid values fall back instead of failing the load.
  sendTimeoutMs = positiveInteger(config?.sendTimeoutMs, SEND_TIMEOUT_MS)
  replyTimeoutMs = positiveInteger(config?.replyTimeoutMs, sendTimeoutMs)

  // A start is a fresh runtime: no persistence across stop/start.
  windowPin = null
  activeItem = null
  serial = Promise.resolve()
  stoppedSignal = new Promise((resolve) => {
    signalStop = resolve
  })
  stopped = false
  started = true
  input = submit
}

export async function imi_backend_stop() {
  if (!started && stopped) return
  started = false
  input = null
  stopped = true
  signalStop?.()
  if (activeItem) settleItem(activeItem, false)
  windowPin = null // no output point survives stop; a later start is fresh
  // Queued ops observe `stopped` (sends settle false, receipts skip); every op
  // is finite-time (deadline or stop signal), so the drain is bounded.
  await serial
}

export async function imi_backend_send(text) {
  if (!started || stopped || windowPin === null || sink === null) return false
  if (typeof text !== 'string' || text.trim() === '') return false

  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  let expire
  const expired = new Promise((done) => {
    expire = done
  })
  const item = {
    text,
    resolve,
    settled: false,
    expire,
    expired,
    timer: null,
  }
  // The deadline starts at the call site and keeps running while the op waits
  // on the serial chain. On timeout the item settles false and `expired`
  // unblocks the dispatch op if the sink never settles.
  item.timer = setTimeout(() => {
    if (item.settled) return
    log('warn', 'send timed out')
    settleItem(item, false)
  }, sendTimeoutMs)
  item.timer.unref?.()

  activeItem = item
  runSerial(() => dispatchItem(item))
  return promise
}
