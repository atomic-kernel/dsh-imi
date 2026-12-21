// Telegram Bot API client over HTTPS using Node's built-in fetch
// (docs/design/telegram.md §2, §4.2, §11.6).
//
// Net-only module: request shape, timeouts, aborts and error normalization.
// It has no logging and no state. The token sits in the request URL, so no
// error message ever carries the URL, the request body or the token itself.

import { multipartBody, type UploadFile } from '../../shared/src/multipart.js'

export type { UploadFile } from '../../shared/src/multipart.js'

/** Request timeouts (docs/design/telegram.md §5.3, §11.2). */
const SHORT_TIMEOUT_MS = 10_000
const SEND_TIMEOUT_MS = 15_000
const MEDIA_TIMEOUT_MS = 60_000
const DOWNLOAD_TIMEOUT_MS = 60_000
const LONG_POLL_MARGIN_MS = 10_000
const API_ROOT = 'https://api.telegram.org/'
const DESCRIPTION_MAX = 200

/** Failure of one Bot API call; `message` is safe to log. */
export class BotApiError extends Error {
  /** Bot API `error_code`, else the HTTP status; absent for network failures. */
  readonly status?: number
  /** Seconds to wait before repeating the request; present on flood control (429) only. */
  readonly retryAfter?: number

  constructor(message: string, options: { status?: number; retryAfter?: number; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? {} : { cause: options.cause })
    this.name = 'BotApiError'
    if (options.status !== undefined) this.status = options.status
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter
  }
}

// Wire types: only the fields this backend reads.

export interface TelegramUser {
  id: number
  is_bot: boolean
  username?: string
  first_name?: string
}

export interface TelegramEntity {
  type: string
  offset: number
  length: number
  user?: TelegramUser
}

export interface TelegramPhotoSize {
  file_id: string
  file_unique_id?: string
  width?: number
  height?: number
  file_size?: number
}

export interface TelegramDocument {
  file_id: string
  file_unique_id?: string
  file_name?: string
  mime_type?: string
  file_size?: number
}

export interface TelegramFile {
  file_id: string
  file_size?: number
  file_path?: string
}

/** The media-bearing fields of a message; shared by Message and ExternalReplyInfo. */
export interface TelegramMediaHost {
  text?: string
  caption?: string
  photo?: TelegramPhotoSize[]
  document?: TelegramDocument
  /** Presence alone matters: an animation also sets `document`, and is not an input. */
  animation?: unknown
}

export interface TelegramMessage extends TelegramMediaHost {
  message_id: number
  date?: number
  from?: TelegramUser
  sender_chat?: unknown
  chat: { id: number; type: string }
  entities?: TelegramEntity[]
  caption_entities?: TelegramEntity[]
  is_topic_message?: boolean
  message_thread_id?: number
  media_group_id?: string
  reply_to_message?: TelegramMessage
  external_reply?: TelegramMediaHost
  quote?: { text?: string }
}

export interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
}

/** One media upload: the file is streamed from `file.open()` on every attempt. */
export interface MediaRequest {
  chatId: number
  file: UploadFile
  caption?: string
  messageThreadId?: number | null
  replyToMessageId?: number | null
  signal?: AbortSignal
  /** Upper bound for this request; never longer than the client's own limit. */
  timeoutMs?: number
}

export interface BotApi {
  getMe(): Promise<TelegramUser>
  getUpdates(options: { offset?: number; timeout: number; signal?: AbortSignal }): Promise<TelegramUpdate[]>
  sendMessage(options: {
    chatId: number
    text: string
    messageThreadId?: number | null
    replyToMessageId?: number | null
    signal?: AbortSignal
    /** Upper bound for this request; never longer than the client's own limit. */
    timeoutMs?: number
  }): Promise<TelegramMessage>
  getFile(options: { fileId: string; signal?: AbortSignal }): Promise<TelegramFile>
  /** GET the file endpoint; resolves to the raw body stream, so the timeout covers the whole download. */
  downloadFile(options: { filePath: string; signal?: AbortSignal; timeoutMs?: number }): Promise<AsyncIterable<Uint8Array>>
  sendPhoto(options: MediaRequest): Promise<TelegramMessage>
  sendDocument(options: MediaRequest): Promise<TelegramMessage>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function abortedError(method: string): BotApiError {
  return new BotApiError(`telegram ${method} request aborted`)
}

function errorCodeOf(body: unknown): number | undefined {
  const code = isRecord(body) ? body.error_code : undefined
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined
}

function descriptionOf(body: unknown): string {
  const description = isRecord(body) ? body.description : undefined
  return typeof description === 'string' ? description.slice(0, DESCRIPTION_MAX) : ''
}

/**
 * Build the Bot API client.
 *
 * @param options.token - Bot Token; it must not contain characters that would
 *   change the meaning of the URL path.
 * @param options.fetchImpl - test seam; defaults to the global fetch.
 */
export function createBotApi({ token, fetchImpl = fetch }: { token: string; fetchImpl?: typeof fetch }): BotApi {
  if (typeof token !== 'string' || token === '' || /[\s/?#]/.test(token)) {
    throw new TypeError('createBotApi: token must be a URL-safe non-empty string')
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('createBotApi: fetchImpl must be a function')

  /** Every platform description is scrubbed of the token before it can reach a log. */
  function safe(text: string): string {
    return text.split(token).join('***')
  }

  /** A file_path from getFile goes into the URL path: refuse anything that would change the URL's structure, encode the rest. */
  function encodePath(filePath: string): string {
    const segments = filePath.split('/')
    if (/[\\?#]/.test(filePath) || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new BotApiError('telegram getFile returned an unusable file_path')
    }
    return segments.map(encodeURIComponent).join('/')
  }

  async function sendRequest(
    method: string,
    url: URL,
    init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: RequestInit['body']; duplex?: 'half' },
    options: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<Response> {
    if (options.signal?.aborted) throw abortedError(method)
    const expiry = AbortSignal.timeout(options.timeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, expiry]) : expiry
    try {
      // Relative to API_ROOT, so the token (it contains a colon) is never read as a URL scheme.
      return await fetchImpl(url, { ...init, redirect: 'error', signal })
    } catch (error) {
      if (options.signal?.aborted) throw abortedError(method)
      if (expiry.aborted) throw new BotApiError(`telegram ${method} request timed out`, { cause: error })
      throw new BotApiError(`telegram ${method} network request failed`, { cause: error })
    }
  }

  /** Read the Bot API envelope: `ok` with `result`, or an error carrying status / retry_after / description. */
  async function readResult<T>(method: string, response: Response, options: { signal?: AbortSignal }): Promise<T> {
    let body: unknown
    try {
      body = await response.json()
    } catch (error) {
      if (options.signal?.aborted) throw abortedError(method)
      throw new BotApiError(`telegram ${method} returned invalid JSON`, { status: response.status, cause: error })
    }

    if (response.ok && isRecord(body) && body.ok === true) return body.result as T
    const status = errorCodeOf(body) ?? response.status
    const retryAfter = isRecord(body) && isRecord(body.parameters) ? body.parameters.retry_after : undefined
    const description = descriptionOf(body)
    throw new BotApiError(
      safe(`telegram ${method} failed (HTTP ${status})${description ? `: ${description}` : ''}`),
      { status, retryAfter: typeof retryAfter === 'number' && Number.isInteger(retryAfter) ? retryAfter : undefined },
    )
  }

  function call<T>(method: string, payload: object, options: { signal?: AbortSignal; timeoutMs: number }): Promise<T> {
    // "./" keeps the token from being read as a URL scheme (it contains a colon).
    const url = new URL(`./bot${token}/${method}`, API_ROOT)
    return sendRequest(method, url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }, options)
      .then((response) => readResult<T>(method, response, options))
  }

  /** Upload one file as multipart/form-data; the body is rebuilt (and the file reopened) on every call. */
  function sendMedia(method: 'sendPhoto' | 'sendDocument', field: 'photo' | 'document', o: MediaRequest): Promise<TelegramMessage> {
    if (!Number.isSafeInteger(o.chatId)) throw new TypeError(`${method}: chatId must be an integer`)
    const fields: Array<[string, string]> = [['chat_id', String(o.chatId)]]
    if (o.caption) fields.push(['caption', o.caption])
    if (o.messageThreadId != null) fields.push(['message_thread_id', String(o.messageThreadId)])
    if (o.replyToMessageId != null) {
      fields.push(['reply_parameters', JSON.stringify({ message_id: o.replyToMessageId, allow_sending_without_reply: true })])
    }
    const { body, contentType, length } = multipartBody(fields, { field, ...o.file })
    const options = { signal: o.signal, timeoutMs: Math.min(o.timeoutMs ?? MEDIA_TIMEOUT_MS, MEDIA_TIMEOUT_MS) }
    return sendRequest(method, new URL(`./bot${token}/${method}`, API_ROOT), {
      method: 'POST',
      headers: { 'content-type': contentType, 'content-length': String(length) },
      body,
      duplex: 'half',
    }, options).then((response) => readResult<TelegramMessage>(method, response, options))
  }

  return Object.freeze({
    getMe: () => call<TelegramUser>('getMe', {}, { timeoutMs: SHORT_TIMEOUT_MS }),

    async getUpdates({ offset, timeout, signal }: { offset?: number; timeout: number; signal?: AbortSignal }): Promise<TelegramUpdate[]> {
      // A long poll holds the connection open for `timeout` seconds; give it a margin on top.
      const timeoutMs = timeout > 0 ? timeout * 1000 + LONG_POLL_MARGIN_MS : SHORT_TIMEOUT_MS
      const updates = await call<unknown>('getUpdates', {
        ...(offset !== undefined ? { offset } : {}),
        timeout,
        limit: 100,
        allowed_updates: ['message'],
      }, { signal, timeoutMs })
      if (!Array.isArray(updates)) throw new BotApiError('telegram getUpdates returned an invalid list')
      return updates as TelegramUpdate[]
    },

    sendMessage({ chatId, text, messageThreadId = null, replyToMessageId = null, signal, timeoutMs }: {
      chatId: number
      text: string
      messageThreadId?: number | null
      replyToMessageId?: number | null
      signal?: AbortSignal
      timeoutMs?: number
    }) {
      if (!Number.isSafeInteger(chatId)) throw new TypeError('sendMessage: chatId must be an integer')
      if (typeof text !== 'string' || text === '') throw new TypeError('sendMessage: text must be a non-empty string')
      return call<TelegramMessage>('sendMessage', {
        chat_id: chatId,
        text,
        link_preview_options: { is_disabled: true },
        ...(messageThreadId !== null ? { message_thread_id: messageThreadId } : {}),
        ...(replyToMessageId !== null
          ? { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } }
          : {}),
      }, { signal, timeoutMs: Math.min(timeoutMs ?? SEND_TIMEOUT_MS, SEND_TIMEOUT_MS) })
    },

    getFile({ fileId, signal }: { fileId: string; signal?: AbortSignal }) {
      return call<TelegramFile>('getFile', { file_id: fileId }, { signal, timeoutMs: SHORT_TIMEOUT_MS })
    },

    async downloadFile({ filePath, signal, timeoutMs = DOWNLOAD_TIMEOUT_MS }: { filePath: string; signal?: AbortSignal; timeoutMs?: number }) {
      // The file endpoint answers with raw bytes, not the Bot API envelope: only the HTTP status is checked.
      const response = await sendRequest('file download', new URL(`./file/bot${token}/${encodePath(filePath)}`, API_ROOT), { method: 'GET', headers: {} }, { signal, timeoutMs })
      if (!response.ok) {
        await response.body?.cancel()
        throw new BotApiError(safe(`telegram file download failed (HTTP ${response.status})`), { status: response.status })
      }
      if (response.body === null) throw new BotApiError('telegram file download returned no body')
      return response.body
    },

    sendPhoto: (o: MediaRequest) => sendMedia('sendPhoto', 'photo', o),
    sendDocument: (o: MediaRequest) => sendMedia('sendDocument', 'document', o),
  })
}
