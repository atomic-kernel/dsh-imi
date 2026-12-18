// iLink HTTP client: the WeChat bot API over HTTPS JSON, with Node's built-in
// fetch. No SDK. Shared by the backend (polling, sending, notifications) and
// the login script (QR code).
//
// Failures are normalized to IlinkError; its message carries only the
// operation and an error code, never a URL query, request body, bot_token or
// context_token.

import { randomBytes, randomUUID } from 'node:crypto'
import { idString, isRecord } from './text.js'

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com/'
/** `base_info.channel_version`: the openclaw-weixin stable version, then the host. */
export const CHANNEL_VERSION = '2.4.10/dsh-imi'
export const BOT_AGENT = 'dsh-imi'
export const HTTP_SHORT_TIMEOUT_MS = 10_000
/** Both reference implementations hold a `getupdates` request for 35 seconds. */
export const LONG_POLL_TIMEOUT_MS = 35_000

export type IlinkErrorCode =
  | 'rejected' // a non-zero business code (ret / errcode)
  | 'stale' // the business code -14
  | 'http' // a non-2xx HTTP status
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'invalid' // not JSON, not an object, or an unusable field

export class IlinkError extends Error {
  readonly code: IlinkErrorCode
  /** The platform's business code for `rejected` and `stale`. */
  readonly providerCode?: string
  /** The HTTP status for `http` and some `invalid` errors. */
  readonly status?: number

  constructor(
    code: IlinkErrorCode,
    message: string,
    extra: { providerCode?: string; status?: number; cause?: unknown } = {},
  ) {
    super(message, extra.cause === undefined ? {} : { cause: extra.cause })
    this.name = 'IlinkError'
    this.code = code
    if (extra.providerCode !== undefined) this.providerCode = extra.providerCode
    if (extra.status !== undefined) this.status = extra.status
  }
}

/** The code of an IlinkError; `undefined` for any other error. */
export function ilinkCodeOf(error: unknown): IlinkErrorCode | undefined {
  return error instanceof IlinkError ? error.code : undefined
}

/** A log-safe description: an IlinkError by its codes and HTTP status, any other error by its message. */
export function describeError(error: unknown): string {
  if (error instanceof IlinkError) {
    return [error.code, error.providerCode, error.status === undefined ? undefined : `HTTP ${error.status}`]
      .filter(Boolean).join(' ')
  }
  return error instanceof Error ? error.message : String(error)
}

/** `weixin.qq.com`, `wechat.com` and their subdomains. */
export function isTrustedWeixinHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com')
    || host === 'wechat.com' || host.endsWith('.wechat.com')
}

/**
 * Validate an iLink base URL: HTTPS on a trusted Weixin host, default port,
 * no credentials, query or fragment. Always ends with a slash.
 */
export function normalizeBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new IlinkError('invalid', 'invalid base URL')
  }
  const invalid = url.protocol !== 'https:'
    || !isTrustedWeixinHost(url.hostname)
    || (url.port !== '' && url.port !== '443')
    || url.username !== '' || url.password !== ''
  if (invalid) throw new IlinkError('invalid', 'base URL must be HTTPS on a trusted weixin host')
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

const UPSTREAM_VERSION = /^(\d+)\.(\d+)\.(\d+)/.exec(CHANNEL_VERSION)
if (UPSTREAM_VERSION === null) throw new Error('api: CHANNEL_VERSION must start with major.minor.patch')
/** Plugin version encoded as `0x00MMNNPP`, sent as a decimal string. */
const APP_CLIENT_VERSION = String(
  (Number(UPSTREAM_VERSION[1]) << 16) | (Number(UPSTREAM_VERSION[2]) << 8) | Number(UPSTREAM_VERSION[3]),
)

const BASE_INFO = Object.freeze({ channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT })

export interface LoginStatus {
  readonly status: string
  readonly botToken?: string
  readonly botId?: string
  readonly ownerUserId?: string
  readonly baseUrl?: string
  readonly redirectHost?: string
}

export interface IlinkApi {
  /** `get_bot_qrcode`: the QR code to scan. */
  getBotQrcode(options?: { signal?: AbortSignal }): Promise<{ qrcode: string; qrcodeImgContent: string }>
  /** `get_qrcode_status`: a 35-second long poll. */
  getQrcodeStatus(options: {
    qrcode: string
    verifyCode?: string
    baseUrl?: string
    signal?: AbortSignal
  }): Promise<LoginStatus>
  notifyStart(options: { baseUrl: string; token: string; timeoutMs?: number }): Promise<void>
  notifyStop(options: { baseUrl: string; token: string; timeoutMs?: number }): Promise<void>
  /** `getupdates`: a long poll. A timeout resolves to an empty batch with cursor `''`. */
  getUpdates(options: {
    baseUrl: string
    token: string
    cursor: string
    signal: AbortSignal
  }): Promise<{ msgs: unknown[]; cursor: string }>
  sendText(options: {
    baseUrl: string
    token: string
    toUserId: string
    text: string
    contextToken?: string
    signal: AbortSignal
    timeoutMs: number
  }): Promise<{ messageId?: string }>
}

type Auth = 'bot' | 'qr' | 'app'

interface RequestOptions {
  method: 'GET' | 'POST'
  baseUrl: string
  endpoint: string
  body?: unknown
  token?: string
  auth: Auth
  timeoutMs: number
  signal?: AbortSignal
}

function abortedError(cause?: unknown): IlinkError {
  return new IlinkError('aborted', 'request aborted', { cause })
}

/** The first non-zero business code in `ret` / `errcode`, as a string. */
function providerCodeOf(payload: Record<string, unknown>): string | undefined {
  for (const field of ['ret', 'errcode']) {
    const value = payload[field]
    if (value === undefined || value === null) continue
    if (value === 0 || value === '0') continue
    const code = String(value).trim()
    if (code !== '') return /^-?\d{1,10}$/.test(code) ? code : 'unknown'
  }
  return undefined
}

function baseHeaders(auth: Auth, hasBody: boolean, token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': APP_CLIENT_VERSION }
  if (hasBody) headers['Content-Type'] = 'application/json'
  if (auth !== 'app') {
    headers.AuthorizationType = 'ilink_bot_token'
    headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64')
  }
  if (auth === 'bot') {
    if (!token) throw new IlinkError('invalid', 'missing bot token')
    headers.Authorization = `Bearer ${token}`
  }
  return headers
}

async function requestJson(fetchImpl: typeof fetch, options: RequestOptions): Promise<Record<string, unknown>> {
  const url = new URL(options.endpoint, normalizeBaseUrl(options.baseUrl))
  if (url.protocol !== 'https:' || !isTrustedWeixinHost(url.hostname)) {
    throw new IlinkError('invalid', 'refusing to call an untrusted endpoint')
  }
  const headers = baseHeaders(options.auth, options.body !== undefined, options.token)
  if (options.signal?.aborted) throw abortedError()

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.timeoutMs)
  const onAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    let response: Response
    try {
      response = await fetchImpl(url, {
        method: options.method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: 'error',
        signal: controller.signal,
      })
    } catch (cause) {
      if (options.signal?.aborted) throw abortedError(cause)
      if (timedOut) throw new IlinkError('timeout', 'request timed out', { cause })
      throw new IlinkError('network', 'network request failed', { cause })
    }
    if (!response.ok) throw new IlinkError('http', `HTTP ${response.status}`, { status: response.status })

    let data: unknown
    try {
      data = await response.json()
    } catch (cause) {
      if (options.signal?.aborted) throw abortedError(cause)
      if (timedOut) throw new IlinkError('timeout', 'request timed out', { cause })
      throw new IlinkError('invalid', 'response is not JSON', { status: response.status, cause })
    }
    if (!isRecord(data)) {
      throw new IlinkError('invalid', 'response is not a JSON object', { status: response.status })
    }
    const providerCode = providerCodeOf(data)
    if (providerCode !== undefined) {
      throw new IlinkError(providerCode === '-14' ? 'stale' : 'rejected', `rejected (${providerCode})`, {
        providerCode,
        status: response.status,
      })
    }
    return data
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * The iLink client. `fetchImpl` is a test seam; it defaults to the global fetch.
 */
export function createIlinkApi({ fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {}): IlinkApi {
  if (typeof fetchImpl !== 'function') throw new TypeError('createIlinkApi: fetchImpl must be a function')

  return {
    async getBotQrcode({ signal }: { signal?: AbortSignal } = {}) {
      const data = await requestJson(fetchImpl, {
        method: 'POST',
        baseUrl: DEFAULT_BASE_URL,
        endpoint: 'ilink/bot/get_bot_qrcode?bot_type=3',
        body: { local_token_list: [] },
        auth: 'qr',
        timeoutMs: HTTP_SHORT_TIMEOUT_MS,
        signal,
      })
      const qrcode = idString(data.qrcode)
      if (qrcode === null) throw new IlinkError('invalid', 'no QR code in the response')
      return { qrcode, qrcodeImgContent: typeof data.qrcode_img_content === 'string' ? data.qrcode_img_content : '' }
    },

    async getQrcodeStatus({ qrcode, verifyCode, baseUrl = DEFAULT_BASE_URL, signal }) {
      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
      if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`
      const data = await requestJson(fetchImpl, {
        method: 'GET', baseUrl, endpoint, auth: 'app', timeoutMs: LONG_POLL_TIMEOUT_MS, signal,
      })
      if (typeof data.status !== 'string' || data.status === '') {
        throw new IlinkError('invalid', 'no status in the QR response')
      }
      const status: { -readonly [K in keyof LoginStatus]: LoginStatus[K] } = { status: data.status }
      const botToken = idString(data.bot_token)
      if (botToken !== null) status.botToken = botToken
      const botId = idString(data.ilink_bot_id)
      if (botId !== null) status.botId = botId
      const ownerUserId = idString(data.ilink_user_id)
      if (ownerUserId !== null) status.ownerUserId = ownerUserId
      const baseUrlField = idString(data.baseurl)
      if (baseUrlField !== null) status.baseUrl = baseUrlField
      const redirectHost = idString(data.redirect_host)
      if (redirectHost !== null) status.redirectHost = redirectHost
      return Object.freeze(status) as LoginStatus
    },

    async notifyStart({ baseUrl, token, timeoutMs = HTTP_SHORT_TIMEOUT_MS }) {
      await requestJson(fetchImpl, {
        method: 'POST', baseUrl, endpoint: 'ilink/bot/msg/notifystart',
        body: { base_info: BASE_INFO }, token, auth: 'bot', timeoutMs,
      })
    },

    async notifyStop({ baseUrl, token, timeoutMs = HTTP_SHORT_TIMEOUT_MS }) {
      await requestJson(fetchImpl, {
        method: 'POST', baseUrl, endpoint: 'ilink/bot/msg/notifystop',
        body: { base_info: BASE_INFO }, token, auth: 'bot', timeoutMs,
      })
    },

    async getUpdates({ baseUrl, token, cursor, signal }) {
      try {
        const data = await requestJson(fetchImpl, {
          method: 'POST', baseUrl, endpoint: 'ilink/bot/getupdates',
          body: { get_updates_buf: cursor, base_info: BASE_INFO },
          token, auth: 'bot', timeoutMs: LONG_POLL_TIMEOUT_MS, signal,
        })
        const nextCursor = idString(data.get_updates_buf)
        return { msgs: Array.isArray(data.msgs) ? data.msgs : [], cursor: nextCursor ?? '' }
      } catch (error) {
        // An empty long poll: the server held the request until the client
        // timeout. Keep polling with the same cursor.
        if (error instanceof IlinkError && error.code === 'timeout') return { msgs: [], cursor: '' }
        throw error
      }
    },

    async sendText({ baseUrl, token, toUserId, text, contextToken, signal, timeoutMs }) {
      const msg: Record<string, unknown> = {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: `dsh-imi-${randomUUID()}`,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text } }],
      }
      if (contextToken) msg.context_token = contextToken
      const data = await requestJson(fetchImpl, {
        method: 'POST', baseUrl, endpoint: 'ilink/bot/sendmessage',
        body: { msg, base_info: BASE_INFO }, token, auth: 'bot', timeoutMs, signal,
      })
      const messageId = idString(data.message_id)
      return messageId === null ? {} : { messageId }
    },
  }
}
