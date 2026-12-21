// iLink HTTP client: the WeChat bot API over HTTPS JSON, with Node's built-in
// fetch. No SDK. Shared by the backend (polling, sending, notifications) and
// the login script (QR code).
//
// Failures are normalized to IlinkError; its message carries only the
// operation and an error code, never a URL query, request body, bot_token or
// context_token.

import { randomBytes, randomUUID } from 'node:crypto'
import { aesEcbPaddedSize } from './crypto.js'
import { CDN_BASE_URL, idString, isRecord, trustedCdnUrl } from './text.js'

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

/** The CDN reference an outbound media item carries (research §9.3). */
export interface SentMediaRef {
  encrypt_query_param: string
  /** `base64(hex(key))`: the encoding both reference implementations send. */
  aes_key: string
  encrypt_type: 1
}

/** One outbound media item: a media `sendmessage` carries exactly one of these (design §13.6). */
export type MediaItem =
  | { type: 2; image_item: { media: SentMediaRef; mid_size: number } }
  | { type: 4; file_item: { media: SentMediaRef; file_name: string; len: string } }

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
  /** `getuploadurl`: step 1 of an upload, the CDN address to POST the ciphertext to (design §13.6). */
  getUploadUrl(options: {
    baseUrl: string
    token: string
    toUserId: string
    mediaType: 1 | 3
    /** Plaintext size in bytes. */
    rawSize: number
    /** Hex MD5 of the plaintext. */
    rawFileMd5: string
    /** The 128-bit key the ciphertext is encrypted with. */
    aesKey: Uint8Array
    fileKey: string
    signal: AbortSignal
    timeoutMs: number
  }): Promise<{ uploadUrl: URL }>
  /** Step 2: POST the ciphertext to the CDN. The response header `x-encrypted-param` is the item's `encrypt_query_param`. */
  uploadCdn(options: { url: URL; bytes: Uint8Array; signal: AbortSignal; timeoutMs: number }): Promise<{ downloadParam: string }>
  /** Step 3: `sendmessage` with exactly one media item. */
  sendMedia(options: {
    baseUrl: string
    token: string
    toUserId: string
    item: MediaItem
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

interface FetchOptions {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string | Uint8Array
  timeoutMs: number
  signal?: AbortSignal
}

/**
 * One request with a single deadline that covers the headers and the body:
 * the timer and the caller's `signal` both abort it. Only `https` on a weixin
 * host is ever called (the CDN is one); a redirect is an error. Failures are
 * normalized to IlinkError; `read` consumes the body and may throw its own.
 */
async function fetchBounded<T>(
  fetchImpl: typeof fetch,
  url: URL,
  options: FetchOptions,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  if (url.protocol !== 'https:' || !isTrustedWeixinHost(url.hostname)) {
    throw new IlinkError('invalid', 'refusing to call an untrusted endpoint')
  }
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
    const response = await fetchImpl(url, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      redirect: 'error',
      signal: controller.signal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new IlinkError('http', `HTTP ${response.status}`, { status: response.status })
    }
    return await read(response)
  } catch (cause) {
    if (cause instanceof IlinkError && cause.code === 'http') throw cause
    // An abort or a timeout also breaks a body read in progress: report it as such, not as the parse error it caused.
    if (options.signal?.aborted) throw abortedError(cause)
    if (timedOut) throw new IlinkError('timeout', 'request timed out', { cause })
    if (cause instanceof IlinkError) throw cause
    throw new IlinkError('network', 'network request failed', { cause })
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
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

/**
 * A JSON request to the iLink API: the body must be a JSON object whose
 * `ret` / `errcode` is zero (or absent).
 */
async function requestJson(fetchImpl: typeof fetch, options: RequestOptions): Promise<Record<string, unknown>> {
  const url = new URL(options.endpoint, normalizeBaseUrl(options.baseUrl))
  const headers = baseHeaders(options.auth, options.body !== undefined, options.token)
  return fetchBounded(fetchImpl, url, {
    method: options.method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  }, async (response) => {
    let data: unknown
    try {
      data = await response.json()
    } catch (cause) {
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
  })
}

/**
 * Step 2 of an upload: the ciphertext as a bare POST to the CDN address, with
 * no bot credentials (the authorization is in the URL). Success is a 2xx with a
 * non-empty `x-encrypted-param` header; everything else is an IlinkError without
 * the URL or its query (research §9.3).
 */
async function postOctets(fetchImpl: typeof fetch, url: URL, options: { bytes: Uint8Array; signal: AbortSignal; timeoutMs: number }): Promise<string> {
  return fetchBounded(fetchImpl, url, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(options.bytes.length) },
    body: options.bytes,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  }, async (response) => {
    const param = response.headers.get('x-encrypted-param') ?? ''
    await response.body?.cancel().catch(() => {})
    if (param === '') throw new IlinkError('invalid', 'upload response has no x-encrypted-param', { status: response.status })
    return param
  })
}

/** One `sendmessage` with these items; the platform message id when the response has one. */
async function sendItems(fetchImpl: typeof fetch, options: {
  baseUrl: string
  token: string
  toUserId: string
  items: readonly unknown[]
  contextToken?: string
  signal: AbortSignal
  timeoutMs: number
}): Promise<string | null> {
  const msg: Record<string, unknown> = {
    from_user_id: '',
    to_user_id: options.toUserId,
    client_id: `dsh-imi-${randomUUID()}`,
    message_type: 2,
    message_state: 2,
    item_list: options.items,
  }
  if (options.contextToken) msg.context_token = options.contextToken
  const data = await requestJson(fetchImpl, {
    method: 'POST', baseUrl: options.baseUrl, endpoint: 'ilink/bot/sendmessage',
    body: { msg, base_info: BASE_INFO }, token: options.token, auth: 'bot', timeoutMs: options.timeoutMs, signal: options.signal,
  })
  return idString(data.message_id)
}

/**
 * The upload address: the platform's `upload_full_url` when it gave a trusted one, else the CDN
 * address built from `upload_param` (research §9.3). Anything else is `invalid`.
 */
function uploadAddressOf(data: Record<string, unknown>, fileKey: string): URL {
  const untrusted = (): IlinkError => new IlinkError('invalid', 'untrusted upload url')
  const full = idString(data.upload_full_url)
  if (full !== null) {
    const url = trustedCdnUrl(full, 'upload')
    if (url === null) throw untrusted()
    return url
  }
  const param = idString(data.upload_param)
  if (param === null) throw new IlinkError('invalid', 'no upload url in the response')
  const built = trustedCdnUrl(`${CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(param)}&filekey=${encodeURIComponent(fileKey)}`, 'upload')
  if (built === null) throw untrusted()
  return built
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
      const messageId = await sendItems(fetchImpl, { baseUrl, token, toUserId, items: [{ type: 1, text_item: { text } }], contextToken, signal, timeoutMs })
      return messageId === null ? {} : { messageId }
    },

    async getUploadUrl({ baseUrl, token, toUserId, mediaType, rawSize, rawFileMd5, aesKey, fileKey, signal, timeoutMs }) {
      const data = await requestJson(fetchImpl, {
        method: 'POST', baseUrl, endpoint: 'ilink/bot/getuploadurl',
        body: {
          filekey: fileKey,
          media_type: mediaType,
          to_user_id: toUserId,
          rawsize: rawSize,
          rawfilemd5: rawFileMd5,
          filesize: aesEcbPaddedSize(rawSize),
          no_need_thumb: true,
          aeskey: Buffer.from(aesKey).toString('hex'),
          base_info: BASE_INFO,
        },
        token, auth: 'bot', timeoutMs, signal,
      })
      return { uploadUrl: uploadAddressOf(data, fileKey) }
    },

    async uploadCdn({ url, bytes, signal, timeoutMs }) {
      if (trustedCdnUrl(url.toString(), 'upload') === null) throw new IlinkError('invalid', 'untrusted upload url')
      return { downloadParam: await postOctets(fetchImpl, url, { bytes, signal, timeoutMs }) }
    },

    async sendMedia({ baseUrl, token, toUserId, item, contextToken, signal, timeoutMs }) {
      const messageId = await sendItems(fetchImpl, { baseUrl, token, toUserId, items: [item], contextToken, signal, timeoutMs })
      return messageId === null ? {} : { messageId }
    },
  }
}
