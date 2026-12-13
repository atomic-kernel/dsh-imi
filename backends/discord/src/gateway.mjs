// Discord Gateway v10 protocol client.
//
// One WebSocket, one shard, no compression. The gateway only speaks protocol:
// HELLO/IDENTIFY/HEARTBEAT/RESUME/READY/RESUMED/INVALID_SESSION plus reconnect.
// Message content filtering, dedupe and sending belong to runtime.

export const DISCORD_GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15) // 37377
export const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json'
export const RECONNECT_DELAYS_MS = Object.freeze([1_000, 3_000, 5_000, 10_000, 30_000])

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014])
const RESET_SESSION_CLOSE_CODES = new Set([4007, 4009])
const TAG = '[dsh-imi:backend:discord]'
const MIN_HEARTBEAT_INTERVAL_MS = 1_000

function normalizeGatewayUrl(value) {
  let url
  try {
    url = new URL(typeof value === 'string' ? value.trim() : value)
  } catch {
    throw new Error('dsh-imi discord: invalid gateway URL')
  }
  if (url.protocol !== 'wss:') {
    throw new Error('dsh-imi discord: gateway URL must use wss:')
  }
  if (url.username || url.password) {
    throw new Error('dsh-imi discord: gateway URL must not contain credentials')
  }
  url.search = ''
  url.hash = ''
  url.searchParams.set('v', '10')
  url.searchParams.set('encoding', 'json')
  return url.href
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function eventData(event) {
  if (typeof event === 'string') return event
  if (typeof event?.data === 'string') return event.data
  if (Buffer.isBuffer(event)) return event.toString('utf8')
  if (Buffer.isBuffer(event?.data)) return event.data.toString('utf8')
  return null
}

function addSocketListener(socket, event, listener) {
  if (typeof socket?.addEventListener === 'function') {
    socket.addEventListener(event, listener)
    return
  }
  if (typeof socket?.on === 'function') {
    socket.on(event, listener)
    return
  }
  throw new TypeError('discord gateway: WebSocket does not support events')
}

function sendPayload(socket, payload) {
  if (!socket || socket.readyState !== 1 || typeof socket.send !== 'function') return
  try {
    socket.send(JSON.stringify(payload))
  } catch {
    // A send failure is followed by a close event; nothing else to do here.
  }
}

export function createGateway({
  token,
  logger,
  createWebSocket,
  gatewayUrl = DEFAULT_GATEWAY_URL,
  random = Math.random,
  setTimeout: setTimeoutImpl = setTimeout,
  clearTimeout: clearTimeoutImpl = clearTimeout,
  reconnectDelaysMs = RECONNECT_DELAYS_MS,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new TypeError('createGateway: token must be a non-empty string')
  }
  if (token.length > 512 || /[\s\u0000-\u001f\u007f]/.test(token)) {
    throw new TypeError('createGateway: token contains invalid characters')
  }
  // The host injects the Cordis `ctx.logger`, a callable function object with
  // the level methods attached (typeof === 'function'); tests pass plain
  // objects. Judge by the method, like the core does.
  if (typeof logger?.warn !== 'function') {
    throw new TypeError('createGateway: logger is required')
  }
  if (typeof createWebSocket !== 'function') {
    throw new TypeError('createGateway: createWebSocket must be a function')
  }
  if (typeof setTimeoutImpl !== 'function' || typeof clearTimeoutImpl !== 'function') {
    throw new TypeError('createGateway: timers must be functions')
  }
  if (typeof random !== 'function') {
    throw new TypeError('createGateway: random must be a function')
  }

  const botToken = token.trim()
  const initialGatewayUrl = normalizeGatewayUrl(gatewayUrl)
  const delays = Array.isArray(reconnectDelaysMs) && reconnectDelaysMs.length > 0
    ? reconnectDelaysMs
    : RECONNECT_DELAYS_MS

  let started = false
  let stopped = false
  let fatal = false
  let socket = null
  let generation = 0
  let sessionId = null
  let seq = null
  let resumeGatewayUrl = null
  let heartbeatTimer = null
  let heartbeatAcked = true
  let reconnectTimer = null
  let reconnectAttempt = 0
  let messageHandler = null
  let readyHandler = null

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // Logging must never break the backend.
    }
  }

  function clearHeartbeat() {
    if (heartbeatTimer !== null) clearTimeoutImpl(heartbeatTimer)
    heartbeatTimer = null
    heartbeatAcked = true
  }

  function clearReconnect() {
    if (reconnectTimer !== null) clearTimeoutImpl(reconnectTimer)
    reconnectTimer = null
  }

  function clearSession() {
    sessionId = null
    seq = null
    resumeGatewayUrl = null
  }

  function closeSocket(target, code, reason) {
    try {
      if (target && target.readyState < 2) target.close(code, reason)
    } catch {
      // Fall back to scheduling a reconnect below.
      scheduleReconnect()
    }
  }

  function sendHeartbeat(target) {
    heartbeatAcked = false
    sendPayload(target, { op: 1, d: seq })
  }

  function startHeartbeat(interval, target, socketGeneration) {
    clearHeartbeat()
    if (!Number.isFinite(interval) || interval < MIN_HEARTBEAT_INTERVAL_MS) {
      log('warn', 'gateway sent an invalid heartbeat interval; reconnecting')
      closeSocket(target, 4000, 'Invalid heartbeat interval')
      return false
    }

    heartbeatAcked = true
    const schedule = (delay) => {
      heartbeatTimer = setTimeoutImpl(() => {
        heartbeatTimer = null
        if (stopped || fatal || socketGeneration !== generation) return
        if (!heartbeatAcked) {
          log('warn', 'gateway heartbeat was not acknowledged; reconnecting')
          closeSocket(target, 4000, 'Heartbeat not acknowledged')
          return
        }
        sendHeartbeat(target)
        schedule(interval)
      }, Math.max(0, delay))
      heartbeatTimer?.unref?.()
    }
    schedule(Math.floor(interval * Math.min(1, Math.max(0, Number(random()) || 0))))
    return true
  }

  function scheduleReconnect() {
    if (stopped || fatal || reconnectTimer !== null) return
    const index = Math.min(reconnectAttempt, delays.length - 1)
    const delay = delays[index]
    reconnectAttempt += 1
    log('warn', `gateway disconnected; reconnecting in ${delay}ms`)
    reconnectTimer = setTimeoutImpl(() => {
      reconnectTimer = null
      if (stopped || fatal) return
      openSocket()
    }, delay)
    reconnectTimer?.unref?.()
  }

  function fatalClose(code) {
    fatal = true
    clearReconnect()
    if (code === 4004) {
      log('error', 'gateway authentication failed (4004); check the bot token')
    } else if (code === 4013) {
      log('error', 'gateway closed with invalid intents (4013)')
    } else if (code === 4014) {
      log('error', 'gateway closed with disallowed intents (4014); '
        + 'enable MESSAGE_CONTENT in the Discord Developer Portal')
    } else {
      log('error', `gateway closed with a fatal code (${code}); `
        + 'this backend uses a single shard and API v10')
    }
  }

  function handleClose(event, closedSocket, socketGeneration) {
    if (socketGeneration !== generation) return
    clearHeartbeat()
    if (socket === closedSocket) socket = null
    if (stopped || fatal) return

    const code = Number(event?.code) || 0
    if (FATAL_CLOSE_CODES.has(code)) {
      fatalClose(code)
      return
    }
    if (RESET_SESSION_CLOSE_CODES.has(code)) clearSession()
    log('warn', `gateway closed (${code || 'unknown'})`)
    scheduleReconnect()
  }

  function handleError(event, socketGeneration) {
    if (socketGeneration !== generation || stopped || fatal) return
    const name = nonEmptyString(event?.error?.name) ?? nonEmptyString(event?.name)
    log('warn', name ? `gateway socket error (${name})` : 'gateway socket error')
  }

  function callReady(user) {
    if (!readyHandler) return
    try {
      const result = readyHandler(user)
      if (result && typeof result.then === 'function') {
        result.catch(() => log('warn', 'ready handler failed'))
      }
    } catch {
      log('warn', 'ready handler failed')
    }
  }

  function handleDispatch(packet) {
    if (packet.t === 'READY') {
      const data = packet.d && typeof packet.d === 'object' ? packet.d : {}
      sessionId = nonEmptyString(data.session_id)
      resumeGatewayUrl = nonEmptyString(data.resume_gateway_url)
      reconnectAttempt = 0
      const id = nonEmptyString(data.user?.id)
      if (!id) {
        log('warn', 'gateway READY did not include a usable bot user id')
        return
      }
      callReady({
        id,
        username: nonEmptyString(data.user?.username),
      })
      log('info', `gateway ready as ${nonEmptyString(data.user?.username) ?? id}`)
      return
    }

    if (packet.t === 'RESUMED') {
      reconnectAttempt = 0
      log('info', 'gateway session resumed')
      return
    }

    if (packet.t === 'MESSAGE_CREATE') {
      if (!messageHandler || !packet.d || typeof packet.d !== 'object') return
      try {
        const result = messageHandler(packet.d)
        if (result && typeof result.then === 'function') {
          result.catch(() => log('warn', 'message handler failed'))
        }
      } catch {
        log('warn', 'message handler failed')
      }
    }
  }

  function handleFrame(raw, sourceSocket, socketGeneration) {
    if (socketGeneration !== generation || stopped) return
    let packet
    try {
      packet = JSON.parse(raw)
    } catch {
      log('warn', 'ignored malformed Gateway JSON')
      return
    }
    if (!packet || typeof packet !== 'object' || Array.isArray(packet)) {
      log('warn', 'ignored non-object Gateway frame')
      return
    }
    if (Number.isSafeInteger(packet.s)) seq = packet.s
    if (!Number.isInteger(packet.op)) {
      log('warn', 'ignored Gateway frame without a valid opcode')
      return
    }

    if (packet.op === 10) {
      const interval = packet.d?.heartbeat_interval
      if (!startHeartbeat(interval, sourceSocket, socketGeneration)) return
      if (sessionId && seq !== null) {
        sendPayload(sourceSocket, {
          op: 6,
          d: { token: botToken, session_id: sessionId, seq },
        })
      } else {
        sendPayload(sourceSocket, {
          op: 2,
          d: {
            token: botToken,
            intents: DISCORD_GATEWAY_INTENTS,
            properties: {
              os: process.platform,
              browser: 'dsh-imi',
              device: 'dsh-imi',
            },
          },
        })
      }
      return
    }

    if (packet.op === 11) {
      heartbeatAcked = true
      return
    }
    if (packet.op === 1) {
      sendHeartbeat(sourceSocket)
      return
    }
    if (packet.op === 7) {
      closeSocket(sourceSocket, 4000, 'Reconnect requested')
      return
    }
    if (packet.op === 9) {
      if (packet.d !== true) clearSession()
      closeSocket(sourceSocket, 4000, 'Invalid session')
      return
    }
    if (packet.op === 0) handleDispatch(packet)
  }

  function openSocket() {
    if (stopped || fatal) return
    generation += 1
    const socketGeneration = generation

    let url
    try {
      const resume = Boolean(sessionId && seq !== null && resumeGatewayUrl)
      url = resume
        ? normalizeGatewayUrl(resumeGatewayUrl)
        : initialGatewayUrl
    } catch {
      log('warn', 'gateway resume URL was invalid; using the configured URL')
      url = initialGatewayUrl
    }

    let nextSocket
    try {
      nextSocket = createWebSocket(url)
    } catch {
      log('warn', 'failed to create gateway WebSocket; retrying')
      scheduleReconnect()
      return
    }
    socket = nextSocket

    try {
      addSocketListener(nextSocket, 'message', (event) => {
        const raw = eventData(event)
        if (raw !== null) handleFrame(raw, nextSocket, socketGeneration)
      })
      addSocketListener(nextSocket, 'close', (event) => {
        handleClose(event, nextSocket, socketGeneration)
      })
      addSocketListener(nextSocket, 'error', (event) => {
        handleError(event, socketGeneration)
      })
    } catch {
      log('warn', 'gateway WebSocket does not support events')
      socket = null
      scheduleReconnect()
    }
  }

  return Object.freeze({
    async start() {
      if (started) throw new Error('dsh-imi discord: gateway already started')
      if (stopped) throw new Error('dsh-imi discord: gateway already stopped')
      started = true
      log('info', 'connecting to Discord Gateway')
      openSocket()
    },

    stop() {
      if (stopped) return
      stopped = true
      started = false
      generation += 1
      clearHeartbeat()
      clearReconnect()
      const current = socket
      socket = null
      closeSocket(current, 1000, 'Plugin stopped')
    },

    setMessageHandler(handler) {
      if (handler !== null && typeof handler !== 'function') {
        throw new TypeError('setMessageHandler: handler must be a function or null')
      }
      messageHandler = handler
    },

    setReadyHandler(handler) {
      if (handler !== null && typeof handler !== 'function') {
        throw new TypeError('setReadyHandler: handler must be a function or null')
      }
      readyHandler = handler
    },
  })
}

export { normalizeGatewayUrl }
