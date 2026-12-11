// WeCom runtime: SDK lifecycle, ready state, inbound filtering delivery,
// window pinning (/set-window-here) and serial outbound delivery per send call.
//
// Window pinning (backend contract §15): the output point is the pinned window
// { chatId } (DM = sender userid, group = chatid). It is written only by the
// bootstrap (first valid input) or the backend-owned /set-window-here command;
// normal input never moves it and input from other windows is silently ignored.
//
// The core serializes send calls (backend contract §1); the backend-originated
// fixed-window receipt shares the same internal promise chain so the two paths
// never call the platform API concurrently. Every chain op is finite-time (send
// deadline / receipt deadline or stop race), and stop() settles the live item,
// skips queued ops and drains the chain.
//
// `createRuntime` is injectable for tests (fake createClient/sendInput/now).
// The public backend contract is only implemented by index.mjs.

import { isTerminalSdkError } from './client.mjs'
import {
  createSeenStore,
  isAllowedSender,
  msgidOf,
  normalizeInbound,
} from './inbound.mjs'
import { MAX_REPLY_BYTES, segmentText } from './segment.mjs'

const TAG = '[dsh-imi:backend:wecom]'
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

function safeCode(error) {
  const value = error?.errcode ?? error?.code ?? error?.name
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value) return value
  return 'ERROR'
}

function errorLabel(error) {
  const value = error?.errcode ?? error?.code
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value) return value
  // Plain `new Error('Authentication failed: ...')` has name "Error"; do not
  // let that generic name mask the useful auth-failed summary.
  if (typeof error?.name === 'string' && error.name && error.name !== 'Error') {
    return error.name
  }
  if (typeof error?.message === 'string' && /^Authentication failed/i.test(error.message)) {
    return 'auth-failed'
  }
  return 'ERROR'
}

function stoppedError() {
  return Object.assign(new Error('wecom backend stopped'), { code: 'STOPPED' })
}

function notReadyError() {
  return Object.assign(new Error('wecom backend not ready'), { code: 'NOT_READY' })
}

function timeoutError() {
  return Object.assign(new Error('wecom send deadline exceeded'), { code: 'TIMEOUT' })
}

function ackError(errcode) {
  return Object.assign(new Error('wecom send ack error'), {
    code: 'ACK_ERROR',
    errcode,
  })
}

function formatAttempt(attempt) {
  return Number.isInteger(attempt) ? String(attempt) : '?'
}

/**
 * Create a WeCom runtime.
 * @param {object} options
 * @param {object} options.config - parsed config.
 * @param {object} options.logger - context.logger.
 * @param {(text: string) => unknown} options.sendInput - core input.
 * @param {(args: {config: object, logger: object}) => Promise<object>} options.createClient
 * @param {() => number} [options.now]
 * @param {number} [options.replyTimeoutMs] - fixed-reply deadline (default sendTimeoutMs).
 */
export function createRuntime({
  config,
  logger,
  sendInput,
  createClient,
  now = () => Date.now(),
  replyTimeoutMs: replyTimeoutMsOption,
}) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('createRuntime: config is required')
  }
  if (!logger) throw new TypeError('createRuntime: logger is required')
  if (typeof sendInput !== 'function') {
    throw new TypeError('createRuntime: sendInput must be a function')
  }
  if (typeof createClient !== 'function') {
    throw new TypeError('createRuntime: createClient must be a function')
  }
  if (typeof now !== 'function') {
    throw new TypeError('createRuntime: now must be a function')
  }

  if (!Array.isArray(config.allowedUsers)) {
    throw new TypeError('createRuntime: allowedUsers must be an array')
  }
  const allowedUsers = config.allowedUsers
  const sendTimeoutMs = config.sendTimeoutMs
  const replyTimeoutMs = Number.isFinite(replyTimeoutMsOption) && replyTimeoutMsOption > 0
    ? replyTimeoutMsOption
    : sendTimeoutMs
  const seen = createSeenStore()

  let started = false
  let starting = false
  let stopped = false
  let ready = false
  let client = null
  let windowPin = null // pinned window { chatId } | null (never persisted)

  let currentItem = null
  let serial = Promise.resolve()
  let signalStop
  const stoppedSignal = new Promise((resolve) => {
    signalStop = resolve
  })

  function log(level, message) {
    try {
      logger[level]?.(`${TAG} ${message}`)
    } catch {
      // Logging must never break the backend.
    }
  }

  // Outbound serial point (contract §1/§15): core-driven sends and the
  // backend-originated fixed receipt must never call the platform concurrently.
  // Op errors are logged, not rethrown.
  function runSerial(op) {
    const run = serial.then(() => op())
    serial = run.catch((error) => {
      log('warn', `serial op failed (${safeCode(error)})`)
    })
  }

  function callCore(text) {
    try {
      const result = sendInput(text)
      if (result && typeof result.then === 'function') {
        result.catch((error) => {
          log('warn', `core input failed (${safeCode(error)})`)
        })
      }
    } catch (error) {
      log('warn', `core input threw (${safeCode(error)})`)
    }
  }

  function handleFrame(frame) {
    if (!started || stopped || !ready) return
    try {
      const msgid = msgidOf(frame)
      if (!msgid) return
      const inbound = normalizeInbound(frame)
      if (!inbound) return
      if (!seen.remember(msgid)) return
      if (!isAllowedSender(inbound.senderId, allowedUsers)) {
        log('info', 'ignored inbound message from a user outside allowedUsers')
        return
      }

      const target = { chatId: inbound.chatId }

      // Backend-owned command (contract §15): matched on the mention-stripped
      // body before quote assembly, so a platform quote never hides it and
      // user-typed "> " lines stay part of the body. It never reaches input().
      if (inbound.body.trim() === SET_WINDOW_HERE) {
        windowPin = target
        sendWindowReply(target)
        log('info', 'window pinned by command')
        return
      }

      // Window filter (contract §5/§7): the first valid input pins the window
      // (bootstrap); afterwards input from other windows is silently ignored —
      // no input(), no reply, no hint to the pinned window.
      if (windowPin === null) windowPin = target
      else if (windowPin.chatId !== target.chatId) return

      // The pinned window must be visible before core can synchronously enqueue
      // a reply from inside its input handler.
      log('info', `accepted ${inbound.chatType} message`)
      callCore(inbound.text)
    } catch (error) {
      log('warn', `inbound message failed (${safeCode(error)})`)
    }
  }

  function bindClient(target) {
    const isCurrent = () => !stopped && client === target
    target.on('authenticated', () => {
      if (!isCurrent()) return
      ready = true
      log('info', 'connected')
    })
    target.on('disconnected', () => {
      if (!isCurrent()) return
      ready = false
      log('warn', 'disconnected; SDK will reconnect')
    })
    target.on('reconnecting', (attempt) => {
      if (!isCurrent()) return
      ready = false
      log('warn', `reconnecting (attempt=${formatAttempt(attempt)})`)
    })
    target.on('error', (error) => {
      if (!isCurrent()) return
      const label = errorLabel(error)
      if (isTerminalSdkError(error)) {
        ready = false
        log('error', `terminal SDK error (${label}); restart required`)
      } else {
        log('warn', `SDK error (${label})`)
      }
    })
    target.on('message', (frame) => {
      if (!isCurrent()) return
      handleFrame(frame)
    })
    target.on('event.disconnected_event', () => {
      if (!isCurrent()) return
      ready = false
      log('warn', 'connection replaced by another client; restart required')
    })
  }

  function detachClient(target) {
    if (!target) return
    try {
      target.disconnect()
    } catch (error) {
      log('warn', `disconnect failed (${safeCode(error)})`)
    }
    try {
      target.removeAllListeners?.()
    } catch {
      // Best effort.
    }
  }

  function cleanupAfterStartFailure(target) {
    if (client === target) client = null
    started = false
    ready = false
    detachClient(target)
  }

  async function start() {
    if (started) throw new Error('dsh-imi wecom: runtime already started')
    if (starting) throw new Error('dsh-imi wecom: runtime already starting')
    if (stopped) throw new Error('dsh-imi wecom: runtime already stopped')

    starting = true
    let nextClient = null
    try {
      nextClient = await createClient({ config, logger })
      if (stopped) throw stoppedError()

      client = nextClient
      bindClient(nextClient)
      // Set started before connect so an SDK that authenticates synchronously
      // cannot lose the first message in the started/ready race.
      started = true

      const connected = nextClient.connect()
      if (connected && typeof connected.then === 'function') {
        connected.catch((error) => {
          if (!stopped && client === nextClient) {
            log('warn', `connect failed (${safeCode(error)})`)
          }
        })
      }
      log('info', 'started; waiting for authenticated')
    } catch (error) {
      cleanupAfterStartFailure(nextClient)
      throw error
    } finally {
      starting = false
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

  async function stop() {
    if (stopped) return
    stopped = true
    started = false
    ready = false
    // Unblocks a hung receipt and the in-flight platform-call race so the
    // serial chain can be drained without waiting for their deadlines.
    signalStop()

    const current = client
    client = null

    if (currentItem) {
      settleItem(currentItem, false)
      currentItem = null
    }

    windowPin = null
    seen.clear()
    detachClient(current)

    // Queued ops observe `stopped`: send items settle false and receipt ops
    // skip. Awaiting the drained chain guarantees no backend send code runs
    // after stop() returns; every op is finite-time (deadline/stop race).
    await serial
  }

  function ackFailure(result) {
    if (!result || typeof result !== 'object') return null
    if (result.errcode === undefined || result.errcode === null) return null
    const numeric = Number(result.errcode)
    if (Number.isFinite(numeric) && numeric === 0) return null
    return ackError(result.errcode)
  }

  function deliverReply(target) {
    // Promise wrapped so a synchronous SDK throw is a rejection (thus a logged
    // failure), never an unhandled serial-op error.
    return Promise.resolve().then(async () => {
      if (stopped) throw stoppedError()
      if (!ready) throw notReadyError()
      const active = client
      if (!active) throw stoppedError()
      const result = await active.sendMessage(target.chatId, {
        msgtype: 'markdown',
        markdown: { content: WINDOW_REPLY_TEXT },
      })
      const failed = ackFailure(result)
      if (failed) throw failed
    })
  }

  // Backend-originated fixed-window receipt (contract §15): one short bubble on
  // the shared serial chain. The deadline starts when the op runs (waiting
  // behind a send does not consume it); timeout/failure only logs and never
  // rolls back the pin. No item, no core event, no footer.
  function sendWindowReply(target) {
    runSerial(async () => {
      if (stopped) return
      let timer
      let outcome = 'fail'
      try {
        const delivery = deliverReply(target).then(
          () => 'ok',
          () => (stopped ? 'stopped' : 'fail'),
        )
        outcome = await Promise.race([
          delivery,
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

  // One platform attempt bounded by the item deadline. `submit` runs only
  // after the remaining time is known to be positive, so a deadline edge tick
  // can never start an extra physical bubble.
  async function callWithDeadline(submit, deadline) {
    const remaining = deadline - now()
    if (remaining <= 0) throw timeoutError()
    let timer
    try {
      const call = Promise.resolve().then(submit)
      const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(timeoutError()), remaining)
        timer.unref?.()
      })
      return await Promise.race([call, timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function deliver(item) {
    const chunks = segmentText(item.text, MAX_REPLY_BYTES)
    if (chunks.length === 0) throw new Error('empty outbound message')

    for (const chunk of chunks) {
      if (stopped || item.settled) throw stoppedError()
      if (!ready) throw notReadyError()
      if (now() >= item.deadline) throw timeoutError()

      const active = client
      if (!active) throw stoppedError()
      const result = await Promise.race([
        callWithDeadline(() => {
          // The call is submitted from a microtask; stop may have landed after
          // the synchronous checks above. Never start a platform call after it.
          if (stopped || item.settled) throw stoppedError()
          return active.sendMessage(item.target.chatId, {
            msgtype: 'markdown',
            markdown: { content: chunk },
          })
        }, item.deadline),
        stoppedSignal.then(() => {
          throw stoppedError()
        }),
      ])
      const failed = ackFailure(result)
      if (failed) throw failed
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
      // Per-chunk ready checks already passed; do not let a late
      // disconnected/terminal event turn an already-delivered message
      // into false (review N1).
      ok = !stopped && !item.settled
    } catch (error) {
      if (!item.settled && !stopped) {
        log('warn', `send failed (${safeCode(error)})`)
      }
      ok = false
    } finally {
      if (currentItem === item) currentItem = null
      settleItem(item, ok)
    }
  }

  function send(text) {
    if (!started || stopped || !ready || !windowPin) return Promise.resolve(false)
    if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

    const target = { chatId: windowPin.chatId }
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
      timer: null,
    }

    item.timer = setTimeout(() => {
      if (item.settled) return
      log('warn', 'send timed out')
      settleItem(item, false)
    }, sendTimeoutMs)
    item.timer.unref?.()

    // The deadline starts at the call site and keeps running while the op
    // waits on the serial chain; dispatchItem skips an already-settled item.
    runSerial(() => dispatchItem(item))
    return promise
  }

  return { start, stop, send }
}

/**
 * Minimal lifecycle slot used by index.mjs. It owns exactly one runtime plus
 * the pending start, so stop can interrupt a start in progress.
 * @param {{createRuntime: () => object}} options
 */
export function createRuntimeSlot({ createRuntime }) {
  if (typeof createRuntime !== 'function') {
    throw new TypeError('createRuntimeSlot: createRuntime must be a function')
  }

  let runtime = null
  let pending = null
  let starting = false

  async function start() {
    if (runtime || pending || starting) {
      throw new Error('dsh-imi wecom: runtime already started')
    }
    starting = true
    let next = null
    try {
      next = createRuntime()
      pending = next
      await next.start()
      if (pending !== next) throw stoppedError()
      runtime = next
    } catch (error) {
      if (next) await next.stop().catch(() => {})
      throw error
    } finally {
      starting = false
      if (pending === next) pending = null
    }
  }

  async function stop() {
    const current = runtime ?? pending
    runtime = null
    pending = null
    if (current) await current.stop()
  }

  function send(text) {
    return runtime ? runtime.send(text) : Promise.resolve(false)
  }

  return { start, stop, send }
}
