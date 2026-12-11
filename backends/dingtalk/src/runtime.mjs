// DingTalk backend runtime: background connect loop, inbound ACK/filtering,
// window pinning (/set-window-here), in-memory dedupe and serial outbound
// delivery per send call.
//
// Window pinning (backend contract §15): the output point is the pinned window,
// written only by the bootstrap (first valid input) or by the backend-owned
// /set-window-here command. Normal input never moves it; input from other
// windows is silently ignored. The sessionWebhook is per-message and expires:
// the pinned window's target is refreshed by every accepted message (and by a
// re-pin command), never by ignored messages.
//
// Outbound serial chain: the core serializes send calls (contract §1), but the
// backend-originated fixed-window receipt shares the same chain so the two
// paths never issue concurrent platform calls. Every chain op is finite-time
// (send deadline / reply deadline / stop signal), so stop() can drain the
// chain. createRuntime is injectable for tests (fake stream
// factory/api/sleep/clock). The public backend contract is only implemented
// by index.mjs.

import { normalizeSessionWebhook } from './api.mjs'
import { normalizeInbound } from './inbound.mjs'
import { DINGTALK_TEXT_MAX, segmentText } from './segment.mjs'
import { abortableSleep, classifyConnectError, streamIsOpen } from './stream.mjs'

const TAG = '[dsh-imi:backend:dingtalk]'
const MAX_SEEN_IDS = 1000
const DEFAULT_SEND_TIMEOUT_MS = 30_000
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_RECOVERY_POLL_MS = 5000
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([1000, 3000, 5000, 10_000, 30_000])
const DEFAULT_STOP_WAIT_MS = 2000
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function codeOf(error) {
  const raw = typeof error?.code === 'string'
    ? error.code
    : typeof error?.name === 'string' ? error.name : ''
  return /^[A-Za-z0-9_.:-]{1,80}$/.test(raw) ? raw : 'ERROR'
}

function stoppedError() {
  return Object.assign(new Error('dingtalk backend stopped'), { code: 'STOPPED' })
}

function timeoutError(message = 'dingtalk operation timed out') {
  return Object.assign(new Error(message), { code: 'ETIMEDOUT' })
}

function webhookExpiredError() {
  return Object.assign(new Error('dingtalk session webhook expired'), { code: 'WEBHOOK_EXPIRED' })
}

/** Window identity: group = conversationId (routing dimension), DM = peer user id. */
function windowKeyOf(inbound) {
  return inbound.conversationType === 'group'
    ? `group:${inbound.conversationId}`
    : `dm:${inbound.senderId}`
}

function withDeadline(promise, deadline, signal, now) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      fn(value)
    }
    const onAbort = () => finish(
      reject,
      Object.assign(new Error('dingtalk stream attempt aborted'), { code: 'ABORTED' }),
    )
    if (signal?.aborted) {
      onAbort()
      return
    }
    const wait = Math.max(0, (Number.isFinite(deadline) ? deadline : now()) - now())
    timer = setTimeout(() => finish(
      reject,
      timeoutError('dingtalk stream attempt timed out'),
    ), wait)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    )
  })
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(timeoutError())
    }, Math.max(0, timeoutMs))
    timer.unref?.()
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
}

export function createRuntime({
  config,
  logger,
  sendInput,
  api,
  streamFactory,
  now = () => Date.now(),
  sleep = abortableSleep,
  pollMs = 25,
  recoveryPollMs = DEFAULT_RECOVERY_POLL_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  stopWaitMs = DEFAULT_STOP_WAIT_MS,
  replyTimeoutMs: replyTimeoutMsOption,
} = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('createRuntime: config is required')
  if (!logger) throw new TypeError('createRuntime: logger is required')
  if (typeof sendInput !== 'function') {
    throw new TypeError('createRuntime: sendInput must be a function')
  }
  if (!api || typeof api.sendText !== 'function') {
    throw new TypeError('createRuntime: api.sendText is required')
  }
  if (typeof streamFactory !== 'function') {
    throw new TypeError('createRuntime: streamFactory must be a function')
  }

  const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : []
  const sendTimeoutMs = Number.isInteger(config.sendTimeoutMs) && config.sendTimeoutMs > 0
    ? config.sendTimeoutMs
    : DEFAULT_SEND_TIMEOUT_MS
  const connectTimeoutMs = Number.isInteger(config.connectTimeoutMs) && config.connectTimeoutMs > 0
    ? config.connectTimeoutMs
    : DEFAULT_CONNECT_TIMEOUT_MS
  const retryDelays = Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
    ? retryDelaysMs.filter((value) => Number.isInteger(value) && value > 0)
    : [...DEFAULT_RETRY_DELAYS_MS]
  const delays = retryDelays.length > 0 ? retryDelays : [...DEFAULT_RETRY_DELAYS_MS]
  const stopWait = Number.isInteger(stopWaitMs) && stopWaitMs >= 0
    ? stopWaitMs
    : DEFAULT_STOP_WAIT_MS
  const replyTimeoutMs = Number.isFinite(replyTimeoutMsOption) && replyTimeoutMsOption > 0
    ? replyTimeoutMsOption
    : sendTimeoutMs

  let started = false
  let stopped = false
  let ready = false
  let client = null
  let topic = null
  let loopController = null
  let loopPromise = null
  let connectPending = null
  let windowPin = null // pinned window key (string) | null; never persisted
  let windowTarget = null // { webhook, expiresAt } of the pinned window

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

  function delayFor(index) {
    return delays[Math.min(index, delays.length - 1)]
  }

  function rememberSeen(msgId) {
    if (seenSet.has(msgId)) return
    seenSet.add(msgId)
    seen.push(msgId)
    while (seen.length > MAX_SEEN_IDS) {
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

  // Outbound serial point (contract §1/§15): core-driven sends and the
  // backend-originated fixed-window receipt must never call the platform
  // concurrently. Op errors are logged, not rethrown.
  function runSerial(op) {
    const run = serial.then(() => op())
    serial = run.catch((error) => {
      log('warn', `serial op failed (${codeOf(error)})`)
    })
  }

  /** Race a platform call against stop so the serial chain always drains. */
  function raceStop(promise) {
    return Promise.race([
      promise,
      stoppedSignal.then(() => {
        throw stoppedError()
      }),
    ])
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

  function handleInbound(payload) {
    if (!started || stopped) return
    const inbound = normalizeInbound(payload)
    if (!inbound) return

    // A group window needs the routing identity (conversationId); without it
    // the message cannot be attributed to a window, so never pin/deliver.
    if (inbound.conversationType === 'group' && !inbound.conversationId) {
      log('warn', 'ignored group message without conversationId')
      return
    }

    if (allowedUsers.length > 0 && !allowedUsers.includes(inbound.senderId)) {
      log('info', 'ignored inbound message from a user outside allowedUsers')
      return
    }

    let webhook
    try {
      webhook = normalizeSessionWebhook(inbound.sessionWebhook)
    } catch {
      log('warn', 'ignored inbound message without a trusted session webhook')
      return
    }
    if (inbound.webhookExpiresAt !== null && inbound.webhookExpiresAt <= now()) {
      log('info', 'ignored inbound message with an expired session webhook')
      return
    }
    if (seenSet.has(inbound.msgId)) {
      log('info', 'ignored duplicate inbound message')
      return
    }

    rememberSeen(inbound.msgId)
    const target = { webhook, expiresAt: inbound.webhookExpiresAt }
    const windowKey = windowKeyOf(inbound)

    // Backend-owned command (contract §15): matched on the mention-stripped,
    // trimmed body before quote assembly, so a platform quote never hides it
    // and user-typed "> " lines stay part of the body. It never reaches input().
    if (inbound.body.trim() === SET_WINDOW_HERE) {
      windowPin = windowKey
      windowTarget = target
      sendWindowReply(target)
      log('info', `window pinned by command (${inbound.conversationType})`)
      return
    }

    // Window filter (contract §5/§7): the first valid input pins the window
    // (bootstrap); afterwards input from other windows is silently ignored —
    // no input(), no reply, no hint, and no target refresh.
    if (windowPin === null) windowPin = windowKey
    else if (windowPin !== windowKey) return

    // The pinned window/target must be visible before core can synchronously
    // enqueue a reply from inside its input handler. Every accepted message
    // refreshes the per-message sessionWebhook used by later sends.
    windowTarget = target
    log('info', `accepted ${inbound.conversationType} message`)
    callCore(inbound.text)
  }

  function onCallback(response) {
    if (!started || stopped) return

    // ACK before parsing/filtering: the server re-delivers until it gets a
    // response, and core delivery must not happen before this ACK.
    const streamMessageId = nonEmptyString(response?.headers?.messageId)
    if (streamMessageId) {
      try {
        client?.socketCallBackResponse(streamMessageId, { success: true })
      } catch (error) {
        log('warn', `callback ack failed (${codeOf(error)})`)
      }
    }

    let data
    try {
      data = typeof response?.data === 'string' ? JSON.parse(response.data) : response?.data
    } catch {
      log('warn', 'ignored callback with invalid JSON')
      return
    }

    try {
      handleInbound(data)
    } catch (error) {
      log('warn', `inbound callback failed (${codeOf(error)})`)
    }
  }

  /**
   * One connect attempt. `connectPending` is cleared only after a late-settle
   * cleanup (if the attempt was abandoned) has run, so an old attempt can
   * never close a socket created by a newer one.
   */
  function createConnectAttempt(signal, deadline) {
    const task = Promise.resolve().then(() => client.connect())
    let settled = false
    let abandoned = false
    let cleaned = false

    const observed = task.then(
      () => { settled = true },
      () => { settled = true },
    )

    async function cleanupAbandoned() {
      if (!abandoned || cleaned) return
      cleaned = true
      try {
        await client?.disconnect()
      } catch (error) {
        log('warn', `abandoned connect cleanup failed (${codeOf(error)})`)
      }
    }

    let pending = null
    pending = observed.then(cleanupAbandoned).then(() => {
      if (connectPending === pending) connectPending = null
    })
    connectPending = pending

    const promise = (async () => {
      try {
        await withDeadline(task, deadline, signal, now)
        await waitForOpen(deadline, signal)
      } catch (error) {
        if (error?.code === 'ETIMEDOUT' || error?.code === 'ABORTED') {
          abandoned = true
          if (settled) await cleanupAbandoned()
        }
        throw error
      }
    })()

    return { promise }
  }

  async function waitForOpen(deadline, signal) {
    while (!streamIsOpen(client)) {
      if (signal?.aborted) {
        throw Object.assign(new Error('dingtalk stream wait aborted'), { code: 'ABORTED' })
      }
      const remaining = deadline - now()
      if (!(remaining > 0)) {
        throw timeoutError('dingtalk stream was not ready in time')
      }
      const interval = Number.isInteger(pollMs) && pollMs > 0
        ? Math.min(pollMs, remaining)
        : remaining
      await sleep(interval, signal)
    }
  }

  async function connectionLoop(signal) {
    let retryIndex = 0
    while (!stopped && !signal.aborted) {
      try {
        if (connectPending) {
          // A previous SDK connect() has not settled (it cannot be
          // cancelled); wait for its late cleanup before observing/using
          // any socket, and never start a concurrent connect.
          await sleep(recoveryPollMs, signal)
          continue
        }

        if (streamIsOpen(client)) {
          if (!ready) {
            ready = true
            retryIndex = 0
            log('info', 'stream connected')
          }
          await sleep(recoveryPollMs, signal)
          continue
        }

        if (ready) {
          ready = false
          log('warn', 'stream disconnected; reconnecting')
        }

        const deadline = now() + connectTimeoutMs
        if (client?.socket) {
          try {
            await client.disconnect()
          } catch (error) {
            log('warn', `stale stream socket cleanup failed (${codeOf(error)})`)
          }
        }
        if (stopped || signal.aborted) break

        const attempt = createConnectAttempt(signal, deadline)
        try {
          await attempt.promise
          ready = true
          retryIndex = 0
          log('info', 'stream connected')
        } catch (error) {
          if (stopped || signal.aborted) break
          const failure = classifyConnectError(error)
          ready = false
          if (failure.auth) {
            log('error', 'stream authentication failed; reconnect stopped')
            break
          }
          const delay = delayFor(retryIndex)
          retryIndex += 1
          log('warn', `stream connect failed (${failure.code}); retrying in ${delay}ms`)
          await sleep(delay, signal).catch(() => {})
        }
      } catch (error) {
        if (stopped || signal.aborted) break
        ready = false
        const delay = delayFor(retryIndex)
        retryIndex += 1
        log('warn', `stream loop error (${codeOf(error)}); retrying in ${delay}ms`)
        await sleep(delay, signal).catch(() => {})
      }
    }
    ready = false
  }

  async function startRuntime() {
    if (started) throw new Error('dsh-imi dingtalk: runtime already started')
    if (stopped) throw new Error('dsh-imi dingtalk: runtime already stopped')

    let created
    try {
      created = await streamFactory({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
      })
      const nextClient = created?.client ?? created
      const nextTopic = created?.topic
      if (!nextClient
        || typeof nextClient.registerCallbackListener !== 'function'
        || typeof nextClient.connect !== 'function'
        || typeof nextClient.disconnect !== 'function'
        || typeof nextClient.socketCallBackResponse !== 'function') {
        throw new Error('dsh-imi dingtalk: stream factory returned an invalid client')
      }
      if (typeof nextTopic !== 'string' || !nextTopic.trim()) {
        throw new Error('dsh-imi dingtalk: stream factory returned an invalid topic')
      }
      client = nextClient
      topic = nextTopic.trim()
      client.registerCallbackListener(topic, onCallback)
    } catch (error) {
      stopped = true
      started = false
      if (client) {
        try {
          await client.disconnect()
        } catch {
          // Startup cleanup must not hide the original error.
        }
      }
      client = null
      topic = null
      throw error
    }

    started = true
    ready = false
    if (stopped) {
      started = false
      try {
        await client.disconnect()
      } catch {
        // ignore
      }
      throw new Error('dsh-imi dingtalk: runtime stopped during start')
    }

    loopController = new AbortController()
    loopPromise = connectionLoop(loopController.signal)
    loopPromise.catch((error) => {
      if (!stopped) log('warn', `connection loop failed (${codeOf(error)})`)
    })
    log('info', 'started; connecting in background')
  }

  async function stopRuntime() {
    if (stopped) return
    stopped = true
    started = false
    ready = false
    // Unblocks a hung receipt and the in-flight platform-call race so the
    // serial chain can be drained without waiting for their deadlines.
    signalStop()

    try {
      loopController?.abort()
    } catch {
      // ignore
    }

    if (currentItem) {
      currentItem.controller.abort()
      settleItem(currentItem, false)
    }
    windowPin = null
    windowTarget = null

    const loop = loopPromise
    loopPromise = null
    loopController = null

    try {
      await client?.disconnect()
    } catch (error) {
      log('warn', `stream disconnect failed (${codeOf(error)})`)
    }

    if (loop) {
      try {
        await withTimeout(loop.catch(() => {}), stopWait)
      } catch {
        // An SDK connect() that ignores abort must not block shutdown forever.
      }
    }

    seen.length = 0
    seenSet.clear()

    // Queued ops observe `stopped`: send items settle false and receipt ops
    // skip. Awaiting the drained chain guarantees every send has settled and
    // no backend send code runs after stop() returns; each op is finite-time
    // (deadline / stop signal).
    await serial
  }

  // Backend-originated fixed-window receipt (contract §15): one short bubble on
  // the shared serial chain. Its deadline starts when the op runs, so waiting
  // behind an in-flight send never counts as timeout; timeout/failure only
  // logs and never rolls back the pin. No item, no core event, no footer.
  function sendWindowReply(target) {
    runSerial(async () => {
      if (stopped) return
      const controller = new AbortController()
      const deadline = now() + replyTimeoutMs
      let timer = null
      let finished = false
      stoppedSignal.then(() => {
        if (!finished) controller.abort()
      })
      try {
        const call = Promise.resolve().then(() => {
          if (stopped) throw stoppedError()
          if (target.expiresAt !== null && target.expiresAt <= now()) {
            throw webhookExpiredError()
          }
          return api.sendText({
            sessionWebhook: target.webhook,
            text: WINDOW_REPLY_TEXT,
            timeoutMs: Math.max(1, deadline - now()),
            signal: controller.signal,
          })
        })
        const outcome = await Promise.race([
          call.then(
            () => 'ok',
            (error) => (stopped ? 'stopped' : `failed (${codeOf(error)})`),
          ),
          stoppedSignal.then(() => 'stopped'),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              controller.abort()
              resolve('timeout')
            }, Math.max(0, deadline - now()))
            timer.unref?.()
          }),
        ])
        finished = true
        if (outcome === 'timeout') log('warn', 'window reply timed out')
        else if (outcome.startsWith('failed')) log('warn', `window reply ${outcome}`)
        else if (outcome === 'stopped') controller.abort()
      } finally {
        finished = true
        clearTimeout(timer)
      }
    })
  }

  async function deliver(item) {
    const chunks = segmentText(item.text, DINGTALK_TEXT_MAX)
    if (chunks.length === 0) throw new Error('empty outbound message')

    for (const chunk of chunks) {
      if (stopped || item.settled) throw stoppedError()
      const remaining = item.deadline - now()
      if (!(remaining > 0)) throw timeoutError()
      if (item.target.expiresAt !== null && item.target.expiresAt <= now()) {
        throw webhookExpiredError()
      }
      const call = Promise.resolve().then(() => api.sendText({
        sessionWebhook: item.target.webhook,
        text: chunk,
        timeoutMs: remaining,
        signal: item.controller.signal,
      }))
      await raceStop(call)
    }
  }

  async function dispatchItem(item) {
    // D2/D8: queued ops observe stop; a deadline that fired while the item was
    // queued already settled it (settle is idempotent), so nothing is sent.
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
      if (!item.settled && !stopped) {
        log('warn', `send failed (${codeOf(error)})`)
      }
      ok = false
    } finally {
      currentItem = null
      settleItem(item, ok)
    }
  }

  return {
    async start() {
      await startRuntime()
    },

    async stop() {
      await stopRuntime()
    },

    send(text) {
      if (!started || stopped || !windowPin || !windowTarget) return Promise.resolve(false)
      if (typeof text !== 'string' || !text.trim()) return Promise.resolve(false)

      const target = windowTarget
      if (target.expiresAt !== null && target.expiresAt <= now()) {
        log('warn', 'send skipped: session webhook expired')
        return Promise.resolve(false)
      }

      const deadline = now() + sendTimeoutMs
      let resolve
      const promise = new Promise((done) => {
        resolve = done
      })
      const item = {
        text,
        target: { ...target },
        deadline,
        settled: false,
        resolve,
        controller: new AbortController(),
        timer: null,
      }
      item.timer = setTimeout(() => {
        if (item.settled) return
        log('warn', 'send timed out')
        item.controller.abort()
        settleItem(item, false)
      }, sendTimeoutMs)
      item.timer.unref?.()

      // The deadline starts at the call site and keeps running while the op
      // waits on the serial chain; dispatchItem skips an already-settled item.
      runSerial(() => dispatchItem(item))
      return promise
    },
  }
}
