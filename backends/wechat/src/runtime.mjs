// WeChat backend runtime: long-poll loop, inbound filtering/quote assembly,
// output point, and a single FIFO outbound queue with lossless segmentation.
//
// createRuntime is injectable for tests. The public backend contract is only
// implemented by index.mjs.

import { randomUUID } from 'node:crypto'
import { DEFAULT_BASE_URL, DEFAULT_LONG_POLL_TIMEOUT_MS, DEFAULT_NOTIFY_TIMEOUT_MS } from './api.mjs'
import { assembleInbound, findRefMsg } from './quote.mjs'
import { segmentText, WECHAT_TEXT_MAX } from './segment.mjs'
import { MAX_SEEN_IDS, readTokenFile } from './state.mjs'

const TAG = '[dsh-imi:backend:wechat]'
const DEFAULT_RETRY_BASE_MS = 1_000
const DEFAULT_RETRY_MAX_MS = 30_000
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10
const LOOP_STOP_WAIT_MS = 2_000

function idString(value) {
  if (typeof value === 'string') return value.trim() ? value.trim() : null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function errorCode(error) {
  return String(error?.code ?? error?.providerCode ?? 'ERROR')
}

function isStaleToken(error) {
  return error?.code === 'STALE_TOKEN'
    || String(error?.code) === '-14'
    || error?.staleToken === true
    || String(error?.providerCode) === '-14'
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code })
}

function providerFailure(response) {
  if (!response || typeof response !== 'object') return undefined
  for (const field of ['ret', 'errcode']) {
    const value = response[field]
    if (value === undefined || value === null) continue
    if (value === 0 || value === '0') continue
    const code = String(value).trim()
    if (!code) continue
    return code
  }
  return undefined
}

function compareMessages(a, b) {
  const aSeq = Number(a?.seq)
  const bSeq = Number(b?.seq)
  if (Number.isFinite(aSeq) && Number.isFinite(bSeq) && aSeq !== bSeq) return aSeq - bSeq
  const aTime = Number(a?.create_time_ms)
  const bTime = Number(b?.create_time_ms)
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return aTime - bTime
  return 0
}

/** Text extraction: text item first, otherwise the WeChat voice transcript. */
export function extractInboundText(message) {
  const items = Array.isArray(message?.item_list) ? message.item_list : []
  let voiceText = null
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 1) {
      const text = item.text_item?.text
      if (typeof text === 'string' && text.trim() !== '') return text
    } else if (item.type === 3 && voiceText === null) {
      const text = item.voice_item?.text
      if (typeof text === 'string' && text.trim() !== '') voiceText = text
    }
  }
  return voiceText
}

function sleep(ms, signal) {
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
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

async function withTimeout(promise, timeoutMs) {
  let timer = null
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reject(codedError('TIMEOUT', 'operation timed out'))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function createRuntime({
  config,
  logger,
  sendInput,
  api,
  state,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_RETRY_MAX_MS,
  maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
  notifyStopTimeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS,
}) {
  if (!config) throw new TypeError('createRuntime: config is required')
  if (!logger) throw new TypeError('createRuntime: logger is required')
  if (typeof sendInput !== 'function') throw new TypeError('createRuntime: sendInput must be a function')
  if (!api || typeof api.getUpdates !== 'function' || typeof api.sendText !== 'function') {
    throw new TypeError('createRuntime: api is required')
  }
  if (!state || typeof state.load !== 'function' || typeof state.save !== 'function') {
    throw new TypeError('createRuntime: state is required')
  }

  let started = false
  let stopped = false
  let credentials = null
  let baseUrl = DEFAULT_BASE_URL

  let outputUserId = null
  const contextTokens = new Map()

  let cursor = ''
  const seen = []
  const seenSet = new Set()

  let pollController = null
  let loopPromise = null
  let failures = 0

  const queue = []
  let pumping = false
  let currentItem = null

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  function rememberSeen(id) {
    if (!id || seenSet.has(id)) return
    seenSet.add(id)
    seen.push(id)
    while (seen.length > MAX_SEEN_IDS) {
      const old = seen.shift()
      seenSet.delete(old)
    }
  }

  function persistState() {
    const snapshot = { getUpdatesBuf: cursor, seen: [...seen] }
    return Promise.resolve()
      .then(() => state.save(snapshot))
      .catch((error) => {
        log('warn', `state save failed: ${errorCode(error)}`)
      })
  }

  function callCore(text) {
    try {
      const result = sendInput(text)
      if (result && typeof result.then === 'function') {
        result.catch((error) => log('warn', `core input failed: ${errorCode(error)}`))
      }
    } catch (error) {
      log('warn', `core input threw: ${errorCode(error)}`)
    }
  }

  function acceptMessage(message) {
    if (!started || stopped || !credentials) return
    if (!message || typeof message !== 'object' || Array.isArray(message)) return
    if (Number(message.message_type) === 2) return

    const fromUserId = idString(message.from_user_id)
    if (!fromUserId) return
    if (fromUserId === credentials.botId || fromUserId === credentials.accountId) return

    const messageId = idString(message.message_id)
    if (!messageId || seenSet.has(messageId)) return
    rememberSeen(messageId)

    if (config.allowedUsers.length > 0 && !config.allowedUsers.includes(fromUserId)) {
      log('info', 'ignored inbound message from a user outside allowedUsers')
      return
    }

    const text = extractInboundText(message)
    if (!text) return

    const contextToken = message.context_token
    if (typeof contextToken === 'string' && contextToken.trim() !== '') {
      contextTokens.set(fromUserId, contextToken)
    }
    outputUserId = fromUserId

    // Output point (and context token) must be visible before the core handler
    // can synchronously enqueue any reply.
    callCore(assembleInbound(text, findRefMsg(message)))
  }

  async function backoff(error) {
    failures += 1
    // Keep retrying: a transient network outage must not silently leave the
    // bot offline until the process restarts. Only stop/stale token ends it.
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(failures - 1, 8))
    const level = failures >= maxConsecutiveFailures ? 'error' : 'warn'
    log(level, `getUpdates failed (${errorCode(error)}) ${failures} time(s); retrying in ${delay}ms`)
    await sleep(delay, pollController?.signal)
    return !stopped
  }

  async function runLoop(signal) {
    while (!stopped) {
      let response
      try {
        response = await api.getUpdates({
          baseUrl,
          token: credentials.botToken,
          buf: cursor,
          timeoutMs: config.longPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS,
          signal,
        })
      } catch (error) {
        if (stopped || signal.aborted || error?.code === 'ABORTED') return
        if (isStaleToken(error)) {
          log('error', 'wechat bot token is stale (-14); run the login script again')
          return
        }
        if (error?.code === 'TIMEOUT') {
          // Also accept a TIMEOUT thrown by an injected API. It is a normal
          // empty long poll, not a connectivity failure.
          await sleep(Math.min(retryBaseMs, 1_000), signal)
          continue
        }
        if (!(await backoff(error))) return
        continue
      }
      if (stopped) return

      const providerCode = providerFailure(response)
      if (providerCode !== undefined) {
        if (providerCode === '-14') {
          log('error', 'wechat bot token is stale (-14); run the login script again')
          return
        }
        if (!(await backoff(codedError('UPDATES_REJECTED', `getUpdates rejected (${providerCode})`)))) {
          return
        }
        continue
      }

      failures = 0
      const messages = Array.isArray(response?.msgs) ? response.msgs.slice() : []
      messages.sort(compareMessages)
      for (const message of messages) {
        if (stopped) return
        acceptMessage(message)
      }

      const nextBuf = response?.get_updates_buf
      const cursorChanged = typeof nextBuf === 'string' && nextBuf !== '' && nextBuf !== cursor
      if (cursorChanged) cursor = nextBuf
      if (messages.length > 0 || cursorChanged) await persistState()
    }
  }

  function startLoop() {
    pollController = new AbortController()
    loopPromise = runLoop(pollController.signal)
    loopPromise.catch((error) => {
      if (!stopped) log('warn', `poll loop failed: ${errorCode(error)}`)
    })
  }

  function notifyStart() {
    if (typeof api.notifyStart !== 'function') return Promise.resolve()
    try {
      return Promise.resolve(api.notifyStart({ baseUrl, token: credentials.botToken }))
        .catch((error) => log('warn', `notifyStart failed: ${errorCode(error)}`))
    } catch (error) {
      log('warn', `notifyStart failed: ${errorCode(error)}`)
      return Promise.resolve()
    }
  }

  function settleItem(item, ok) {
    if (item.settled) return
    item.settled = true
    if (item.timer) clearTimeout(item.timer)
    item.resolve(ok)
  }

  async function pumpLoop() {
    try {
      while (queue.length > 0 && !stopped) {
        const item = queue.shift()
        if (item.settled) continue
        currentItem = item
        let ok = false
        try {
          if (Date.now() >= item.deadline) throw codedError('TIMEOUT', 'send deadline exceeded')
          const chunks = segmentText(item.text, WECHAT_TEXT_MAX)
          if (chunks.length === 0) throw codedError('EMPTY_MESSAGE', 'empty outbound message')
          for (const chunk of chunks) {
            if (stopped || item.settled) throw codedError('ABORTED', 'backend stopped')
            const remaining = item.deadline - Date.now()
            if (remaining <= 0) throw codedError('TIMEOUT', 'send deadline exceeded')
            const result = await api.sendText({
              baseUrl,
              token: credentials.botToken,
              toUserId: item.target,
              text: chunk,
              contextToken: contextTokens.get(item.target),
              clientId: `dsh-imi-wechat-${randomUUID()}`,
              timeoutMs: remaining,
              signal: item.controller.signal,
            })
            const sendCode = providerFailure(result)
            if (sendCode !== undefined) {
              throw codedError(
                sendCode === '-14' ? 'STALE_TOKEN' : 'SEND_REJECTED',
                `sendmessage rejected (${sendCode})`,
              )
            }
          }
          ok = !stopped && !item.settled
        } catch (error) {
          if (!item.settled && !stopped) log('warn', `send failed: ${errorCode(error)}`)
          ok = false
        } finally {
          currentItem = null
          settleItem(item, ok)
        }
      }
    } finally {
      pumping = false
      if (queue.length > 0 && !stopped) pump()
    }
  }

  function pump() {
    if (pumping) return
    pumping = true
    pumpLoop().catch((error) => {
      log('warn', `send queue failed: ${errorCode(error)}`)
    })
  }

  return {
    async start() {
      if (started) throw new Error('dsh-imi wechat: runtime already started')
      if (stopped) throw new Error('dsh-imi wechat: runtime already stopped')

      credentials = await readTokenFile(config.tokenFile)
      const saved = await state.load()
      cursor = typeof saved?.getUpdatesBuf === 'string' ? saved.getUpdatesBuf : ''
      if (Array.isArray(saved?.seen)) {
        for (const id of saved.seen) {
          if (typeof id === 'string' && id) rememberSeen(id)
        }
      }
      baseUrl = config.baseUrl ?? credentials.baseUrl ?? DEFAULT_BASE_URL

      started = true
      failures = 0
      // Notification is best-effort and bounded inside the API. Start polling
      // after it settles so the server sees "started" before the first poll,
      // but never block plugin startup on it.
      void notifyStart().finally(() => {
        if (!stopped && !loopPromise) startLoop()
      })
    },

    async stop() {
      if (stopped) return
      const wasStarted = started
      stopped = true
      started = false

      pollController?.abort()
      for (const item of queue.splice(0)) settleItem(item, false)
      if (currentItem) {
        currentItem.controller.abort()
        settleItem(currentItem, false)
      }

      if (loopPromise) {
        await withTimeout(loopPromise.catch(() => {}), LOOP_STOP_WAIT_MS).catch(() => {})
      }

      if (wasStarted && credentials && typeof api.notifyStop === 'function') {
        try {
          await withTimeout(
            Promise.resolve().then(() => api.notifyStop({
              baseUrl,
              token: credentials.botToken,
              timeoutMs: notifyStopTimeoutMs,
            })),
            notifyStopTimeoutMs,
          )
        } catch (error) {
          log('warn', `notifyStop failed: ${errorCode(error)}`)
        }
      }

      if (typeof state.flush === 'function') {
        try {
          await state.flush()
        } catch (error) {
          log('warn', `state flush failed: ${errorCode(error)}`)
        }
      }
    },

    send(text) {
      if (!started || stopped || !outputUserId) return Promise.resolve(false)
      if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)
      const target = outputUserId
      return new Promise((resolve) => {
        const item = {
          text,
          target,
          resolve,
          settled: false,
          controller: new AbortController(),
          deadline: Date.now() + config.sendTimeoutMs,
          timer: null,
        }
        item.timer = setTimeout(() => {
          if (item.settled) return
          log('warn', 'send timed out')
          item.controller.abort()
          settleItem(item, false)
        }, config.sendTimeoutMs)
        queue.push(item)
        pump()
      })
    },
  }
}
