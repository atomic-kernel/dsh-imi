// Telegram backend runtime: long polling, inbound filtering/quote assembly,
// window pinning (/set-window-here), per-chat send budget, and serial lossless
// segmentation per send call.
//
// Window pinning (backend contract §15): the output point is the pinned window
// (chat + forum topic) and is written only by the bootstrap (first valid input)
// or by the backend-owned /set-window-here command. Normal input never moves
// it; input from other chats is silently ignored.
//
// Outbound serial chain: the core serializes send calls (backend contract §1),
// but the backend-originated fixed-window reply shares the same internal chain
// so the two paths never issue concurrent platform calls. Every chain op is
// finite-time (send deadline / reply deadline or stop), so stop() can drain it.
//
// createRuntime is injectable for tests (fake api/state/clock/sleep).
// The public backend contract is only implemented by index.mjs.

import { isTelegramAbort, isTelegramRateLimited } from './api.mjs'
import { normalizeInbound, updateIdOf } from './inbound.mjs'
import { TELEGRAM_TEXT_MAX, segmentText } from './segment.mjs'
import { MAX_SEEN_IDS } from './state.mjs'

const TAG = '[dsh-imi:backend:telegram]'
const BUDGET_WINDOW_MS = 60_000
const DEFAULT_RETRY_BASE_MS = 1_000
const DEFAULT_RETRY_MAX_MS = 30_000
const DEFAULT_STOP_WAIT_MS = 2_000
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

function codeOf(error) {
  return String(error?.code ?? error?.name ?? 'ERROR')
}

function stoppedError() {
  return Object.assign(new Error('telegram backend stopped'), { code: 'STOPPED' })
}

function timeoutError() {
  return Object.assign(new Error('telegram send deadline exceeded'), { code: 'TIMEOUT' })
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

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(timeoutError()), timeoutMs)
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

export function createRuntime({
  config,
  logger,
  sendInput,
  api,
  state,
  now = () => Date.now(),
  sleep = defaultSleep,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_RETRY_MAX_MS,
  stopWaitMs = DEFAULT_STOP_WAIT_MS,
  maxRateLimitRetries = DEFAULT_MAX_RATE_LIMIT_RETRIES,
  replyTimeoutMs: replyTimeoutMsOption,
}) {
  if (!config || typeof config !== 'object') throw new TypeError('createRuntime: config is required')
  if (!logger) throw new TypeError('createRuntime: logger is required')
  if (typeof sendInput !== 'function') {
    throw new TypeError('createRuntime: sendInput must be a function')
  }
  if (!api || typeof api.getMe !== 'function' || typeof api.getUpdates !== 'function'
    || typeof api.sendMessage !== 'function' || typeof api.getWebhookInfo !== 'function') {
    throw new TypeError('createRuntime: api is required')
  }
  if (!state || typeof state.load !== 'function' || typeof state.save !== 'function') {
    throw new TypeError('createRuntime: state is required')
  }

  const allowedUsers = Array.isArray(config.allowedUsers) ? config.allowedUsers : []
  const outboundQuote = config.outboundQuote === 'last-input' ? 'last-input' : 'none'
  const sendTimeoutMs = Number.isInteger(config.sendTimeoutMs) && config.sendTimeoutMs > 0
    ? config.sendTimeoutMs
    : 30_000
  const longPollSeconds = Math.max(0, Math.ceil((config.longPollTimeoutMs ?? 25_000) / 1_000))
  const sendLimitPerMinute = Number.isInteger(config.sendLimitPerMinute)
    && config.sendLimitPerMinute > 0
    ? config.sendLimitPerMinute
    : 15
  const replyTimeoutMs = Number.isInteger(replyTimeoutMsOption) && replyTimeoutMsOption > 0
    ? replyTimeoutMsOption
    : sendTimeoutMs

  let started = false
  let stopped = false
  let botId = null
  let botUsername = null
  let cursor = null

  const seen = []
  const seenSet = new Set()
  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  let windowPin = null // pinned window { chatId, messageThreadId } | null (never persisted)
  let lastInbound = null // quote anchor { chatId, messageThreadId, messageId } — input() only
  let loopController = null
  let loopPromise = null
  let failures = 0

  let currentItem = null
  let activeReply = null // in-flight fixed-window receipt item
  let serial = Promise.resolve()
  let signalStop
  const stoppedSignal = new Promise((resolve) => {
    signalStop = resolve
  })

  const budgets = new Map() // chat key -> recent successful send timestamps

  // Outbound serial point (contract §1/§15): core-driven sends and the
  // backend-originated fixed-window receipt must never call the platform
  // concurrently. Each op is finite-time; op errors are logged, not rethrown.
  function runSerial(op) {
    const run = serial.then(() => op())
    serial = run.catch((error) => {
      log('warn', `serial op failed (${codeOf(error)})`)
    })
  }

  // Window identity = output-point identity: chat id + forum topic/thread.
  // A thread id of null is exactly "no topic" (General / private chat).
  function windowKeyOf(target) {
    const chat = String(target.chatId)
    return target.messageThreadId === null
      ? chat
      : `${chat}:thread:${target.messageThreadId}`
  }

  function sameWindow(a, b) {
    if (!a || !b) return false
    return windowKeyOf(a) === windowKeyOf(b)
  }

  function pinWindow(target) {
    windowPin = { chatId: target.chatId, messageThreadId: target.messageThreadId }
  }

  function targetOf(inbound) {
    return { chatId: inbound.chatId, messageThreadId: inbound.messageThreadId }
  }

  function rememberSeen(updateId) {
    if (seenSet.has(updateId)) return
    seenSet.add(updateId)
    seen.push(updateId)
    while (seen.length > MAX_SEEN_IDS) {
      const oldest = seen.shift()
      seenSet.delete(oldest)
    }
  }

  function persistState() {
    return Promise.resolve()
      .then(() => state.save({ cursor, seen: [...seen] }))
      .catch((error) => {
        log('warn', `state save failed (${codeOf(error)})`)
      })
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

  function processUpdate(update) {
    if (stopped) return
    const updateId = updateIdOf(update)
    if (updateId === null) return
    if (cursor === null || updateId >= cursor) cursor = updateId + 1
    if (seenSet.has(updateId)) return
    rememberSeen(updateId)

    if (!started) return
    const inbound = normalizeInbound(update, { botId, username: botUsername })
    if (!inbound) return

    if (allowedUsers.length > 0 && !allowedUsers.includes(inbound.senderId)) {
      log('info', 'ignored inbound message from a user outside allowedUsers')
      return
    }

    const target = targetOf(inbound)

    // Backend-owned command (contract §15): matched on the mention-stripped
    // body before quote assembly, so a platform quote never hides it and
    // user-typed "> " lines stay part of the body. It never reaches input().
    if (inbound.body === SET_WINDOW_HERE) {
      pinWindow(target)
      sendWindowReply(target, inbound.lastMessageId)
      log('info', `window pinned by command (${inbound.chatType})`)
      return
    }

    // Window filter (contract §5/§7): the first valid input pins the window
    // (bootstrap); afterwards input from other windows is silently ignored —
    // no input(), no reply, no hint to the pinned window.
    if (windowPin && !sameWindow(windowPin, target)) return
    if (!windowPin) pinWindow(target)

    // The pinned window must be visible before core can synchronously enqueue
    // a reply from inside its input handler. The quote anchor follows only
    // messages that reach input(), never the command message (D5).
    lastInbound = { ...target, messageId: inbound.lastMessageId }
    const text = `${inbound.quote}${inbound.body}`
    log('info', `accepted ${inbound.chatType} message`)
    callCore(text)
  }

  async function backoff(error, signal) {
    failures += 1
    const delay = Math.min(
      retryMaxMs,
      retryBaseMs * 2 ** Math.min(failures - 1, 8),
    )
    const level = failures >= 5 ? 'error' : 'warn'
    log(level, `getUpdates failed (${codeOf(error)}); retrying in ${delay}ms`)
    await sleep(delay, signal)
    return !stopped && !signal.aborted
  }

  async function runLoop(signal) {
    while (!stopped && !signal.aborted) {
      let updates
      try {
        updates = await api.getUpdates({
          offset: cursor ?? 0,
          timeout: longPollSeconds,
          signal,
        })
      } catch (error) {
        if (stopped || signal.aborted || isTelegramAbort(error)) return
        if (!(await backoff(error, signal))) return
        continue
      }
      if (stopped || signal.aborted) return
      failures = 0

      if (Array.isArray(updates) && updates.length > 0) {
        for (const update of updates) {
          if (stopped || signal.aborted) return
          try {
            processUpdate(update)
          } catch (error) {
            // One malformed update must not stop the whole long-poll loop.
            log('warn', `inbound update failed (${codeOf(error)})`)
          }
        }
        await persistState()
      }
    }
  }

  function startLoop() {
    loopController = new AbortController()
    loopPromise = runLoop(loopController.signal)
    loopPromise.catch((error) => {
      if (!stopped) log('warn', `poll loop failed (${codeOf(error)})`)
    })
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

  // Backend-originated fixed-window receipt (contract §15): one short bubble on
  // the shared serial chain, finite time. It counts against the per-chat send
  // budget; timeout/failure/stop only log and never roll back the pin.
  function sendWindowReply(target, messageId) {
    runSerial(async () => {
      if (stopped) return
      const item = {
        target,
        replyToMessageId: outboundQuote === 'last-input' && Number.isSafeInteger(messageId)
          ? messageId
          : null,
        deadline: now() + replyTimeoutMs,
        settled: false,
        controller: new AbortController(),
      }
      activeReply = item
      let timer
      let outcome = 'fail'
      try {
        const delivery = deliverReply(item).then(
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
          log('warn', `window reply abandoned (${outcome})`)
        }
      } finally {
        clearTimeout(timer)
        item.settled = true
        if (activeReply === item) activeReply = null
        if (outcome !== 'ok') item.controller.abort()
      }
    })
  }

  async function deliverReply(item) {
    if (stopped || item.settled) throw stoppedError()
    if (!(await awaitBudget(item))) throw timeoutError()
    if (stopped || item.settled) throw stoppedError()
    const remaining = item.deadline - now()
    if (remaining <= 0) throw timeoutError()
    await api.sendMessage({
      chatId: item.target.chatId,
      text: WINDOW_REPLY_TEXT,
      ...(item.target.messageThreadId === null
        ? {}
        : { messageThreadId: item.target.messageThreadId }),
      ...(item.replyToMessageId === null ? {} : { replyToMessageId: item.replyToMessageId }),
      timeoutMs: remaining,
      signal: item.controller.signal,
    })
    recordSend(item.target.chatId)
  }

  function chatKey(chatId) {
    return String(chatId)
  }

  async function awaitBudget(item) {
    const key = chatKey(item.target.chatId)
    for (;;) {
      if (stopped || item.settled || item.controller.signal.aborted) return false
      const current = now()
      const stamps = (budgets.get(key) ?? []).filter((stamp) => current - stamp < BUDGET_WINDOW_MS)
      budgets.set(key, stamps)
      if (stamps.length < sendLimitPerMinute) return true

      const waitMs = Math.max(1, BUDGET_WINDOW_MS - (current - stamps[0]))
      const remaining = item.deadline - current
      if (remaining <= 0 || waitMs > remaining) return false
      log('info', `per-chat send budget reached; waiting ${waitMs}ms`)
      await sleep(waitMs, item.controller.signal)
      // A test clock that does not advance (or a sleep that cannot wait) must
      // not turn the budget into an infinite loop.
      if (now() === current) return false
    }
  }

  function recordSend(chatId) {
    const key = chatKey(chatId)
    const current = now()
    const stamps = (budgets.get(key) ?? []).filter((stamp) => current - stamp < BUDGET_WINDOW_MS)
    stamps.push(current)
    budgets.set(key, stamps)
  }

  async function sendChunk(item, text, replyToMessageId) {
    let attempts = 0
    for (;;) {
      if (stopped || item.settled) throw stoppedError()
      const remaining = item.deadline - now()
      if (remaining <= 0) throw timeoutError()
      try {
        return await api.sendMessage({
          chatId: item.target.chatId,
          text,
          ...(item.target.messageThreadId === null
            ? {}
            : { messageThreadId: item.target.messageThreadId }),
          ...(replyToMessageId === null ? {} : { replyToMessageId }),
          timeoutMs: remaining,
          signal: item.controller.signal,
        })
      } catch (error) {
        if (stopped || item.settled || isTelegramAbort(error)) throw stoppedError()
        if (!isTelegramRateLimited(error)) throw error
        attempts += 1
        if (attempts > maxRateLimitRetries) throw error

        const raw = Number(
          error?.retryAfter ?? error?.retry_after ?? error?.parameters?.retry_after,
        )
        const waitMs = Number.isFinite(raw) && raw >= 0 ? Math.ceil(raw * 1_000) : 1_000
        if (waitMs >= item.deadline - now()) throw timeoutError()
        log('warn', `telegram rate limited send; retrying in ${waitMs}ms`)
        await sleep(waitMs, item.controller.signal)
      }
    }
  }

  async function deliver(item) {
    const chunks = segmentText(item.text, TELEGRAM_TEXT_MAX)
    if (chunks.length === 0) throw new Error('empty outbound message')

    for (let index = 0; index < chunks.length; index += 1) {
      if (stopped || item.settled) throw stoppedError()
      if (!(await awaitBudget(item))) throw timeoutError()

      const replyToMessageId = outboundQuote === 'last-input'
        && index === 0
        && Number.isSafeInteger(item.replyToMessageId)
        ? item.replyToMessageId
        : null
      await sendChunk(item, chunks[index], replyToMessageId)
      recordSend(item.target.chatId)
    }
  }

  async function dispatchItem(item) {
    // D2/D8: a queued op observes stop, and an item whose deadline fired while
    // queued was already settled (settle is idempotent) — nothing is sent.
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
      currentItem = null
      settleItem(item, ok)
    }
  }

  async function stopRuntime() {
    if (stopped) return
    stopped = true
    started = false
    // Unblocks a hung receipt so the serial chain can drain without waiting
    // for its deadline; queued ops observe `stopped` when they start.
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
    if (activeReply) {
      activeReply.settled = true
      activeReply.controller.abort()
    }

    // Queued ops observe `stopped`: send ops settle false, reply ops skip. The
    // drain is bounded like the rest of stop() because a platform call may
    // ignore its abort signal; queued items also carry their own deadline.
    try {
      await withTimeout(serial.catch(() => {}), stopWaitMs)
    } catch {
      log('warn', `serial chain did not drain within ${stopWaitMs}ms`)
    }

    if (loopPromise) {
      try {
        await withTimeout(loopPromise.catch(() => {}), stopWaitMs)
      } catch {
        // A poll that ignores abort must not block shutdown forever.
      }
    }
    loopPromise = null
    loopController = null

    if (typeof state.flush === 'function') {
      try {
        await state.flush()
      } catch (error) {
        log('warn', `state flush failed (${codeOf(error)})`)
      }
    }
  }

  return {
    async start() {
      if (started) throw new Error('dsh-imi telegram: runtime already started')
      if (stopped) throw new Error('dsh-imi telegram: runtime already stopped')

      try {
        const me = await api.getMe()
        const meId = me?.id === undefined || me?.id === null ? '' : String(me.id)
        if (!meId || me?.is_bot !== true) {
          throw new Error('dsh-imi telegram: getMe did not return a bot identity')
        }
        botId = meId
        botUsername = typeof me.username === 'string' && me.username.trim()
          ? me.username.trim()
          : null

        const webhook = await api.getWebhookInfo()
        if (typeof webhook?.url === 'string' && webhook.url.trim()) {
          throw new Error(
            'dsh-imi telegram: this bot has a webhook configured; '
              + 'remove the webhook before using long polling',
          )
        }

        const saved = await state.load()
        cursor = Number.isSafeInteger(saved?.cursor) && saved.cursor >= 0 ? saved.cursor : null
        if (Array.isArray(saved?.seen)) {
          for (const updateId of saved.seen) {
            if (Number.isSafeInteger(updateId) && updateId >= 0) rememberSeen(updateId)
          }
        }

        if (cursor === null) {
          const latest = await api.getUpdates({ offset: -1, timeout: 0 })
          let lastId = null
          if (Array.isArray(latest)) {
            for (let index = latest.length - 1; index >= 0; index -= 1) {
              lastId = updateIdOf(latest[index])
              if (lastId !== null) break
            }
          }
          cursor = lastId === null ? 0 : lastId + 1
          await persistState()
        }

        failures = 0
        started = true
        startLoop()
        log('info', botUsername ? `started as @${botUsername}` : 'started')
      } catch (error) {
        log('error', `start failed (${codeOf(error)})`)
        await stopRuntime()
        throw error
      }
    },

    stop: stopRuntime,

    send(text) {
      if (!started || stopped || !windowPin) return Promise.resolve(false)
      if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

      // Same synchronous block: target and quote anchor are a consistent
      // snapshot; the anchor is only quoted when it belongs to the pinned
      // window. A command message never becomes the anchor (D5).
      const target = { ...windowPin }
      const replyToMessageId = outboundQuote === 'last-input'
        && lastInbound
        && sameWindow(lastInbound, target)
        && Number.isSafeInteger(lastInbound.messageId)
        ? lastInbound.messageId
        : null
      const deadline = now() + sendTimeoutMs
      let resolve
      const promise = new Promise((done) => {
        resolve = done
      })
      const item = {
        text,
        target,
        replyToMessageId,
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

      // Dispatch through the shared serial point so a receipt never overlaps
      // this send (the core's serial-call contract is unchanged). The deadline
      // timer starts here, queue wait included.
      runSerial(() => dispatchItem(item))
      return promise
    },
  }
}
