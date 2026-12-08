// Telegram Bot API HTTP client.
//
// Net-only module: no logging, no filesystem state, no dsh-imi knowledge beyond
// the Bot API wire format. The token is embedded in the request URL, so errors
// never carry the URL, request body, or token.

export const DEFAULT_BASE_URL = 'https://api.telegram.org/'
export const DEFAULT_LONG_POLL_TIMEOUT_MS = 25_000
export const DEFAULT_SEND_TIMEOUT_MS = 30_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

const MIN_LONG_POLL_HTTP_TIMEOUT_MS = 10_000
const DESCRIPTION_MAX = 200

export class TelegramApiError extends Error {
  constructor(code, message, { status, providerCode, retryAfter, cause } = {}) {
    super(message, { cause })
    this.name = 'TelegramApiError'
    this.code = code
    if (status !== undefined) this.status = status
    if (providerCode !== undefined) this.providerCode = providerCode
    if (retryAfter !== undefined) this.retryAfter = retryAfter
  }
}

export function isTelegramAbort(error) {
  return error?.code === 'ABORTED'
    || error?.name === 'AbortError'
    || error?.name === 'TimeoutError'
}

export function isTelegramRateLimited(error) {
  return error?.code === 'RATE_LIMITED'
    || error?.code === 429
    || error?.code === '429'
    || error?.status === 429
    || error?.providerCode === 429
}

function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return host === 'localhost' || host === '::1' || /^127\./.test(host)
}

/**
 * Validate and canonicalize a Bot API base URL. HTTPS is required except for
 * loopback hosts (private Bot API servers often run on http://127.0.0.1).
 */
export function normalizeBaseUrl(value) {
  let url
  try {
    url = new URL(typeof value === 'string' ? value.trim() : value)
  } catch {
    throw new TelegramApiError('INVALID_BASE_URL', 'invalid telegram base URL')
  }
  const loopback = isLoopbackHost(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new TelegramApiError(
      'INVALID_BASE_URL',
      'telegram base URL must use HTTPS (HTTP is allowed for loopback only)',
    )
  }
  if (url.username || url.password) {
    throw new TelegramApiError('INVALID_BASE_URL', 'telegram base URL must not contain credentials')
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
  return new TelegramApiError('ABORTED', 'telegram request aborted')
}

function safeDescription(value) {
  return typeof value === 'string' && value ? value.slice(0, DESCRIPTION_MAX) : ''
}

function providerFailure(body, response, method) {
  const providerCode = Number.isInteger(body?.error_code) ? body.error_code : undefined
  let code = 'API_ERROR'
  if (providerCode === 429) code = 'RATE_LIMITED'
  else if (providerCode === 401) code = 'UNAUTHORIZED'
  else if (providerCode === 403) code = 'FORBIDDEN'
  else if (providerCode === 409) code = 'CONFLICT'

  const status = Number.isFinite(Number(response?.status)) ? Number(response.status) : undefined
  const retryAfterRaw = Number(body?.parameters?.retry_after)
  const retryAfter = Number.isFinite(retryAfterRaw) && retryAfterRaw >= 0
    ? retryAfterRaw
    : undefined
  const description = safeDescription(body?.description)
  const detail = description ? `: ${description}` : ''
  return new TelegramApiError(
    code,
    `telegram ${method} failed${status ? ` (HTTP ${status})` : ''}${detail}`,
    { status, providerCode, retryAfter },
  )
}

export function createTelegramApi({
  token,
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = fetch,
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new TypeError('createTelegramApi: token must be a non-empty string')
  }
  if (/[\s/?#]/.test(token)) {
    throw new TypeError('createTelegramApi: token contains invalid characters')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createTelegramApi: fetchImpl must be a function')
  }

  const root = normalizeBaseUrl(baseUrl)

  async function call(method, payload, { signal, timeoutMs } = {}) {
    if (signal?.aborted) throw abortedError()

    const url = new URL(`./bot${token}/${method}`, root)
    const controller = new AbortController()
    let timedOut = false
    const timeout = requestTimeout(timeoutMs, defaultTimeoutMs)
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
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload ?? {}),
          redirect: 'error',
          signal: controller.signal,
        })
      } catch (cause) {
        if (signal?.aborted) throw abortedError()
        if (timedOut) {
          throw new TelegramApiError('TIMEOUT', `telegram ${method} request timed out`, { cause })
        }
        throw new TelegramApiError('NETWORK_ERROR', `telegram ${method} network request failed`, {
          cause,
        })
      }

      let body
      try {
        if (typeof response?.json !== 'function') throw new Error('not JSON')
        body = await response.json()
      } catch (cause) {
        if (signal?.aborted) throw abortedError()
        if (timedOut) {
          throw new TelegramApiError('TIMEOUT', `telegram ${method} response timed out`, { cause })
        }
        throw new TelegramApiError('INVALID_RESPONSE', `telegram ${method} returned invalid JSON`, {
          status: Number(response?.status),
          cause,
        })
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new TelegramApiError('INVALID_RESPONSE', `telegram ${method} returned an invalid payload`)
      }
      if (response?.ok !== false && body.ok === true) return body.result
      throw providerFailure(body, response, method)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  return Object.freeze({
    getMe({ signal, timeoutMs } = {}) {
      return call('getMe', {}, { signal, timeoutMs })
    },

    getWebhookInfo({ signal, timeoutMs } = {}) {
      return call('getWebhookInfo', {}, { signal, timeoutMs })
    },

    async getUpdates({ offset, timeout = 25, signal } = {}) {
      const pollSeconds = Number.isInteger(timeout) && timeout >= 0 ? timeout : 25
      const payload = {
        timeout: pollSeconds,
        limit: 100,
        allowed_updates: ['message'],
        ...(Number.isSafeInteger(offset) ? { offset } : {}),
      }
      const result = await call('getUpdates', payload, {
        signal,
        timeoutMs: Math.max(MIN_LONG_POLL_HTTP_TIMEOUT_MS, (pollSeconds + 10) * 1_000),
      })
      if (!Array.isArray(result)) {
        throw new TelegramApiError('INVALID_RESPONSE', 'telegram getUpdates returned an invalid list')
      }
      return result
    },

    sendMessage({
      chatId,
      text,
      messageThreadId,
      replyToMessageId,
      signal,
      timeoutMs,
    } = {}) {
      if (chatId === undefined || chatId === null || chatId === '') {
        throw new TypeError('sendMessage: chatId is required')
      }
      if (typeof text !== 'string' || text.length === 0) {
        throw new TypeError('sendMessage: text must be a non-empty string')
      }
      const payload = {
        chat_id: chatId,
        text,
        link_preview_options: { is_disabled: true },
        ...(Number.isSafeInteger(messageThreadId) ? { message_thread_id: messageThreadId } : {}),
        ...(Number.isSafeInteger(replyToMessageId)
          ? {
            reply_parameters: {
              message_id: replyToMessageId,
              allow_sending_without_reply: true,
            },
          }
          : {}),
      }
      return call('sendMessage', payload, { signal, timeoutMs })
    },
  })
}
