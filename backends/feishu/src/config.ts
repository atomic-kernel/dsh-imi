// feishu backend 的配置解析：只读 backend 自己关心的键；凭据只从环境变量读，不进配置文件。
// 非法值抛出带键名的错误，让插件加载失败（合同 §1、§11）。

import { isRecord } from './util.js'

export type Domain = 'feishu' | 'lark'

/** 已校验、已应用默认值的 backend 配置（冻结）。 */
export interface BackendConfig {
  readonly appId: string
  readonly appSecret: string
  readonly domain: Domain
  /** 允许使用的发送者 open_id；空数组表示不限制。 */
  readonly allowedUsers: readonly string[]
  /** 读取机器人身份、WebSocket 握手各自的上限（毫秒）。 */
  readonly connectTimeoutMs: number
  /** 一条逻辑消息（含全部分片、节奏等待与限流重试）的总预算（毫秒）；固定回执同口径。 */
  readonly sendTimeoutMs: number
  /** 向同一聊天连续发送的最小间隔（毫秒）。 */
  readonly sendIntervalMs: number
  /** 核心配置键：true 时用 post 的 md 节点发送，否则用 text。 */
  readonly markdown: boolean
}

export const DEFAULT_APP_ID_ENV = 'DSH_IMI_FEISHU_APP_ID'
export const DEFAULT_APP_SECRET_ENV = 'DSH_IMI_FEISHU_APP_SECRET'
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
export const DEFAULT_SEND_TIMEOUT_MS = 30_000
export const DEFAULT_SEND_INTERVAL_MS = 250

/** SDK 对长连接要求的 App ID 形状（cli_ 加 16 位十六进制）。 */
const APP_ID_PATTERN = /^cli_[0-9a-fA-F]{16}$/

type Raw = Record<string, unknown>
type Env = Readonly<Record<string, string | undefined>>

const PREFIX = 'dsh-imi feishu: '

function invalid(key: string, expected: string): never {
  throw new Error(`${PREFIX}invalid config "${key}": expected ${expected}`)
}

function envName(raw: Raw, key: string, fallback: string): string {
  const value = raw[key] ?? fallback
  if (typeof value !== 'string' || value.trim() === '') invalid(key, 'a non-empty string')
  return value.trim()
}

function integer(raw: Raw, key: string, fallback: number, min: number): number {
  const value = raw[key] ?? fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    invalid(key, min > 0 ? 'a positive integer' : 'a non-negative integer')
  }
  return value
}

function credential(env: Env, name: string): string {
  const value = env[name]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${PREFIX}missing bot credentials in env "${name}"`)
  }
  return value.trim()
}

/**
 * 解析并校验 backend 配置。
 * @param input - 核心传来的扁平配置对象（核心键与未知键忽略）。
 * @param env - 读取凭据的环境变量。
 * @returns 冻结的配置。
 * @throws Error 带键名或变量名；不打印凭据。
 */
export function parseConfig(input: unknown, env: Env = process.env): BackendConfig {
  if (!isRecord(input)) throw new Error(`${PREFIX}invalid config: expected an object`)

  const appIdEnv = envName(input, 'appIdEnv', DEFAULT_APP_ID_ENV)
  const appSecretEnv = envName(input, 'appSecretEnv', DEFAULT_APP_SECRET_ENV)
  const appId = credential(env, appIdEnv)
  const appSecret = credential(env, appSecretEnv)
  if (!APP_ID_PATTERN.test(appId)) {
    throw new Error(`${PREFIX}invalid App ID in env "${appIdEnv}": expected cli_ followed by 16 hex digits`)
  }

  const domain = input.domain ?? 'feishu'
  if (domain !== 'feishu' && domain !== 'lark') invalid('domain', '"feishu" or "lark"')

  const rawAllowed = input.allowedUsers ?? []
  if (!Array.isArray(rawAllowed)) invalid('allowedUsers', 'an array of open_id strings')
  const allowedUsers: string[] = []
  for (const entry of rawAllowed) {
    const id = typeof entry === 'string' ? entry.trim() : ''
    if (id === '') invalid('allowedUsers', 'an array of open_id strings')
    if (!allowedUsers.includes(id)) allowedUsers.push(id)
  }

  return Object.freeze({
    appId,
    appSecret,
    domain,
    allowedUsers: Object.freeze(allowedUsers),
    connectTimeoutMs: integer(input, 'connectTimeoutMs', DEFAULT_CONNECT_TIMEOUT_MS, 1),
    sendTimeoutMs: integer(input, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS, 1),
    sendIntervalMs: integer(input, 'sendIntervalMs', DEFAULT_SEND_INTERVAL_MS, 0),
    markdown: input.markdown === true,
  })
}
