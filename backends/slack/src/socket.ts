// Socket Mode protocol for one WebSocket connection: wait for hello, ack every
// envelope before anything else, react to disconnect, and report the close.
// It speaks only the wire protocol; the runtime decides what events mean and
// owns reconnection.

export const HELLO_TIMEOUT_MS = 15_000

/** The subset of the WebSocket API this module uses; tests pass a fake. */
export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void): void
}

export interface SocketCloseInfo {
  readonly code: number
  /** The disconnect frame's reason when one arrived, else the close event's. */
  readonly reason: string
}

export interface SocketModeConnection {
  /**
   * Resolves with the hello frame's `connection_info` ({} when absent) and
   * rejects when hello does not arrive in time or the socket closes first.
   */
  readonly hello: Promise<Record<string, unknown>>
  /** Resolves when the connection closes; never rejects. */
  readonly closed: Promise<SocketCloseInfo>
  close(code: number, reason: string): void
}

export interface OpenSocketOptions {
  /** Receives the payload of every events_api / event_callback envelope, after it was acked. */
  onEvent(payload: unknown): void
  warn(message: string): void
  createWebSocket?: (url: string) => WebSocketLike
  helloTimeoutMs?: number
}

const READY_STATE_OPEN = 1
const READY_STATE_CLOSING = 2

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function defaultCreateWebSocket(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike
}

export function openSocketMode(url: string, options: OpenSocketOptions): SocketModeConnection {
  const ws = (options.createWebSocket ?? defaultCreateWebSocket)(url)
  const warn = options.warn
  let disconnectReason: string | null = null
  let isClosed = false
  let helloSettled = false
  let helloTimer: ReturnType<typeof setTimeout> | null = null

  let resolveHello: (info: Record<string, unknown>) => void = () => {}
  let rejectHello: (error: Error) => void = () => {}
  const hello = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveHello = resolve
    rejectHello = reject
  })
  // Callers always await hello; this keeps a rejection nobody is waiting for
  // from surfacing as an unhandled rejection.
  hello.catch(() => {})
  let resolveClosed: (info: SocketCloseInfo) => void = () => {}
  const closed = new Promise<SocketCloseInfo>((resolve) => {
    resolveClosed = resolve
  })

  const finishHello = (outcome: Error | Record<string, unknown>): void => {
    if (helloSettled) return
    helloSettled = true
    if (helloTimer !== null) clearTimeout(helloTimer)
    helloTimer = null
    if (outcome instanceof Error) rejectHello(outcome)
    else resolveHello(outcome)
  }

  const safeClose = (code: number, reason: string): void => {
    try {
      if (ws.readyState < READY_STATE_CLOSING) ws.close(code, reason)
    } catch {
      // Closing is best-effort; the close event (or its absence) is handled elsewhere.
    }
  }

  ws.addEventListener('message', (event: unknown) => {
    if (isClosed) return
    const data: unknown = isRecord(event) ? event.data : undefined
    if (typeof data !== 'string') return
    let packet: unknown
    try {
      packet = JSON.parse(data)
    } catch {
      warn('ignored a malformed Socket Mode frame')
      return
    }
    if (!isRecord(packet)) return

    if (packet.type === 'hello') {
      finishHello(isRecord(packet.connection_info) ? packet.connection_info : {})
      return
    }
    // Ack first: Slack retries every envelope it does not hear back about.
    const envelopeId = packet.envelope_id
    if (typeof envelopeId === 'string' && envelopeId !== '' && ws.readyState === READY_STATE_OPEN) {
      try {
        ws.send(JSON.stringify({ envelope_id: envelopeId }))
      } catch {
        warn('failed to ack a Socket Mode envelope')
      }
    }
    if (packet.type === 'disconnect') {
      disconnectReason = typeof packet.reason === 'string' ? packet.reason : ''
      // Closing hands control back to the runtime's connection loop.
      safeClose(4000, `disconnect: ${disconnectReason}`.slice(0, 100))
      return
    }
    if (packet.type === 'events_api' && isRecord(packet.payload) && packet.payload.type === 'event_callback') {
      options.onEvent(packet.payload)
    }
  })

  ws.addEventListener('close', (event: unknown) => {
    if (isClosed) return
    isClosed = true
    finishHello(new Error('slack socket closed before hello'))
    const record = isRecord(event) ? event : {}
    resolveClosed({
      code: typeof record.code === 'number' ? record.code : 0,
      reason: disconnectReason ?? (typeof record.reason === 'string' ? record.reason : ''),
    })
  })

  ws.addEventListener('error', () => {
    if (!isClosed) warn('Socket Mode connection error')
  })

  helloTimer = setTimeout(() => {
    finishHello(new Error('slack socket hello timed out'))
    safeClose(4000, 'hello timeout')
  }, options.helloTimeoutMs ?? HELLO_TIMEOUT_MS)

  return {
    hello,
    closed,
    close(code: number, reason: string): void {
      if (!isClosed) safeClose(code, reason)
    },
  }
}
