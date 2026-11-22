// TCP client for the fake-tui backend: NDJSON, auth.login, request timeout,
// reconnect with backoff, and a ready gate for outbound sends.

import net from 'node:net'
import {
  createLineDecoder,
  encode,
  req,
} from './protocol/index.mjs'

const TAG = '[dsh-imi:backend]'

function codedError(message, code) {
  return Object.assign(new Error(message), { code })
}

export function createChatClient({
  host,
  port,
  username,
  password,
  logger,
  handlers,
  requestTimeoutMs = 10_000,
  reconnectBaseMs = 1_000,
  reconnectMaxMs = 30_000,
}) {
  let socket = null
  let decoder = null
  let pending = new Map()
  let seq = 0
  let stopped = false
  let ready = false
  let retry = 0
  let reconnectTimer = null
  let account = null

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  function rejectAll(code) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(codedError(`chat request aborted: ${code}`, code))
    }
    pending = new Map()
  }

  function onFrame(frame) {
    if (!frame || typeof frame !== 'object') return
    if (frame.t === 'res') {
      const entry = pending.get(frame.rid)
      if (!entry) return
      pending.delete(frame.rid)
      clearTimeout(entry.timer)
      if (frame.ok) {
        entry.resolve(frame.data ?? {})
      } else {
        const error = codedError(frame.err?.message ?? 'request failed', frame.err?.code ?? 'REQUEST_FAILED')
        entry.reject(error)
      }
      return
    }
    if (frame.t !== 'evt') return
    try {
      if (frame.e === 'message.new') handlers?.onMessage?.(frame.data?.message)
      else if (frame.e === 'dm.message') handlers?.onDirectMessage?.(frame.data)
    } catch (error) {
      log('warn', `event handler failed: ${error?.message ?? error}`)
    }
  }

  function requestInternal(type, data) {
    if (stopped || !socket || socket.destroyed) {
      return Promise.reject(codedError(`chat client not connected: ${type}`, 'NOT_CONNECTED'))
    }
    const rid = `p${++seq}`
    const current = socket
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(rid)) return
        pending.delete(rid)
        reject(codedError(`chat request timed out: ${type}`, 'TIMEOUT'))
      }, requestTimeoutMs)
      timer.unref?.()
      // Set before write: a fast response can never outrun registration.
      pending.set(rid, { resolve, reject, timer })
      try {
        current.write(encode(req(rid, type, data)))
      } catch (error) {
        pending.delete(rid)
        clearTimeout(timer)
        reject(codedError(`chat write failed: ${error.message}`, 'WRITE_FAILED'))
      }
    })
  }

  function scheduleReconnect() {
    if (stopped) return
    if (reconnectTimer) clearTimeout(reconnectTimer)
    retry += 1
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** (retry - 1))
    log('info', `reconnecting in ${delay}ms`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
    reconnectTimer.unref?.()
  }

  function login(current) {
    requestInternal('auth.login', { username, password })
      .then((data) => {
        if (stopped || socket !== current) return
        account = data.account
        retry = 0
        ready = true
        log('info', `logged in as @${account?.username ?? '?'}`)
        handlers?.onReady?.(account)
      })
      .catch((error) => {
        if (stopped) return
        log('warn', `login failed: ${error?.code ?? ''} ${error?.message ?? error}`.trim())
        current.destroy()
      })
  }

  function connect() {
    if (stopped) return
    ready = false
    const next = net.connect({ host, port })
    socket = next
    decoder = createLineDecoder(onFrame)
    next.setEncoding('utf8')
    next.setNoDelay(true)
    next.on('data', (chunk) => {
      if (socket !== next) return
      try {
        decoder.push(chunk)
      } catch (error) {
        log('warn', `bad frame from server: ${error?.message ?? error}`)
        next.destroy()
      }
    })
    next.on('error', (error) => {
      if (socket !== next) return
      log('warn', `chat socket error: ${error?.code ?? error?.message ?? error}`)
    })
    next.on('close', () => {
      if (socket !== next) return
      socket = null
      decoder = null
      ready = false
      rejectAll('CONNECTION_CLOSED')
      scheduleReconnect()
    })
    next.once('connect', () => {
      if (socket !== next || stopped) return
      log('info', `connected to ${host}:${port}`)
      login(next)
    })
  }

  return {
    start() {
      if (stopped) return
      connect()
    },

    stop() {
      stopped = true
      ready = false
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = null
      rejectAll('STOPPED')
      const current = socket
      socket = null
      decoder = null
      current?.destroy()
    },

    sendGroup(groupId, text, replyTo) {
      if (!ready) return Promise.reject(codedError('chat client not ready', 'NOT_READY'))
      return requestInternal('messages.send', {
        groupId,
        text,
        ...(replyTo ? { replyTo } : {}),
      }).then((data) => data.message)
    },

    sendDm(conversationId, text, replyTo) {
      if (!ready) return Promise.reject(codedError('chat client not ready', 'NOT_READY'))
      return requestInternal('dm.send', {
        conversationId,
        text,
        ...(replyTo ? { replyTo } : {}),
      }).then((data) => data.message)
    },
  }
}
