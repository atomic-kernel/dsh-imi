// Discord REST v10 HTTP client.
//
// Net-only module: no logging, no queue, no business filtering. The bot token
// stays in the Authorization header; errors never carry the token or the
// request/response body.

export const DEFAULT_API_BASE_URL = 'https://discord.com/api/v10/'
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const DEFAULT_USER_AGENT = 'dsh-imi-discord/0.1'

export class DiscordApiError extends Error {
  constructor(code, message, {
    status,
    providerCode,
    retryAfterMs,
    cause,
  } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'DiscordApiError'
    this.code = code
    if (status !== undefined) this.status = status
    if (providerCode !== undefined) this.providerCode = providerCode
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
  }
}

export function isDiscordAbort(error) {
  return error?.code === 'ABORTED'
    || error?.name === 'AbortError'
    || error?.name === 'TimeoutError'
}

export function isDiscordRateLimited(error) {
  return error?.code === 'RATE_LIMITED'
    || error?.status === 429
}

export function normalizeApiBaseUrl(value) {
  let url
  try {
    url = new URL(typeof value === 'string' ? value.trim() : value)
  } catch {
    throw new DiscordApiError('INVALID_BASE_URL', 'invalid Discord API base URL')
  }
  if (url.protocol !== 'https:') {
    throw new DiscordApiError('INVALID_BASE_URL', 'Discord API base URL must use HTTPS')
  }
  if (url.username || url.password) {
    throw new DiscordApiError('INVALID_BASE_URL', 'Discord API base URL must not contain credentials')
  }
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

function requestTimeout(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function abortedError() {
  return new DiscordApiError('ABORTED', 'Discord request aborted')
}

function safeStatus(response) {
  const status = Number(response?.status)
  return Number.isFinite(status) ? status : undefined
}

function responseOk(response) {
  if (typeof response?.ok === 'boolean') return response.ok
  const status = safeStatus(response)
  return status !== undefined && status >= 200 && status < 300
}

function headerValue(response, name) {
  const headers = response?.headers
  if (!headers) return undefined
  if (typeof headers.get === 'function') return headers.get(name)
  return headers[name] ?? headers[name.toLowerCase()]
}

function retryAfterFromHeaders(response) {
  const rawValue = headerValue(response, 'retry-after')
  if (rawValue === undefined || rawValue === null || rawValue === '') return undefined
  const raw = Number(rawValue)
  return Number.isFinite(raw) && raw >= 0 ? raw * 1_000 : undefined
}

function retryAfterFromBody(parsed) {
  const value = parsed?.retry_after
  if (value === undefined || value === null || value === '') return undefined
  const raw = Number(value)
  return Number.isFinite(raw) && raw >= 0 ? raw * 1_000 : undefined
}

function failureCode(status) {
  if (status === 429) return 'RATE_LIMITED'
  if (status === 401) return 'UNAUTHORIZED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 400) return 'BAD_REQUEST'
  if (status !== undefined && status >= 500) return 'SERVER_ERROR'
  return 'HTTP_ERROR'
}

function httpError(parsed, response, method) {
  const status = safeStatus(response)
  const providerCode = Number.isInteger(parsed?.code)
    ? parsed.code
    : (typeof parsed?.code === 'string' ? parsed.code : undefined)
  const retryAfterMs = status === 429
    ? (retryAfterFromBody(parsed) ?? retryAfterFromHeaders(response))
    : undefined
  const suffix = status === undefined ? '' : ` (HTTP ${status})`
  return new DiscordApiError(failureCode(status), `discord ${method} failed${suffix}`, {
    status,
    providerCode,
    retryAfterMs,
  })
}

export function createDiscordApi({
  token,
  baseUrl = DEFAULT_API_BASE_URL,
  fetchImpl = fetch,
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  setTimeout: setTimeoutImpl = setTimeout,
  clearTimeout: clearTimeoutImpl = clearTimeout,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new TypeError('createDiscordApi: token must be a non-empty string')
  }
  const botToken = token.trim()
  if (botToken.length > 512 || /[\s\u0000-\u001f\u007f]/.test(botToken)) {
    throw new TypeError('createDiscordApi: token contains invalid characters')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createDiscordApi: fetchImpl must be a function')
  }
  if (typeof setTimeoutImpl !== 'function' || typeof clearTimeoutImpl !== 'function') {
    throw new TypeError('createDiscordApi: timers must be functions')
  }

  const root = normalizeApiBaseUrl(baseUrl)

  async function request(path, { method = 'GET', body, signal, timeoutMs } = {}) {
    if (signal?.aborted) throw abortedError()

    const controller = new AbortController()
    let timedOut = false
    const timeout = requestTimeout(timeoutMs, defaultTimeoutMs)
    const timer = setTimeoutImpl(() => {
      timedOut = true
      controller.abort()
    }, timeout)
    timer?.unref?.()
    const onAbort = () => controller.abort()
    signal?.addEventListener?.('abort', onAbort, { once: true })

    try {
      let response
      try {
        response = await fetchImpl(new URL(path, root), {
          method,
          headers: {
            authorization: `Bot ${botToken}`,
            accept: 'application/json',
            'user-agent': DEFAULT_USER_AGENT,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'error',
          signal: controller.signal,
        })
      } catch (cause) {
        if (signal?.aborted) throw abortedError()
        if (timedOut) {
          throw new DiscordApiError('TIMEOUT', `discord ${method} request timed out`, { cause })
        }
        throw new DiscordApiError('NETWORK', `discord ${method} network request failed`, { cause })
      }

      let parsed = null
      try {
        if (typeof response?.json !== 'function') throw new Error('not JSON')
        parsed = await response.json()
      } catch (cause) {
        if (signal?.aborted) throw abortedError()
        if (timedOut) {
          throw new DiscordApiError('TIMEOUT', `discord ${method} response timed out`, { cause })
        }
        if (responseOk(response)) {
          throw new DiscordApiError('INVALID_RESPONSE', `discord ${method} returned invalid JSON`, {
            status: safeStatus(response),
            cause,
          })
        }
      }

      if (!responseOk(response)) throw httpError(parsed, response, method)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new DiscordApiError(
          'INVALID_RESPONSE',
          `discord ${method} returned an invalid payload`,
          { status: safeStatus(response) },
        )
      }
      return parsed
    } finally {
      clearTimeoutImpl(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  return Object.freeze({
    async createMessage({
      channelId,
      content,
      replyToMessageId,
      signal,
      timeoutMs,
    } = {}) {
      if (typeof channelId !== 'string' || !channelId) {
        throw new TypeError('createMessage: channelId must be a non-empty string')
      }
      if (typeof content !== 'string' || content.length === 0) {
        throw new TypeError('createMessage: content must be a non-empty string')
      }
      if (replyToMessageId !== undefined
        && (typeof replyToMessageId !== 'string' || !replyToMessageId)) {
        throw new TypeError('createMessage: replyToMessageId must be a non-empty string')
      }

      const payload = {
        content,
        allowed_mentions: { parse: [], replied_user: false },
        ...(replyToMessageId === undefined ? {} : {
          message_reference: {
            message_id: replyToMessageId,
            channel_id: channelId,
            fail_if_not_exists: false,
          },
        }),
      }

      return request(`channels/${encodeURIComponent(channelId)}/messages`, {
        method: 'POST',
        body: payload,
        signal,
        timeoutMs,
      })
    },
  })
}
