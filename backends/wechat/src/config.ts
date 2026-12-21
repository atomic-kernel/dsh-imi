// Validation of the backend's own inputs: the `allowedUsers` config key and
// the credentials environment variable (design wechat-env-credentials.md §2).

import { DEFAULT_BASE_URL, IlinkError, normalizeBaseUrl } from './api.js'
import { isRecord } from './text.js'

/** The environment variable that carries the credentials printed by the login script. */
export const CREDENTIALS_ENV = 'DSH_IMI_WECHAT_CREDENTIALS'
/** The command that (re)creates the credentials; quoted in error messages. */
export const LOGIN_COMMAND = 'node dist/backends/wechat/login/login.js'

export interface BackendConfig {
  /** The configured allow-list, as written. Empty means "the owner only" (resolved in createRuntime). */
  readonly allowedUsers: readonly string[]
}

export interface Credentials {
  readonly botToken: string
  /** `ilink_bot_id`: messages from this id are the bot's own. */
  readonly botId: string
  /** `ilink_user_id` of whoever scanned the QR code: the default allowed user. */
  readonly ownerUserId: string
  /** The API host from the login response; already validated. */
  readonly baseUrl: string
}

function invalid(key: string, expected: string): never {
  throw new Error(`dsh-imi wechat: invalid config "${key}": expected ${expected}`)
}

/**
 * Parse and validate the backend's keys. Unknown keys and core keys are
 * ignored. Throws an Error naming the offending key.
 */
export function parseBackendConfig(raw: unknown): BackendConfig {
  if (!isRecord(raw)) throw new Error('dsh-imi wechat: invalid config: expected an object')

  const allowedRaw = raw.allowedUsers ?? []
  if (!Array.isArray(allowedRaw)) invalid('allowedUsers', 'an array of non-empty user id strings')
  const allowedUsers: string[] = []
  for (const entry of allowedRaw) {
    if (typeof entry !== 'string' || entry.trim() === '') invalid('allowedUsers', 'an array of non-empty user id strings')
    const id = entry.trim()
    if (!allowedUsers.includes(id)) allowedUsers.push(id)
  }

  return Object.freeze({ allowedUsers: Object.freeze(allowedUsers) })
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Parse and validate the value of DSH_IMI_WECHAT_CREDENTIALS: the single-line
 * JSON the login script prints, with the field names of the platform's login
 * response. Throws an Error that names the variable and the problem; it never
 * contains any part of the value, which holds the bot_token.
 */
export function parseCredentials(value: string | undefined): Credentials {
  const fail = (problem: string): Error =>
    new Error(`dsh-imi wechat: 环境变量 ${CREDENTIALS_ENV} ${problem}；请先运行 ${LOGIN_COMMAND}，再按它输出的 export 命令设置环境变量后启动 dsh`)
  if (value === undefined || value.trim() === '') throw fail('未设置')

  let raw: unknown
  try {
    raw = JSON.parse(value.trim())
  } catch {
    // Node's SyntaxError may quote part of the input, which can hold the bot_token: it is not forwarded.
    raw = undefined
  }
  if (!isRecord(raw)) throw fail('不是有效的凭据 JSON')

  const missing: string[] = []
  const needed = (field: string): string => {
    const text = nonEmpty(raw[field])
    if (text === null) missing.push(field)
    return text ?? ''
  }
  const botToken = needed('bot_token')
  const botId = needed('ilink_bot_id')
  const ownerUserId = needed('ilink_user_id')
  if (missing.length > 0) throw fail(`缺少字段：${missing.join('、')}`)

  // `baseurl` may be omitted; any value that is present must be a trusted HTTPS address.
  let baseUrl = DEFAULT_BASE_URL
  if (raw.baseurl !== undefined) {
    const untrusted = (): Error => fail('里的 baseurl 无效：它必须是 weixin.qq.com、wechat.com 或其子域上的 HTTPS 地址')
    if (typeof raw.baseurl !== 'string') throw untrusted()
    try {
      baseUrl = normalizeBaseUrl(raw.baseurl)
    } catch (error) {
      if (error instanceof IlinkError) throw untrusted()
      throw error
    }
  }
  return Object.freeze({ botToken, botId, ownerUserId, baseUrl })
}
