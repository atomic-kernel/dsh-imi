// Connection to the fake chat server: a plain loop of connect, login, wait for
// the connection to drop, then retry with backoff. Knows nothing about backend
// semantics; the runtime feeds it an event handler and sends through `request`.

import { ChatError, errorReason, type Account } from './protocol/index.js'
import { ChatConnection } from './protocol/connection.js'

export const TAG = '[dsh-imi:backend:fake-tui]'

/** The two log levels the core's logger offers. */
export interface Logger {
  info(message: string): void
  warn(message: string): void
}

const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]

export interface ChatClientOptions {
  host: string
  port: number
  username: string
  password: string
  logger: Logger
  onEvent(event: string, data: unknown): void
}

export interface ChatClient {
  /** Begin connecting in the background; returns before the first login. */
  start(): void
  /** Stop reconnecting and close the connection; in-flight requests fail with CLOSED. */
  stop(): void
  /** The bot's account once logged in, null before that and after a disconnect. */
  readonly account: Account | null
  /** Send one request; rejects immediately with NOT_READY while not logged in. */
  request<T = unknown>(type: string, data?: unknown, timeoutMs?: number): Promise<T>
}

export function createChatClient(options: ChatClientOptions): ChatClient {
  const { host, port, username, password, logger, onEvent } = options
  let running = false
  let current: ChatConnection | null = null
  let account: Account | null = null
  let wake: (() => void) | null = null

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        wake = null
        resolve()
      }, ms)
      wake = () => {
        clearTimeout(timer)
        wake = null
        resolve()
      }
    })
  }

  async function run(): Promise<void> {
    let failures = 0
    while (running) {
      // Each connection gets its own "closed" promise; a late callback from an
      // earlier connection can only resolve the promise of its own round.
      let resolveClosed = (): void => {}
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve
      })
      const connection = new ChatConnection(host, port, {
        onEvent: (event, data) => {
          if (running) onEvent(event, data)
        },
        onClose: () => {
          if (current === connection) current = null
          account = null
          resolveClosed()
        },
      })
      current = connection
      try {
        await connection.connect()
        const { account: me } = await connection.request<{ account: Account }>('auth.login', { username, password })
        account = me
        failures = 0
        logger.info(`${TAG} 已登录：@${me.username}`)
        await closed
      } catch (error) {
        if (running) logger.warn(`${TAG} 连接或登录失败：${errorReason(error)}`)
      }
      const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)]
      if (running) logger.warn(`${TAG} ${delay} 毫秒后重连`)
      connection.close()
      account = null
      if (!running) return
      await sleep(delay)
      failures += 1
    }
  }

  return {
    start() {
      if (running) return
      running = true
      run().catch((error) => {
        logger.warn(`${TAG} 连接循环异常退出：${errorReason(error)}`)
      })
    },

    stop() {
      running = false
      wake?.()
      current?.close('stopped')
      current = null
      account = null
    },

    get account() {
      return account
    },

    request(type, data, timeoutMs) {
      if (current === null || account === null) return Promise.reject(new ChatError('NOT_READY', '尚未登录聊天服务器'))
      return current.request(type, data, timeoutMs)
    },
  }
}
