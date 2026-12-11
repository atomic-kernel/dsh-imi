// DingTalk HTTP client: access-token cache and passive sessionWebhook replies.
//
// Net-only module: no logging, no filesystem state, no dsh-imi knowledge beyond
// DingTalk's wire format. Errors never contain the full sessionWebhook URL
// (its query carries the session ticket), the access token or the client
// secret. apiBaseUrl is restricted to trusted DingTalk hosts because the token
// request body carries the client secret.

export const DEFAULT_API_BASE_URL = 'https://api.dingtalk.com'
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

const TOKEN_PATH = 'v1.0/oauth2/accessToken'
const PROVIDER_CODE_RE = /^-?[A-Za-z0-9_.:-]{1,160}$/

export class DingtalkApiError extends Error {
  constructor(code, message, { status, providerCode, cause } = {}) {
    super(message, { cause })
    this.name = 'DingtalkApiError'
    this.code = code
    if (status !== undefined) this.status = status
    if (providerCode !== undefined) this.providerCode = providerCode
  }
}

export function safeProviderCode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return PROVIDER_CODE_RE.test(text) ? text : undefined
}

function trustedDingtalkHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/\.$/, '')
  return host === 'dingtalk.com' || host.endsWith('.dingtalk.com')
}

/** Validate a DingTalk API base URL; only trusted HTTPS hosts are allowed. */
export function normalizeApiBaseUrl(value) {
  let url
  try {
    url = new URL(typeof value === 'string' ? value.trim() : value)
  } catch {
    throw new DingtalkApiError('INVALID_BASE_URL', 'invalid dingtalk API base URL')
  }
  if (url.protocol !== 'https:' || !trustedDingtalkHost(url.hostname)
    || (url.port && url.port !== '443') || url.username || url.password
    || url.search || url.hash) {
    throw new DingtalkApiError(
      'INVALID_BASE_URL',
      'dingtalk API base URL must be a trusted HTTPS URL without credentials',
    )
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

/** Validate and canonicalize a passive-reply sessionWebhook URL. */
export function normalizeSessionWebhook(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DingtalkApiError('INVALID_SESSION_WEBHOOK', 'missing dingtalk session webhook')
  }
  let url
  try {
    url = new URL(value.trim())
  } catch {
    throw new DingtalkApiError('INVALID_SESSION_WEBHOOK', 'invalid dingtalk session webhook')
  }
  if (url.protocol !== 'https:' || !trustedDingtalkHost(url.hostname)
    || (url.port && url.port !== '443') || url.username || url.password) {
    throw new DingtalkApiError('INVALID_SESSION_WEBHOOK', 'untrusted dingtalk session webhook')
  }
  url.hash = ''
  return url.toString()
}

function isSuccessStatus(response) {
  const status = Number(response?.status)
  if (response?.ok === true) return true
  if (response?.ok === false) return false
  return Number.isInteger(status) && status >= 200 && status < 300
}

function timeoutError() {
  return new DingtalkApiError('TIMEOUT', 'dingtalk request timed out')
}

function abortedError() {
  return new DingtalkApiError('ABORTED', 'dingtalk request aborted')
}

async function requestJson(fetchImpl, url, {
  body,
  headers = {},
  signal,
  timeoutMs,
  allowEmpty = false,
} = {}) {
  if (signal?.aborted) throw abortedError()
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_REQUEST_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener?.('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeout)
  timer.unref?.()

  try {
    let response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body ?? {}),
        redirect: 'error',
        signal: controller.signal,
      })
    } catch (error) {
      if (signal?.aborted) throw abortedError()
      if (timedOut) throw timeoutError()
      throw new DingtalkApiError('NETWORK_ERROR', 'dingtalk network request failed', { cause: error })
    }

    if (!isSuccessStatus(response)) {
      let errorBody = null
      try {
        if (typeof response?.json === 'function') errorBody = await response.json()
      } catch {
        // DingTalk occasionally returns an empty or non-JSON error body.
      }
      const status = Number.isInteger(Number(response?.status)) ? Number(response.status) : undefined
      throw new DingtalkApiError(
        'HTTP_ERROR',
        status === undefined ? 'dingtalk request failed' : `dingtalk request failed with HTTP ${status}`,
        { status, providerCode: safeProviderCode(errorBody?.code ?? errorBody?.errcode) },
      )
    }

    let raw
    try {
      raw = typeof response?.text === 'function' ? await response.text() : ''
    } catch (error) {
      if (signal?.aborted) throw abortedError()
      if (timedOut) throw timeoutError()
      throw new DingtalkApiError('INVALID_RESPONSE', 'dingtalk returned an unreadable response', {
        cause: error,
      })
    }
    if (typeof raw !== 'string' || !raw.trim()) {
      if (allowEmpty) return null
      throw new DingtalkApiError('INVALID_RESPONSE', 'dingtalk returned an empty response')
    }
    try {
      return JSON.parse(raw)
    } catch {
      if (allowEmpty) return null
      throw new DingtalkApiError('INVALID_RESPONSE', 'dingtalk returned invalid JSON')
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

function responseRejected(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  for (const key of ['errcode', 'code']) {
    if (body[key] === undefined || body[key] === null) continue
    if (Number(body[key]) !== 0) return true
  }
  return false
}

export function createDingtalkApi({
  clientId,
  clientSecret,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new TypeError('createDingtalkApi: clientId must be a non-empty string')
  }
  if (typeof clientSecret !== 'string' || !clientSecret.trim()) {
    throw new TypeError('createDingtalkApi: clientSecret must be a non-empty string')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createDingtalkApi: fetchImpl must be a function')
  }

  const base = normalizeApiBaseUrl(apiBaseUrl)
  const tokenUrl = new URL(TOKEN_PATH, base)
  let cachedToken = null

  async function getAccessToken({ signal, timeoutMs }) {
    if (cachedToken && cachedToken.expiresAt > now()) return cachedToken.token

    const body = await requestJson(fetchImpl, tokenUrl, {
      body: { appKey: clientId, appSecret: clientSecret },
      signal,
      timeoutMs,
    })
    const token = typeof body?.accessToken === 'string' ? body.accessToken.trim() : ''
    if (!token) {
      throw new DingtalkApiError('INVALID_RESPONSE', 'dingtalk did not return an access token')
    }
    const rawExpires = Number(body?.expireIn ?? body?.expiresIn)
    const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 7200
    const ttl = Math.max(1000, (expiresIn - 60) * 1000)
    cachedToken = { token, expiresAt: now() + ttl }
    return token
  }

  return Object.freeze({
    async sendText({ sessionWebhook, text, signal, timeoutMs } = {}) {
      if (typeof text !== 'string' || text.length === 0) {
        throw new TypeError('sendText: text must be a non-empty string')
      }
      const webhook = normalizeSessionWebhook(sessionWebhook)
      const budget = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS
      const deadline = now() + budget
      const remaining = () => {
        const left = deadline - now()
        if (!(left > 0)) throw timeoutError()
        return left
      }

      const token = await getAccessToken({ signal, timeoutMs: remaining() })
      let body
      try {
        body = await requestJson(fetchImpl, webhook, {
          body: { msgtype: 'text', text: { content: text } },
          headers: { 'x-acs-dingtalk-access-token': token },
          signal,
          timeoutMs: remaining(),
          allowEmpty: true,
        })
      } catch (error) {
        if (error?.status === 401 || error?.status === 403) cachedToken = null
        throw error
      }
      if (responseRejected(body)) {
        throw new DingtalkApiError(
          'SEND_REJECTED',
          'dingtalk rejected the reply',
          { providerCode: safeProviderCode(body?.code ?? body?.errcode) },
        )
      }
      return true
    },
  })
}
