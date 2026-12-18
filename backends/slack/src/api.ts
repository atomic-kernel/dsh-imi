// Slack Web API client over Node's global fetch.
//
// Every call is a JSON POST to https://slack.com/api/<method> with the token in
// the Authorization header. Failures are normalized to SlackApiError, whose
// message carries only the method name, HTTP status and Slack's error code:
// never the request headers, body, or token.

export const API_BASE_URL = 'https://slack.com/api/'
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
/** Used when a rate-limited response has no usable Retry-After header. */
export const DEFAULT_RETRY_AFTER_MS = 1_000
/** Bot Token Scopes the backend needs (docs/design/slack.md §3.2). */
export const REQUIRED_BOT_SCOPES: readonly string[] = Object.freeze(['app_mentions:read', 'chat:write', 'im:history'])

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

export interface SlackApi {
  authTest(options?: RequestOptions): Promise<AuthTestResult>
  /** apps.connections.open: returns the temporary wss:// URL for a Socket Mode connection. */
  openConnection(options?: RequestOptions): Promise<string>
  postMessage(params: PostMessageParams): Promise<void>
}

/**
 * A failed Web API call.
 *
 * - `status`: HTTP status; absent for network errors, timeouts, aborts and
 *   responses that are not JSON.
 * - `code`: 'network' | 'timeout' | 'aborted' | 'invalid_response' |
 *   'invalid_socket_url', or Slack's `error` string.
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
}

export function createSlackApi(deps: SlackApiDeps): SlackApi {
  const botToken = deps.botToken
  const appToken = deps.appToken
  const fetchImpl = deps.fetchImpl ?? fetch
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  async function call<T extends Record<string, unknown>>(options: CallOptions): Promise<{ body: T; response: Response }> {
    const method = options.method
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
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(options.body),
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
  })
}
