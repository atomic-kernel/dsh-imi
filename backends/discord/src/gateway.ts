// Discord Gateway v10 protocol client (docs/design/discord.md §3.1).
//
// One WebSocket, one shard, no compression. The gateway only speaks protocol:
// HELLO, IDENTIFY, RESUME, heartbeats, READY / RESUMED, reconnects with backoff
// and fatal close codes. Message filtering and sending belong to runtime.ts.
// It is a few variables, three timers and straight-line code, not a state
// machine; every listener first checks that its event belongs to the current
// connection, so late events of an old socket are ignored.

import type { DiscordMessage } from './inbound.js'
import { createLogger, type Logger } from './log.js'

export interface GatewayUser {
  id?: unknown
  username?: unknown
  [key: string]: unknown
}

export interface GatewayHandlers {
  /** READY carried the bot user; always delivered before any message. */
  onReady(user: GatewayUser): void
  /** A MESSAGE_CREATE payload, unfiltered. */
  onMessage(message: DiscordMessage): void
}

export interface Gateway {
  /** Opens the first connection; does not wait for READY. */
  start(): void
  /** Clears the timers and closes with 1000; never reconnects afterwards. */
  stop(): void
  setHandlers(handlers: GatewayHandlers): void
}

/** The part of the WebSocket API the gateway uses; the global WebSocket satisfies it. */
export interface WebSocketLike {
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number }) => void): void
  addEventListener(type: 'error', listener: () => void): void
  send(data: string): void
  close(code?: number, reason?: string): void
}

/** Cancellable timers; the gateway's three timers all go through here (tests inject a fake). */
export interface GatewayTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface GatewayOptions {
  token: string
  logger: Logger
  /** Opens one Gateway connection; index.ts supplies the global WebSocket. */
  createWebSocket: (url: string) => WebSocketLike
  /** Test seam; the backoff sequence after a disconnect. */
  reconnectDelaysMs?: readonly number[]
  /** Test seam; how long to wait for HELLO after opening a connection. */
  connectTimeoutMs?: number
  /** Test seam; defaults to the real timers. */
  timers?: GatewayTimers
}

type Packet = { op?: unknown; d?: unknown; s?: unknown; t?: unknown }

const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json'
/** GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT (docs/design/discord.md §3.2). */
const GATEWAY_INTENTS = (1 << 9) | (1 << 12) | (1 << 15)
const RECONNECT_DELAYS_MS: readonly number[] = [1_000, 3_000, 5_000, 10_000, 30_000]
const CONNECT_TIMEOUT_MS = 20_000
/** Close codes after which reconnecting cannot help; the value is the advice for the log. */
const FATAL_CLOSE_CODES: ReadonlyMap<number, string> = new Map([
  [4004, 'authentication failed; check the bot token'],
  [4010, 'invalid shard; this backend uses a single shard'],
  [4011, 'sharding required; the bot is in more servers than one shard may serve'],
  [4012, 'invalid API version'],
  [4013, 'invalid intents'],
  [4014, 'disallowed intents; enable MESSAGE CONTENT Intent in the Discord Developer Portal'],
])
/** Close codes that invalidate the session: the next connection must IDENTIFY. */
const RESET_SESSION_CLOSE_CODES: ReadonlySet<number> = new Set([4007, 4009])

const realTimers: GatewayTimers = {
  setTimeout(callback, ms) {
    const timer = setTimeout(callback, ms)
    timer.unref()
    return timer
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout)
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The resume URL with the same query parameters as the first connection. */
function withGatewayParams(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return null
    parsed.search = ''
    parsed.hash = ''
    parsed.searchParams.set('v', '10')
    parsed.searchParams.set('encoding', 'json')
    return parsed.href
  } catch {
    return null
  }
}

export function createGateway(options: GatewayOptions): Gateway {
  const { token, createWebSocket } = options
  const log = createLogger(options.logger)
  const timers = options.timers ?? realTimers
  const delays = options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS

  let started = false
  let stopped = false
  let fatal = false
  let socket: WebSocketLike | null = null
  let seq: number | null = null
  let sessionId: string | null = null
  let resumeUrl: string | null = null
  let acked = true
  let reconnectAttempts = 0
  let heartbeatTimer: unknown = null
  let connectTimer: unknown = null
  let reconnectTimer: unknown = null
  let handlers: GatewayHandlers | null = null

  function clear(timer: unknown): void {
    if (timer !== null) timers.clearTimeout(timer)
  }

  function setTimer(callback: () => void, ms: number): unknown {
    return timers.setTimeout(callback, ms)
  }

  function send(packet: Record<string, unknown>): void {
    if (socket === null) return
    try {
      socket.send(JSON.stringify(packet))
    } catch {
      // A failed send is followed by a close event, which handles the reconnect.
    }
  }

  /** Close the current connection; a close() that throws counts as closed. */
  function closeSocket(code: number, reason: string): void {
    const current = socket
    if (current === null) return
    try {
      current.close(code, reason)
    } catch {
      handleClose(current, code)
    }
  }

  function clearSession(): void {
    sessionId = null
    seq = null
    resumeUrl = null
  }

  function scheduleReconnect(): void {
    if (stopped || fatal || reconnectTimer !== null) return
    const delay = delays[Math.min(reconnectAttempts, delays.length - 1)] ?? delays.at(-1) ?? 1000
    reconnectAttempts += 1
    log.warn(`gateway disconnected; reconnecting in ${delay}ms`)
    reconnectTimer = setTimer(() => {
      reconnectTimer = null
      open()
    }, delay)
  }

  function open(): void {
    if (stopped || fatal) return
    const resumable = sessionId !== null && seq !== null
    const url = resumable && resumeUrl !== null ? withGatewayParams(resumeUrl) ?? GATEWAY_URL : GATEWAY_URL
    let next: WebSocketLike
    try {
      next = createWebSocket(url)
    } catch {
      log.warn('could not open the Gateway connection; retrying')
      scheduleReconnect()
      return
    }
    socket = next
    next.addEventListener('message', (event) => {
      if (socket === next) onFrame(event.data)
    })
    next.addEventListener('close', (event) => {
      handleClose(next, typeof event.code === 'number' ? event.code : 0)
    })
    next.addEventListener('error', () => {
      // Only a log line: the close event that follows triggers the reconnect.
      if (socket === next) log.warn('gateway socket error')
    })
    clear(connectTimer)
    connectTimer = setTimer(() => {
      if (socket !== next) return
      log.warn('no HELLO from the Gateway; reconnecting')
      closeSocket(4000, 'no HELLO')
    }, connectTimeoutMs)
  }

  function handleClose(closed: WebSocketLike, code: number): void {
    if (socket !== closed) return
    socket = null
    clear(heartbeatTimer)
    heartbeatTimer = null
    clear(connectTimer)
    connectTimer = null
    if (stopped || fatal) return

    const advice = FATAL_CLOSE_CODES.get(code)
    if (advice !== undefined) {
      fatal = true
      clear(reconnectTimer)
      reconnectTimer = null
      log.warn(`fatal: gateway closed (${code}): ${advice}; not reconnecting`)
      return
    }
    if (RESET_SESSION_CLOSE_CODES.has(code)) clearSession()
    scheduleReconnect()
  }

  function startHeartbeat(interval: number): void {
    clear(heartbeatTimer)
    acked = true
    const tick = (): void => {
      heartbeatTimer = null
      if (stopped || socket === null) return
      if (!acked) {
        log.warn('gateway heartbeat was not acknowledged; reconnecting')
        closeSocket(4000, 'heartbeat not acknowledged')
        return
      }
      acked = false
      send({ op: 1, d: seq })
      heartbeatTimer = setTimer(tick, interval)
    }
    // Discord asks for a jittered first heartbeat.
    heartbeatTimer = setTimer(tick, Math.floor(interval * Math.random()))
  }

  function onHello(data: unknown): void {
    clear(connectTimer)
    connectTimer = null
    const interval = isRecord(data) ? data.heartbeat_interval : undefined
    if (typeof interval !== 'number' || !Number.isFinite(interval) || interval <= 0) {
      log.warn('gateway sent an invalid heartbeat interval; reconnecting')
      closeSocket(4000, 'invalid HELLO')
      return
    }
    startHeartbeat(interval)
    if (sessionId !== null && seq !== null) {
      send({ op: 6, d: { token, session_id: sessionId, seq } })
    } else {
      send({
        op: 2,
        d: {
          token,
          intents: GATEWAY_INTENTS,
          properties: { os: process.platform, browser: 'dsh-imi', device: 'dsh-imi' },
        },
      })
    }
  }

  function onDispatch(packet: Packet): void {
    if (packet.t === 'READY') {
      const data = isRecord(packet.d) ? packet.d : {}
      sessionId = typeof data.session_id === 'string' && data.session_id !== '' ? data.session_id : null
      resumeUrl = typeof data.resume_gateway_url === 'string' ? data.resume_gateway_url : null
      reconnectAttempts = 0
      const user = data.user
      const name = isRecord(user) && typeof user.username === 'string' ? user.username : 'unknown bot'
      log.info(`gateway ready as ${name}`)
      handlers?.onReady(isRecord(user) ? user : {})
      return
    }
    if (packet.t === 'RESUMED') {
      reconnectAttempts = 0
      log.info('gateway session resumed')
      return
    }
    if (packet.t === 'MESSAGE_CREATE' && isRecord(packet.d)) handlers?.onMessage(packet.d as DiscordMessage)
  }

  function onFrame(raw: unknown): void {
    if (typeof raw !== 'string') return
    let packet: Packet
    try {
      packet = JSON.parse(raw) as Packet
    } catch {
      log.warn('ignored a Gateway frame that is not JSON')
      return
    }
    if (!isRecord(packet)) return
    if (typeof packet.s === 'number' && Number.isSafeInteger(packet.s)) seq = packet.s

    switch (packet.op) {
      case 10:
        onHello(packet.d)
        break
      case 11:
        acked = true
        break
      case 1:
        // Discord asked for a heartbeat; answer at once without touching `acked`.
        send({ op: 1, d: seq })
        break
      case 7:
        log.warn('gateway requested a reconnect')
        closeSocket(4000, 'RECONNECT')
        break
      case 9:
        // d === true: the session is resumable; otherwise identify anew.
        if (packet.d !== true) clearSession()
        log.warn('gateway invalidated the session; reconnecting')
        closeSocket(4000, 'INVALID_SESSION')
        break
      case 0:
        if (typeof packet.t === 'string') onDispatch(packet)
        break
      default:
        break
    }
  }

  return {
    start(): void {
      if (stopped) throw new Error('dsh-imi discord: gateway already stopped')
      if (started) throw new Error('dsh-imi discord: gateway already started')
      started = true
      log.info('connecting to the Discord Gateway')
      open()
    },
    stop(): void {
      if (stopped) return
      stopped = true
      clear(heartbeatTimer)
      clear(connectTimer)
      clear(reconnectTimer)
      heartbeatTimer = null
      connectTimer = null
      reconnectTimer = null
      const current = socket
      socket = null
      if (current === null) return
      try {
        // 1000 invalidates the session at once; nothing is resumed after stop.
        current.close(1000, 'backend stopped')
      } catch {
        // Already closed.
      }
    },
    setHandlers(next: GatewayHandlers): void {
      handlers = next
    },
  }
}
