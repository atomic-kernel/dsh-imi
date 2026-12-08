// WeChat iLink HTTP API.
//
// Net-only module: no logging, no filesystem state, no dsh-imi knowledge beyond
// the wire format. Errors are coded and never carry response bodies or tokens.

import { randomBytes, randomUUID } from 'node:crypto'

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com/'
export const CHANNEL_VERSION = '2.4.6'
export const BOT_AGENT = 'dsh-imi'
export const APP_CLIENT_VERSION = String((2 << 16) | (4 << 8) | 6)

export const DEFAULT_LOGIN_POLL_TIMEOUT_MS = 35_000
export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
export const DEFAULT_SEND_TIMEOUT_MS = 30_000
export const DEFAULT_NOTIFY_TIMEOUT_MS = 10_000

const LOGIN_STATUSES = new Set([
  'wait',
  'scaned',
  'confirmed',
  'expired',
  'scaned_but_redirect',
  'need_verifycode',
  'confirmed_but_need_verifycode',
  'verify_code_blocked',
  'binded_redirect',
])

const BASE_INFO = Object.freeze({
  channel_version: CHANNEL_VERSION,
  bot_agent: BOT_AGENT,
})

export class WeChatApiError extends Error {
  constructor(code, message, { status, providerCode, cause } = {}) {
    super(message, { cause })
    this.name = 'WeChatApiError'
    this.code = code
    if (status !== undefined) this.status = status
    if (providerCode !== undefined) this.providerCode = providerCode
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isTrustedWeixinHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/\.$/, '')
  return host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com')
    || host === 'wechat.com' || host.endsWith('.wechat.com')
}

/**
 * Validate and canonicalize an iLink API base URL. Only HTTPS on a trusted
 * Weixin host is accepted; credentials/query/fragment are stripped.
 */
export function normalizeBaseUrl(value) {
  let url
  try {
    url = new URL(typeof value === 'string' ? value.trim() : value)
  } catch {
    throw new WeChatApiError('INVALID_BASE_URL', 'invalid wechat base URL')
  }
  if (url.protocol !== 'https:' || !isTrustedWeixinHost(url.hostname)) {
    throw new WeChatApiError('INVALID_BASE_URL', 'wechat base URL must use HTTPS on a trusted weixin host')
  }
  if (url.port && url.port !== '443') {
    throw new WeChatApiError('INVALID_BASE_URL', 'wechat base URL must not use a non-default port')
  }
  if (url.username || url.password) {
    throw new WeChatApiError('INVALID_BASE_URL', 'wechat base URL must not contain credentials')
  }
  url.search = ''
  url.hash = ''
  if (url.hostname.endsWith('.')) url.hostname = url.hostname.replace(/\.$/, '')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

function providerCodeOf(payload) {
  if (!payload || typeof payload !== 'object') return undefined
  for (const field of ['ret', 'errcode']) {
    const value = payload[field]
    if (value === undefined || value === null) continue
    if (value === 0 || value === '0') continue
    const code = String(value).trim()
    if (!code) continue
    return /^-?[A-Za-z0-9_.:-]{1,80}$/.test(code) ? code : 'rejected'
  }
  return undefined
}

function assertProviderOk(payload, fallbackCode) {
  const providerCode = providerCodeOf(payload)
  if (providerCode === undefined) return
  if (providerCode === '-14') {
    throw new WeChatApiError(
      'STALE_TOKEN',
      'wechat bot token is stale; run the login script again',
      { providerCode },
    )
  }
  throw new WeChatApiError(
    fallbackCode,
    `wechat request was rejected (code ${providerCode})`,
    { providerCode },
  )
}

function commonHeaders() {
  return {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': APP_CLIENT_VERSION,
  }
}

function unauthHeaders(hasBody) {
  return {
    ...commonHeaders(),
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  }
}

function authHeaders(token) {
  return {
    ...commonHeaders(),
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64'),
    Authorization: `Bearer ${token}`,
  }
}

function abortedError() {
  return new WeChatApiError('ABORTED', 'wechat request aborted')
}

async function requestJson(fetchImpl, {
  method,
  baseUrl,
  endpoint,
  body,
  token,
  timeoutMs,
  signal,
  authenticated = true,
}) {
  const base = normalizeBaseUrl(baseUrl ?? DEFAULT_BASE_URL)
  const url = new URL(endpoint, base)
  if (url.protocol !== 'https:' || !isTrustedWeixinHost(url.hostname)) {
    throw new WeChatApiError('UNTRUSTED_ENDPOINT', 'refusing to call an untrusted wechat endpoint')
  }

  let headers
  if (authenticated) {
    const bearer = nonEmptyString(token)
    if (!bearer) throw new WeChatApiError('MISSING_TOKEN', 'wechat bot token is required')
    headers = authHeaders(bearer)
  } else {
    headers = unauthHeaders(body !== undefined)
  }

  if (signal?.aborted) throw abortedError()
  const controller = new AbortController()
  let timedOut = false
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
  const timer = hasTimeout
    ? setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    : null
  const onAbort = () => controller.abort()
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    let response
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: controller.signal,
      })
    } catch (cause) {
      if (signal?.aborted) throw abortedError()
      if (timedOut) {
        throw new WeChatApiError('TIMEOUT', 'wechat request timed out', { cause })
      }
      throw new WeChatApiError('NETWORK_ERROR', 'wechat network request failed', { cause })
    }

    const status = Number(response?.status)
    const hasStatus = Number.isFinite(status)
    const ok = response?.ok !== false && (!hasStatus || (status >= 200 && status < 300))
    if (!ok) {
      throw new WeChatApiError(
        'HTTP_ERROR',
        `wechat request failed with HTTP ${hasStatus ? status : 'unknown'}`,
        { status: hasStatus ? status : undefined },
      )
    }
    if (typeof response?.json !== 'function') {
      throw new WeChatApiError(
        'INVALID_RESPONSE',
        'wechat returned a response that is not JSON',
        { status: hasStatus ? status : undefined },
      )
    }

    let data
    try {
      data = await response.json()
    } catch (cause) {
      if (signal?.aborted) throw abortedError()
      if (timedOut) {
        throw new WeChatApiError('TIMEOUT', 'wechat request timed out', {
          status: hasStatus ? status : undefined,
          cause,
        })
      }
      throw new WeChatApiError(
        'INVALID_RESPONSE',
        'wechat returned invalid JSON',
        { status: hasStatus ? status : undefined, cause },
      )
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new WeChatApiError(
        'INVALID_RESPONSE',
        'wechat returned an unexpected JSON payload',
        { status: hasStatus ? status : undefined },
      )
    }
    return data
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

export function createWeChatApi({ fetchImpl = fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('createWeChatApi: fetchImpl must be a function')

  return Object.freeze({
    async beginLogin({ baseUrl = DEFAULT_BASE_URL, localTokens = [], signal } = {}) {
      const tokens = (Array.isArray(localTokens) ? localTokens : [])
        .map(nonEmptyString)
        .filter(Boolean)
      const unique = [...new Set(tokens)].slice(-10)
      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/get_bot_qrcode?bot_type=3',
        body: { local_token_list: unique },
        timeoutMs: 10_000,
        signal,
        authenticated: false,
      })
      assertProviderOk(response, 'QR_REJECTED')
      const qrcode = nonEmptyString(response.qrcode)
      if (!qrcode) {
        throw new WeChatApiError('INVALID_RESPONSE', 'wechat did not return a QR code token')
      }
      return {
        qrcode,
        qrcodeImgContent: nonEmptyString(response.qrcode_img_content) ?? '',
      }
    },

    async pollLogin({
      baseUrl = DEFAULT_BASE_URL,
      qrcode,
      verifyCode,
      timeoutMs = DEFAULT_LOGIN_POLL_TIMEOUT_MS,
      signal,
    } = {}) {
      const qr = nonEmptyString(qrcode)
      if (!qr) throw new TypeError('pollLogin: qrcode is required')
      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr)}`
      const pin = nonEmptyString(verifyCode)
      if (pin) endpoint += `&verify_code=${encodeURIComponent(pin)}`

      const response = await requestJson(fetchImpl, {
        method: 'GET',
        baseUrl,
        endpoint,
        timeoutMs,
        signal,
        authenticated: false,
      })
      assertProviderOk(response, 'LOGIN_REJECTED')
      if (typeof response.status !== 'string' || !LOGIN_STATUSES.has(response.status)) {
        throw new WeChatApiError('INVALID_RESPONSE', 'wechat returned an unknown QR status')
      }
      return response
    },

    async getUpdates({
      baseUrl,
      token,
      buf = '',
      timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS,
      signal,
    } = {}) {
      try {
        const response = await requestJson(fetchImpl, {
          method: 'POST',
          baseUrl,
          endpoint: 'ilink/bot/getupdates',
          body: {
            get_updates_buf: typeof buf === 'string' ? buf : '',
            base_info: BASE_INFO,
          },
          token,
          timeoutMs,
          signal,
        })
        assertProviderOk(response, 'UPDATES_REJECTED')
        if (response.msgs !== undefined && !Array.isArray(response.msgs)) {
          throw new WeChatApiError('INVALID_RESPONSE', 'wechat returned an invalid message list')
        }
        return {
          ...response,
          msgs: Array.isArray(response.msgs) ? response.msgs : [],
        }
      } catch (error) {
        // A long-poll timeout (or an aborted request) is the normal "no
        // message yet" result: keep the same cursor. The runtime checks its
        // own stopped flag before deciding whether to keep polling.
        if (error?.code === 'TIMEOUT' || error?.code === 'ABORTED') {
          return { ret: 0, msgs: [], get_updates_buf: typeof buf === 'string' ? buf : '' }
        }
        throw error
      }
    },

    async sendText({
      baseUrl,
      token,
      toUserId,
      text,
      contextToken,
      clientId,
      timeoutMs = DEFAULT_SEND_TIMEOUT_MS,
      signal,
    } = {}) {
      const recipient = nonEmptyString(toUserId)
      if (!recipient) throw new TypeError('sendText: toUserId is required')
      if (typeof text !== 'string' || text.length === 0) {
        throw new TypeError('sendText: text is required')
      }
      const id = nonEmptyString(clientId) ?? `dsh-imi-wechat-${randomUUID()}`
      const msg = {
        from_user_id: '',
        to_user_id: recipient,
        client_id: id,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text } }],
      }
      const ctx = nonEmptyString(contextToken)
      if (ctx) msg.context_token = ctx

      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/sendmessage',
        body: { msg, base_info: BASE_INFO },
        token,
        timeoutMs,
        signal,
      })
      assertProviderOk(response, 'SEND_REJECTED')
      return { ...response, clientId: id }
    },

    async notifyStart({ baseUrl, token, timeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS, signal } = {}) {
      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/msg/notifystart',
        body: { base_info: BASE_INFO },
        token,
        timeoutMs,
        signal,
      })
      assertProviderOk(response, 'START_REJECTED')
      return response
    },

    async notifyStop({ baseUrl, token, timeoutMs = DEFAULT_NOTIFY_TIMEOUT_MS, signal } = {}) {
      const response = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl,
        endpoint: 'ilink/bot/msg/notifystop',
        body: { base_info: BASE_INFO },
        token,
        timeoutMs,
        signal,
      })
      assertProviderOk(response, 'STOP_REJECTED')
      return response
    },
  })
}
