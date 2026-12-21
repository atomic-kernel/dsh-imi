// Slack Web API client over Node's global fetch.
//
// Every call is a POST to https://slack.com/api/<method> with the token in the
// Authorization header: JSON, or form-encoded for the method whose documented
// content type is x-www-form-urlencoded. Inbound file downloads and the byte
// upload of step ② go to files.slack.com behind a URL guard
// (docs/design/slack.md §11.4, §11.6). Failures are normalized to SlackApiError,
// whose message carries only the method name, HTTP status and Slack's error
// code: never the request headers, body, token or a ticketed file URL.

export const API_BASE_URL = 'https://slack.com/api/'
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
/** Used when a rate-limited response has no usable Retry-After header. */
export const DEFAULT_RETRY_AFTER_MS = 1_000
/** Bot Token Scopes the backend needs (docs/design/slack.md §3.2, §11.6). */
export const REQUIRED_BOT_SCOPES: readonly string[] = Object.freeze(['app_mentions:read', 'chat:write', 'im:history', 'files:read', 'files:write'])
/** Inbound downloads: the only host an url_private may point at (exact match) and the path it always has (research §9.3). */
export const FILE_HOST = 'files.slack.com'
export const FILE_PATH_PREFIX = '/files-pri/'
/** Step ② of an upload: the only host and path an upload_url may have (research §9.4). */
export const UPLOAD_HOST = 'files.slack.com'
export const UPLOAD_PATH_PREFIX = '/upload/'

export interface RequestOptions {
  signal?: AbortSignal
  /** Per-request timeout; defaults to DEFAULT_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number
}

export interface AuthTestResult {
  /** The bot user's id (U…); '' when Slack did not return it. */
  userId: string
  teamId: string
  /** Scopes from the x-oauth-scopes response header; empty when absent. */
  scopes: readonly string[]
}

export interface PostMessageParams extends RequestOptions {
  channel: string
  text: string
  /** Thread root ts; omit (or null) to post at the top level of the channel. */
  threadTs?: string | null
  mrkdwn: boolean
}

/** Step ① of an upload: files.getUploadURLExternal. */
export interface GetUploadUrlParams extends RequestOptions {
  filename: string
  length: number
}

/** Step ② of an upload: the file's raw bytes to the upload_url, with no Authorization header. */
export interface UploadBytesParams extends RequestOptions {
  uploadUrl: string
  body: ReadableStream<Uint8Array>
  /** Exact byte length of `body`; sent as an explicit Content-Length so nothing is chunked. */
  length: number
}

/** Step ③ of an upload: files.completeUploadExternal, which also creates the file share message. */
export interface CompleteUploadParams extends RequestOptions {
  fileId: string
  title: string
  channel: string
  threadTs?: string | null
}

export interface SlackApi {
  authTest(options?: RequestOptions): Promise<AuthTestResult>
  /** apps.connections.open: returns the temporary wss:// URL for a Socket Mode connection. */
  openConnection(options?: RequestOptions): Promise<string>
  postMessage(params: PostMessageParams): Promise<void>
  getUploadUrl(params: GetUploadUrlParams): Promise<{ uploadUrl: string; fileId: string }>
  /** Non-2xx throws SlackApiError; the response body is not read. */
  uploadBytes(params: UploadBytesParams): Promise<void>
  completeUpload(params: CompleteUploadParams): Promise<void>
  /** GET a file's url_private* with the bot token; `signal` covers the headers and the whole body, which the caller consumes. */
  openDownload(url: string, signal: AbortSignal): Promise<Response>
}

/**
 * A failed Web API call.
 *
 * - `status`: HTTP status; absent for network errors, timeouts, aborts and
 *   responses that are not JSON.
 * - `code`: 'network' | 'timeout' | 'aborted' | 'invalid_response' |
 *   'invalid_socket_url', 'unsafe_file_url' / 'unsafe_upload_url' (the URL
 *   guard refused before any request), 'upload_failed' (step ② answered
 *   non-2xx), or Slack's `error` string.
 * - `retryAfterMs`: only on a rate limit (HTTP 429 or `ratelimited`).
 */
export class SlackApiError extends Error {
  readonly status: number | undefined
  readonly code: string
  readonly retryAfterMs: number | undefined

  constructor(code: string, message: string, options: { status?: number; retryAfterMs?: number; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SlackApiError'
    this.code = code
    this.status = options.status
    this.retryAfterMs = options.retryAfterMs
  }
}

export interface SlackApiDeps {
  botToken: string
  appToken: string
  fetchImpl?: typeof fetch
  defaultTimeoutMs?: number
}

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The URL guard for files.slack.com (research §9.3): https, no userinfo, the
 * default port, the exact host and the expected path prefix. Anything else
 * throws before a request is made, so the token never travels elsewhere and
 * the message never carries the (ticketed) URL.
 */
function guardedFileUrl(raw: string, host: string, pathPrefix: string, code: 'unsafe_file_url' | 'unsafe_upload_url', label: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new SlackApiError(code, `slack ${label} url is not a valid url`)
  }
  const safe = url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === ''
    && url.hostname === host && url.pathname.startsWith(pathPrefix)
  if (!safe) throw new SlackApiError(code, `slack ${label} url is not under https://${host}${pathPrefix}`)
  return url
}

function oauthScopes(response: Response): readonly string[] {
  const header = response.headers.get('x-oauth-scopes')
  if (header === null) return Object.freeze([])
  return Object.freeze(header.split(',').map((scope) => scope.trim()).filter((scope) => scope !== ''))
}

/** Tell an abort by the caller from a local timeout, and both from a network error. */
function transportFailure(
  method: string,
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  cause: unknown,
  status: number | undefined,
): SlackApiError {
  if (callerSignal?.aborted === true) {
    return new SlackApiError('aborted', `slack ${method} request aborted`, { cause })
  }
  if (timeoutSignal.aborted) {
    return new SlackApiError('timeout', `slack ${method} request timed out`, { cause })
  }
  if (status === undefined) {
    return new SlackApiError('network', `slack ${method} network request failed`, { cause })
  }
  return new SlackApiError('invalid_response', `slack ${method} returned invalid JSON (HTTP ${status})`, { status, cause })
}

/** HTTP 429 is a rate limit even when the body is empty or not JSON. */
function rateLimited(method: string, response: Response): SlackApiError {
  const header = response.headers.get('retry-after')
  const text = header === null ? '' : header.trim()
  const seconds = text === '' ? Number.NaN : Number(text)
  const retryAfterMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : DEFAULT_RETRY_AFTER_MS
  return new SlackApiError('ratelimited', `slack ${method} rate limited`, {
    status: response.status,
    retryAfterMs,
  })
}

interface CallOptions extends RequestOptions {
  method: string
  token: string
  body: Record<string, unknown>
  /** 'form' sends the body as x-www-form-urlencoded (files.getUploadURLExternal, research §9.4). */
  encoding?: 'json' | 'form'
}

export function createSlackApi(deps: SlackApiDeps): SlackApi {
  const botToken = deps.botToken
  const appToken = deps.appToken
  const fetchImpl = deps.fetchImpl ?? fetch
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  async function call<T extends Record<string, unknown>>(options: CallOptions): Promise<{ body: T; response: Response }> {
    const method = options.method
    const form = options.encoding === 'form'
    const timeout = AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    if (signal.aborted) {
      throw new SlackApiError('aborted', `slack ${method} request aborted`)
    }

    let response: Response
    try {
      response = await fetchImpl(new URL(method, API_BASE_URL), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.token}`,
          'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8',
        },
        // Form bodies are built with string values only (see getUploadUrl).
        body: form ? new URLSearchParams(options.body as Record<string, string>).toString() : JSON.stringify(options.body),
        redirect: 'error',
        signal,
      })
    } catch (cause) {
      throw transportFailure(method, options.signal, timeout, cause, undefined)
    }

    const status = response.status
    if (status === 429) throw rateLimited(method, response)

    let payload: unknown
    try {
      payload = await response.json()
    } catch (cause) {
      throw transportFailure(method, options.signal, timeout, cause, status)
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new SlackApiError('invalid_response', `slack ${method} returned an invalid payload (HTTP ${status})`, { status })
    }
    const body = payload as T
    const record = body as Record<string, unknown>
    if (response.ok && record.ok === true) return { body, response }

    const code = typeof record.error === 'string' && record.error !== ''
      ? record.error
      : 'unknown_error'
    if (code === 'ratelimited' || code === 'rate_limited') throw rateLimited(method, response)
    throw new SlackApiError(code, `slack ${method} failed (HTTP ${status}): ${code}`, { status })
  }

  return Object.freeze({
    async authTest(options: RequestOptions = {}): Promise<AuthTestResult> {
      const { body, response } = await call<Record<string, unknown>>({ ...options, method: 'auth.test', token: botToken, body: {} })
      return {
        userId: nonEmptyString(body.user_id),
        teamId: nonEmptyString(body.team_id),
        scopes: oauthScopes(response),
      }
    },

    async openConnection(options: RequestOptions = {}): Promise<string> {
      const { body } = await call<Record<string, unknown>>({
        ...options,
        method: 'apps.connections.open',
        token: appToken,
        body: {},
      })
      const url = nonEmptyString(body.url)
      if (!url.startsWith('wss://')) {
        throw new SlackApiError('invalid_socket_url', 'slack apps.connections.open returned no wss url')
      }
      return url
    },

    async postMessage(params: PostMessageParams): Promise<void> {
      const { channel, text, threadTs, mrkdwn, signal, timeoutMs } = params
      await call<Record<string, unknown>>({
        method: 'chat.postMessage',
        token: botToken,
        signal,
        timeoutMs,
        body: {
          channel,
          text,
          mrkdwn,
          unfurl_links: false,
          unfurl_media: false,
          ...(threadTs ? { thread_ts: threadTs } : {}),
        },
      })
    },

    async getUploadUrl({ filename, length, signal, timeoutMs }: GetUploadUrlParams): Promise<{ uploadUrl: string; fileId: string }> {
      const { body } = await call<Record<string, unknown>>({
        method: 'files.getUploadURLExternal',
        token: botToken,
        signal,
        timeoutMs,
        encoding: 'form',
        body: { filename, length: String(length) },
      })
      const uploadUrl = nonEmptyString(body.upload_url)
      const fileId = nonEmptyString(body.file_id)
      if (uploadUrl === '' || fileId === '') {
        throw new SlackApiError('invalid_response', 'slack files.getUploadURLExternal returned no upload url or file id')
      }
      return { uploadUrl, fileId }
    },

    async uploadBytes({ uploadUrl, body, length, signal: callerSignal, timeoutMs }: UploadBytesParams): Promise<void> {
      const url = guardedFileUrl(uploadUrl, UPLOAD_HOST, UPLOAD_PATH_PREFIX, 'unsafe_upload_url', 'upload')
      const timeout = AbortSignal.timeout(timeoutMs ?? defaultTimeoutMs)
      const signal = callerSignal === undefined ? timeout : AbortSignal.any([callerSignal, timeout])
      if (signal.aborted) throw new SlackApiError('aborted', 'slack upload request aborted')

      let response: Response
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          // The upload_url is the credential: no Authorization header (research §9.4).
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(length) },
          body,
          duplex: 'half',
          redirect: 'error',
          signal,
        })
      } catch (cause) {
        throw transportFailure('upload', callerSignal, timeout, cause, undefined)
      }
      // Only the status matters; the body is a short text such as "OK - 12".
      await response.body?.cancel().catch(() => {})
      if (response.status === 429) throw rateLimited('upload', response)
      if (!response.ok) {
        throw new SlackApiError('upload_failed', `slack upload failed (HTTP ${response.status}${response.status === 413 ? ': too large' : ''})`, {
          status: response.status,
        })
      }
    },

    async completeUpload({ fileId, title, channel, threadTs, signal, timeoutMs }: CompleteUploadParams): Promise<void> {
      const { body } = await call<Record<string, unknown>>({
        method: 'files.completeUploadExternal',
        token: botToken,
        signal,
        timeoutMs,
        // No initial_comment: the file is shared as a message of its own (docs/design/slack.md §11.6).
        body: {
          files: [{ id: fileId, title }],
          channel_id: channel,
          ...(threadTs ? { thread_ts: threadTs } : {}),
        },
      })
      // Slack confirms the file it completed; anything else is not a success.
      const files = body.files
      if (!Array.isArray(files) || !files.some((file) => isRecord(file) && file.id === fileId)) {
        throw new SlackApiError('invalid_response', 'slack files.completeUploadExternal did not confirm the uploaded file')
      }
    },

    async openDownload(rawUrl: string, signal: AbortSignal): Promise<Response> {
      const url = guardedFileUrl(rawUrl, FILE_HOST, FILE_PATH_PREFIX, 'unsafe_file_url', 'download')
      if (signal.aborted) throw new SlackApiError('aborted', 'slack download request aborted')
      try {
        return await fetchImpl(url, { method: 'GET', headers: { Authorization: `Bearer ${botToken}` }, redirect: 'error', signal })
      } catch (cause) {
        // The one signal carries stop() and the per-media timeout; the abort reason tells them apart.
        if (signal.aborted) {
          const code = (signal.reason as { name?: unknown } | undefined)?.name === 'TimeoutError' ? 'timeout' : 'aborted'
          throw new SlackApiError(code, `slack download request ${code === 'timeout' ? 'timed out' : 'aborted'}`, { cause })
        }
        // Also the login-page redirect Slack answers without files:read (redirect: 'error').
        throw new SlackApiError('network', 'slack download network request failed', { cause })
      }
    },
  })
}
