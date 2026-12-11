// Slack Web API transport.
//
// Net-only module: no logging, no filesystem state, no dsh-imi knowledge beyond
// the Slack Web API wire format. Tokens travel in the Authorization header and
// never in URLs, error messages, or request bodies.

export const DEFAULT_API_BASE_URL = 'https://slack.com/api/'
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

const PROVIDER_CODE_MAX = 100

export class SlackApiError extends Error {
  constructor(code, message, { status, providerCode, retryAfter, cause } = {}) {
    super(message, { cause })
    this.name = 'SlackApiError'
    this.code = code
    if (status !== undefined) this.status = status
    if (providerCode !== undefined) this.providerCode = providerCode
    if (retryAfter !== undefined) this.retryAfter = retryAfter
  }
}

export function isSlackAbort(error) {
  return error?.code === 'ABORTED'
    || error?.name === 'AbortError'
    || error?.name === 'TimeoutError'
}

/**
 * Validate and canonicalize the Slack Web API base URL. HTTPS is required.
 */
export function normalizeApiBaseUrl(value) {
  let url
  try {
    url = new URL(typeof value === 'string' ? value.trim() : value)
  } catch {
    throw new SlackApiError('INVALID_BASE_URL', 'invalid Slack API base URL')
  }
  if (url.protocol !== 'https:') {
    throw new SlackApiError('INVALID_BASE_URL', 'Slack API base URL must use HTTPS')
  }
  if (url.username || url.password) {
    throw new SlackApiError('INVALID_BASE_URL', 'Slack API base URL must not contain credentials')
  }
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

function requestTimeout(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function abortedError(method, cause) {
  return new SlackApiError('ABORTED', `slack ${method} request aborted`, { cause })
}

function timeoutError(method, cause) {
  return new SlackApiError('TIMEOUT', `slack ${method} request timed out`, { cause })
}

function providerFailure(body, response, method) {
  const status = Number.isFinite(Number(response?.status)) ? Number(response.status) : undefined
  const providerCode = typeof body?.error === 'string' && body.error
    ? body.error.slice(0, PROVIDER_CODE_MAX)
    : undefined
  const detail = providerCode ? `: ${providerCode}` : ''
  return new SlackApiError(
    'API_ERROR',
    `slack ${method} failed${status ? ` (HTTP ${status})` : ''}${detail}`,
    { status, providerCode },
  )
}

function rateLimitedError(method, response) {
  const status = Number.isFinite(Number(response?.status)) ? Number(response.status) : 429
  const raw = response?.headers?.get?.('retry-after')
  const text = typeof raw === 'string' ? raw.trim() : raw
  const parsed = text === null || text === undefined || text === '' ? Number.NaN : Number(text)
  const retryAfter = Number.isFinite(parsed) && parsed >= 0 ? parsed : 1
  return new SlackApiError('RATE_LIMITED', `slack ${method} rate limited`, {
    status,
    providerCode: 'ratelimited',
    retryAfter,
  })
}

function oauthScopes(response) {
  const raw = response?.headers?.get?.('x-oauth-scopes')
  if (raw === null || raw === undefined) return null
  return String(raw)
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean)
}

export function createSlackApi({
  botToken,
  appToken,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  fetchImpl = fetch,
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof botToken !== 'string' || !botToken.trim()) {
    throw new TypeError('createSlackApi: botToken must be a non-empty string')
  }
  if (typeof appToken !== 'string' || !appToken.trim()) {
    throw new TypeError('createSlackApi: appToken must be a non-empty string')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createSlackApi: fetchImpl must be a function')
  }

  const root = normalizeApiBaseUrl(apiBaseUrl)
  const bot = botToken.trim()
  const app = appToken.trim()
  const fallbackTimeout = Number.isFinite(defaultTimeoutMs) && defaultTimeoutMs > 0
    ? defaultTimeoutMs
    : DEFAULT_REQUEST_TIMEOUT_MS

  async function call(method, { token, body, signal, timeoutMs } = {}) {
    if (signal?.aborted) throw abortedError(method)

    const url = new URL(method, root)
    const json = body !== undefined
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': json
        ? 'application/json;charset=utf-8'
        : 'application/x-www-form-urlencoded;charset=utf-8',
    }

    const controller = new AbortController()
    let timedOut = false
    const timeout = requestTimeout(timeoutMs, fallbackTimeout)
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeout)
    timer.unref?.()
    const onAbort = () => controller.abort()
    signal?.addEventListener?.('abort', onAbort, { once: true })

    try {
      let response
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers,
          ...(json ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          signal: controller.signal,
        })
      } catch (cause) {
        if (signal?.aborted) throw abortedError(method, cause)
        if (timedOut) throw timeoutError(method, cause)
        throw new SlackApiError('NETWORK_ERROR', `slack ${method} network request failed`, {
          cause,
        })
      }

      const status = Number.isFinite(Number(response?.status))
        ? Number(response.status)
        : undefined

      // HTTP 429 must be retried even when the body is empty or not JSON.
      if (status === 429) throw rateLimitedError(method, response)

      let payload
      try {
        if (typeof response?.json !== 'function') throw new Error('not JSON')
        payload = await response.json()
      } catch (cause) {
        if (signal?.aborted) throw abortedError(method, cause)
        if (timedOut) throw timeoutError(method, cause)
        throw new SlackApiError('INVALID_RESPONSE', `slack ${method} returned invalid JSON`, {
          status,
          cause,
        })
      }

      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new SlackApiError('INVALID_RESPONSE', `slack ${method} returned an invalid payload`, {
          status,
        })
      }
      if (response?.ok === true && payload.ok === true) {
        return { body: payload, response }
      }
      if (payload.error === 'ratelimited' || payload.error === 'rate_limited') {
        throw rateLimitedError(method, response)
      }
      throw providerFailure(payload, response, method)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  return Object.freeze({
    async authTest({ signal, timeoutMs } = {}) {
      const { body, response } = await call('auth.test', {
        token: bot,
        body: {},
        signal,
        timeoutMs,
      })
      // Extra metadata for the runtime's optional scope pre-check (N3).
      return { ...body, oauthScopes: oauthScopes(response) }
    },

    async openConnection({ signal, timeoutMs } = {}) {
      const { body } = await call('apps.connections.open', {
        token: app,
        signal,
        timeoutMs,
      })
      if (typeof body.url !== 'string' || !body.url.trim()) {
        throw new SlackApiError('INVALID_SOCKET_URL', 'apps.connections.open returned no URL')
      }
      let url
      try {
        url = new URL(body.url)
      } catch {
        throw new SlackApiError('INVALID_SOCKET_URL', 'apps.connections.open returned an invalid URL')
      }
      if (url.protocol !== 'wss:') {
        throw new SlackApiError('INVALID_SOCKET_URL', 'apps.connections.open returned a non-wss URL')
      }
      return url.href
    },

    async postMessage({ channelId, text, threadTs, signal, timeoutMs } = {}) {
      if (typeof channelId !== 'string' || !channelId.trim()) {
        throw new TypeError('postMessage: channelId is required')
      }
      if (typeof text !== 'string' || !text) {
        throw new TypeError('postMessage: text must be a non-empty string')
      }
      const payload = {
        channel: channelId,
        text,
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
        link_names: false,
        ...(typeof threadTs === 'string' && threadTs.trim()
          ? { thread_ts: threadTs.trim() }
          : {}),
      }
      const { body } = await call('chat.postMessage', {
        token: bot,
        body: payload,
        signal,
        timeoutMs,
      })
      return body
    },
  })
}
