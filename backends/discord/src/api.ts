// Discord REST v10 HTTP client (docs/design/discord.md §2, §4.2, §5.2).
//
// Net-only module: no logging, no queue, no business filtering. The bot token
// stays in the Authorization header; errors never carry the token, the request
// body or the URL.

const REST_BASE_URL = 'https://discord.com/api/v10/'
const USER_AGENT = 'DiscordBot (https://github.com/atomic-kernel/dsh-imi, 0.2)'
const DEFAULT_TIMEOUT_MS = 15_000

export interface DiscordUser {
  id: string
  username?: string
  bot?: boolean
}

export interface RequestParams {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface DiscordApi {
  /** GET /users/@me */
  getMe(params?: RequestParams): Promise<DiscordUser>
  /** POST /channels/{channel.id}/messages with `content` only; mentions never notify. */
  createMessage(params: RequestParams & { channelId: string; content: string }): Promise<void>
}

/** A failed REST call. `status` is the HTTP status; it is absent for network errors, timeouts and aborts. */
export class DiscordApiError extends Error {
  readonly status?: number
  /** Discord's JSON error code, when the response carried one. */
  readonly code?: number
  /** Only for HTTP 429: the wait Discord asked for, in milliseconds. */
  readonly retryAfterMs?: number

  constructor(message: string, details: { status?: number; code?: number; retryAfterMs?: number; cause?: unknown } = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'DiscordApiError'
    if (details.status !== undefined) this.status = details.status
    if (details.code !== undefined) this.code = details.code
    if (details.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function secondsField(value: unknown): number | undefined {
  const seconds = typeof value === 'string' ? Number(value) : value
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

/** `retry_after` from the body first, then the `Retry-After` header; both are seconds. */
function retryAfterMsOf(body: unknown, headers: Headers): number | undefined {
  const seconds = (isRecord(body) ? secondsField(body.retry_after) : undefined) ?? secondsField(headers.get('retry-after'))
  return seconds === undefined ? undefined : seconds * 1000
}

function errorCodeOf(body: unknown): number | undefined {
  const code = isRecord(body) ? body.code : undefined
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined
}

export interface DiscordApiOptions {
  token: string
  /** Test seam; defaults to the global fetch. */
  fetchImpl?: typeof fetch
}

export function createDiscordApi({ token, fetchImpl = globalThis.fetch }: DiscordApiOptions): DiscordApi {
  /** One REST call; resolves with the parsed JSON body, or rejects with a DiscordApiError. */
  async function request(path: string, label: string, method: 'GET' | 'POST', body: unknown, params: RequestParams): Promise<unknown> {
    const timeout = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout
    let response: Response
    try {
      response = await fetchImpl(new URL(path, REST_BASE_URL), {
        method,
        headers: {
          authorization: `Bot ${token}`,
          'user-agent': USER_AGENT,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal,
      })
    } catch (error) {
      if (params.signal?.aborted) throw new DiscordApiError(`discord ${label} aborted`, { cause: error })
      if (timeout.aborted) throw new DiscordApiError(`discord ${label} timed out`, { cause: error })
      throw new DiscordApiError(`discord ${label} network request failed`, { cause: error })
    }

    let payload: unknown = null
    try {
      payload = await response.json()
    } catch {
      // A body we cannot read still leaves the status for the caller.
    }
    const status = response.status
    if (!response.ok) {
      throw new DiscordApiError(`discord ${label} failed (HTTP ${status})`, {
        status,
        code: errorCodeOf(payload),
        retryAfterMs: status === 429 ? retryAfterMsOf(payload, response.headers) : undefined,
      })
    }
    return payload
  }

  return {
    async getMe(params = {}): Promise<DiscordUser> {
      const payload = await request('users/@me', 'getMe', 'GET', undefined, params)
      if (!isRecord(payload)) throw new DiscordApiError('discord getMe returned an invalid payload')
      return payload as unknown as DiscordUser
    },
    async createMessage({ channelId, content, ...params }): Promise<void> {
      await request(`channels/${encodeURIComponent(channelId)}/messages`, 'createMessage', 'POST', {
        content,
        allowed_mentions: { parse: [] },
      }, params)
    },
  }
}
