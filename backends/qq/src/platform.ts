// Everything the backend knows about the QQ Open Platform: the API base, the
// intent mask, platform error codes, the credential pre-check and the lazy
// construction of the official SDK client (design §3.1).
//
// This is the only file that refers to the SDK, and only inside a function
// body: the compiled module must load without the SDK being installed.

import type { QQBotOptions } from '@tencent-connect/qqbot-nodejs'

/** Prefix of every log line the backend writes through `context.logger`. */
export const TAG = '[dsh-imi:backend:qq]'

/** REST and token host. Official since 2026-08-10 (research [S43][S28]). */
export const API_BASE = 'https://api.bot.qq.com'
/** `GROUP_AND_C2C_EVENT` only (research [S38]). The SDK's default mask also subscribes to guild events that need an application. */
export const INTENTS = 1 << 25
/** Platform codes meaning the answered `msg_id` can no longer be used: passive window or budget spent, `msg_id` expired (research [S31][S32]). */
export const ANCHOR_REJECTED_CODES: ReadonlySet<number> = new Set([40034128, 40034005, 304103])
/** Treated as "this bot may not send Markdown". Not in the official code table; the SDK guide and dsh-im use it as that signal (research [S47][S24]). */
export const MARKDOWN_REJECTED_CODE = 40034090
/** Hard limit of every upload type (research [S50]). Larger parts are replaced by a placeholder without a request. */
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024

const TOKEN_PATH = '/app/getAppAccessToken'
/** Same limit the SDK applies when it fetches a token. */
export const TOKEN_TIMEOUT_MS = 10_000

/** The slice of `context.logger` the backend uses. */
export interface QqLogger {
  info(message: string): void
  warn(message: string): void
}

export type QqScope = 'c2c' | 'group'

/** Outbound peer. `msgId` present makes the message a passive reply to that inbound message. */
export interface QqTarget {
  scope: QqScope
  targetId: string
  msgId?: string
}

export type QqBotEvent = 'ready' | 'resumed' | 'disconnected' | 'error' | 'message'

/**
 * The capabilities the runtime needs from the SDK client. `createQqBot` wraps the
 * real `QQBot` into this shape; tests provide a fake.
 */
export interface QqBot {
  on(event: QqBotEvent, handler: (...args: never[]) => void): unknown
  start(signal?: AbortSignal): Promise<void>
  stop(): void
  sendText(target: QqTarget, content: string): Promise<unknown>
  sendMarkdown(target: QqTarget, content: string): Promise<unknown>
  /**
   * Uploads a local file and returns its `file_info`. The SDK routes by size: under 5 MB the whole file
   * is read and sent as base64 (the platform's binary-upload limit, research [S51]), 5 MB and above go
   * up in chunks and never sit in memory whole (research [S56]). `target` only supplies scope and
   * targetId; `onProgress` runs after every chunk and stops the remaining ones when it throws.
   */
  uploadMedia(target: QqTarget, fileType: 1 | 4, localPath: string, fileName?: string, onProgress?: () => void): Promise<{ fileInfo: string; ttl: number }>
  /** Sends one `msg_type: 7` media message; `target.msgId` present makes it a passive reply. */
  sendMedia(target: QqTarget, fileInfo: string): Promise<unknown>
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The platform's business code of an SDK `ApiError`, when it carried one. */
export function bizCodeOf(error: unknown): number | undefined {
  const code = (error as { bizCode?: unknown } | null | undefined)?.bizCode
  return typeof code === 'number' ? code : undefined
}

function platformCodeOf(record: Record<string, unknown>): number | undefined {
  const code = record.code ?? record.err_code
  if (typeof code === 'number') return code
  if (typeof code === 'string' && code.trim() !== '' && Number.isFinite(Number(code))) return Number(code)
  return undefined
}

/**
 * Fail fast on credentials the platform rejects, but let network trouble
 * through: the SDK keeps retrying in the background (design §3.1).
 *
 * - `access_token` in a JSON body: pass.
 * - JSON body carrying a platform code (`code` / `err_code`), or HTTP 4xx other than 429: throw.
 * - Anything else (network error, timeout, non-JSON, 429, 5xx): warn and pass.
 */
export async function verifyCredentials(
  appId: string,
  appSecret: string,
  log: QqLogger,
  fetchImpl: FetchLike = fetch,
  timeoutMs: number = TOKEN_TIMEOUT_MS,
): Promise<void> {
  let response: Response
  try {
    response = await fetchImpl(`${API_BASE}${TOKEN_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId, clientSecret: appSecret }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    log.warn(`${TAG} 暂时无法连接 QQ 开放平台（${API_BASE}），将在后台继续尝试`)
    return
  }

  if (response.status >= 400 && response.status < 500 && response.status !== 429) {
    throw new Error(`dsh-imi qq: 凭据预检失败：QQ 开放平台 token 接口返回 HTTP ${response.status}`)
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    log.warn(`${TAG} 暂时无法连接 QQ 开放平台（响应不是 JSON，HTTP ${response.status}），将在后台继续尝试`)
    return
  }

  const record = (body ?? null) as Record<string, unknown> | null
  if (record && typeof record.access_token === 'string' && record.access_token !== '') return

  if (record) {
    const code = platformCodeOf(record)
    if (code !== undefined) {
      const message = typeof record.message === 'string' && record.message !== '' ? `：${record.message}` : ''
      throw new Error(`dsh-imi qq: QQ 凭据无效或机器人不可用（code ${code}）${message}`)
    }
  }
  log.warn(`${TAG} 暂时无法连接 QQ 开放平台（token 接口没有返回 access_token，HTTP ${response.status}），将在后台继续尝试`)
}

/**
 * The slice of the SDK client `createQqBot` adapts. The real `QQBot` satisfies it
 * structurally (method parameters compare bivariantly, so `ReplyTarget` and our
 * `QqTarget` agree); it is spelled out here so the test fake need not imitate the
 * whole SDK class.
 */
interface SdkBot {
  on: QqBot['on']
  start: QqBot['start']
  stop: QqBot['stop']
  sendText: QqBot['sendText']
  sendMarkdown: QqBot['sendMarkdown']
  uploadMedia(opts: {
    target: QqTarget
    fileType: number
    localPath: string
    fileName?: string
    srvSendMsg: boolean
    onProgress?: () => void
  }): Promise<{ file_info: string; ttl: number }>
  mediaApi: { sendMediaMessage(scope: QqScope, targetId: string, fileInfo: string, creds: unknown, opts: { msgId?: string }): Promise<unknown> }
  getCredentials(): unknown
}

type SdkModule = { QQBot: new (options: QQBotOptions) => SdkBot }
type LoadSdk = () => Promise<SdkModule>

const loadDefaultSdk: LoadSdk = () => import('@tencent-connect/qqbot-nodejs')

/** Forward the SDK's warnings to the host logger; its info/debug stream (one line per REST response, request bodies) is dropped. */
function sdkLogger(log: QqLogger): QQBotOptions['logger'] {
  const forward = (message: string): void => log.warn(`${TAG} sdk: ${message}`)
  return { info: () => {}, debug: () => {}, warn: forward, error: forward }
}

/**
 * Lazily import the official SDK and build a client with its defaults corrected
 * (design §3.1), wrapped into `QqBot` (design §12.6): the SDK's upload is called
 * with `srv_send_msg: false` so the message is sent separately, passively when
 * there is an anchor, and never counts against the active-message quota.
 */
export async function createQqBot(
  appId: string,
  appSecret: string,
  log: QqLogger,
  loadSdk: LoadSdk = loadDefaultSdk,
): Promise<QqBot> {
  let sdk: SdkModule
  try {
    sdk = await loadSdk()
  } catch (error) {
    throw new Error('dsh-imi qq: 无法加载 @tencent-connect/qqbot-nodejs，请确认已安装依赖（npm install）', { cause: error })
  }
  const bot = new sdk.QQBot({
    appId,
    appSecret,
    intents: INTENTS,
    transport: 'websocket',
    tokenPrefetch: 'sync',
    markdownSupport: false, // text or Markdown is chosen per message by the runtime
    baseUrl: API_BASE,
    tokenBaseUrl: API_BASE,
    logger: sdkLogger(log),
  })
  return {
    on: (event, handler) => bot.on(event, handler),
    start: (signal) => bot.start(signal),
    stop: () => bot.stop(),
    sendText: (target, content) => bot.sendText(target, content),
    sendMarkdown: (target, content) => bot.sendMarkdown(target, content),
    uploadMedia: async (target, fileType, localPath, fileName, onProgress) => {
      const { file_info, ttl } = await bot.uploadMedia({ target: { scope: target.scope, targetId: target.targetId }, fileType, localPath, fileName, srvSendMsg: false, onProgress })
      return { fileInfo: file_info, ttl }
    },
    sendMedia: (target, fileInfo) => bot.mediaApi.sendMediaMessage(target.scope, target.targetId, fileInfo, bot.getCredentials(), { msgId: target.msgId }),
  }
}
