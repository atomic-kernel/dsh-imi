// One TCP connection to the fake chat server: requests correlated by rid,
// a timeout per request, events and connection loss delivered to two handlers.

import net from 'node:net'
import { ChatError, createLineDecoder, encode, ERR, isRecord, req } from './index.js'

const REQUEST_TIMEOUT_MS = 10_000

export interface ChatConnectionHandlers {
  /** An `evt` frame arrived. */
  onEvent(event: string, data: unknown): void
  /** Called exactly once when the connection is gone, whichever side closed it. */
  onClose(reason: string): void
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class ChatConnection {
  private readonly socket: net.Socket
  private readonly pending = new Map<string, Pending>()
  private seq = 0
  private connected = false
  private closed = false
  private closeReason = ''
  private connectResolve: (() => void) | null = null
  private connectReject: ((error: Error) => void) | null = null

  constructor(
    host: string,
    port: number,
    private readonly handlers: ChatConnectionHandlers,
  ) {
    this.socket = net.connect({ host, port })
    this.socket.setEncoding('utf8')
    this.socket.setNoDelay(true)
    const decoder = createLineDecoder((frame) => this.onFrame(frame))
    this.socket.on('data', (chunk: string) => {
      try {
        decoder.push(chunk)
      } catch (error) {
        this.close(error instanceof ChatError ? `${error.code}: ${error.message}` : String(error))
      }
    })
    this.socket.on('error', (error) => this.close(error.message))
    this.socket.on('connect', () => {
      this.connected = true
      this.connectResolve?.()
    })
    this.socket.on('close', () => this.close('连接已关闭'))
  }

  /** Resolves once the TCP connection is up; rejects with CLOSED if it fails or is closed first. */
  connect(): Promise<void> {
    if (this.connected) return Promise.resolve()
    if (this.closed) return Promise.reject(new ChatError('CLOSED', this.closeReason))
    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject = reject
    })
  }

  request<T = unknown>(type: string, data?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (this.closed) return Promise.reject(new ChatError('CLOSED', this.closeReason))
    const rid = `c${++this.seq}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid)
        reject(new ChatError('TIMEOUT', `请求超时：${type}`))
      }, timeoutMs)
      // A pending request must not keep a shutting process alive on its own.
      timer.unref?.()
      const entry: Pending = { resolve: (value) => resolve(value as T), reject, timer }
      this.pending.set(rid, entry)
      try {
        this.socket.write(encode(req(rid, type, data)))
      } catch (error) {
        this.pending.delete(rid)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** Idempotent. Fails every in-flight request with CLOSED and then reports `onClose` once. */
  close(reason = '连接已关闭'): void {
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    this.socket.destroy()
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new ChatError('CLOSED', reason))
    }
    this.pending.clear()
    this.connectReject?.(new ChatError('CLOSED', reason))
    this.handlers.onClose(reason)
  }

  private onFrame(frame: unknown): void {
    if (!isRecord(frame)) return
    if (frame.t === 'res') {
      const rid = frame.rid
      const entry = typeof rid === 'string' ? this.pending.get(rid) : undefined
      if (entry === undefined) return
      this.pending.delete(rid as string)
      clearTimeout(entry.timer)
      if (frame.ok === true) entry.resolve(frame.data)
      else {
        const err = isRecord(frame.err) ? frame.err : {}
        entry.reject(new ChatError(typeof err.code === 'string' ? err.code : ERR.INTERNAL, typeof err.message === 'string' ? err.message : '请求失败'))
      }
      return
    }
    if (frame.t === 'evt' && typeof frame.e === 'string') this.handlers.onEvent(frame.e, frame.data)
  }
}
