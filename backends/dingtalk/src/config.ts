// dingtalk backend 的配置解析（设计 §6）：只读 backend 自己关心的键；凭据只从环境变量读，
// 不进配置文件。非法值抛出带键名的错误，让插件加载失败（合同 §1、§11）。

import { isRecord } from './util.js'

/** 已校验、已应用默认值的 backend 配置（冻结）。 */
export interface BackendConfig {
  readonly clientId: string
  readonly clientSecret: string
  /**
   * 机器人在钉钉里的显示名，只用于从群聊正文里剔除 `@名字`。来自环境变量 USER_NAME_ENV；
   * 未设置或全是空白时为 null，此时不剔除。
   */
  readonly botName: string | null
  /** 允许使用的发送者 id（senderStaffId，缺失时为 senderId）；空数组表示不限制。 */
  readonly allowedUsers: readonly string[]
  /** 一次连接尝试（换取网关地址到 socket 打开）的上限（毫秒）。 */
  readonly connectTimeoutMs: number
  /** 一条逻辑消息（含全部分段）的总预算（毫秒）；固定回执同口径。 */
  readonly sendTimeoutMs: number
  /** 核心配置键：true 时按钉钉的 markdown 类型发送，否则按 text。 */
  readonly markdown: boolean
}

export const DEFAULT_CLIENT_ID_ENV = 'DSH_IMI_DINGTALK_ID'
export const DEFAULT_CLIENT_SECRET_ENV = 'DSH_IMI_DINGTALK_SECRET'
/** 可选：机器人在钉钉里的显示名，用于从群聊正文里剔除 @名字；没有对应的配置键。 */
export const USER_NAME_ENV = 'DSH_IMI_DINGTALK_USER_NAME'
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
export const DEFAULT_SEND_TIMEOUT_MS = 30_000

/** setTimeout 的上限；超过后计时会溢出。 */
const MAX_TIMER_MS = 2_147_483_647

type Raw = Record<string, unknown>
type Env = Readonly<Record<string, string | undefined>>

const PREFIX = 'dsh-imi dingtalk: '

function invalid(key: string, expected: string): never {
  throw new Error(`${PREFIX}invalid config "${key}": expected ${expected}`)
}

function envName(raw: Raw, key: string, fallback: string): string {
  const value = raw[key] ?? fallback
  if (typeof value !== 'string' || value.trim() === '') invalid(key, 'a non-empty string')
  return value.trim()
}

function credential(env: Env, name: string, label: string): string {
  const value = env[name]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${PREFIX}missing ${label} in env "${name}"`)
  }
  return value.trim()
}

function timeout(raw: Raw, key: string, fallback: number): number {
  const value = raw[key] ?? fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > MAX_TIMER_MS) {
    invalid(key, `a positive integer no greater than ${MAX_TIMER_MS}`)
  }
  return value
}

/**
 * 解析并校验 backend 配置。
 * @param input - 核心传来的扁平配置对象（核心键与未知键忽略）。
 * @param env - 读取凭据和机器人显示名的环境变量。
 * @returns 冻结的配置。
 * @throws Error 带键名或变量名；不打印凭据。
 */
export function parseConfig(input: unknown, env: Env = process.env): BackendConfig {
  if (!isRecord(input)) throw new Error(`${PREFIX}invalid config: expected an object`)

  const clientIdEnv = envName(input, 'clientIdEnv', DEFAULT_CLIENT_ID_ENV)
  const clientSecretEnv = envName(input, 'clientSecretEnv', DEFAULT_CLIENT_SECRET_ENV)
  const clientId = credential(env, clientIdEnv, 'clientId')
  const clientSecret = credential(env, clientSecretEnv, 'clientSecret')
  // 可选的显示名：空或全是空白等同于未设置；不做任何校验（写错时只是不剔除）。
  const botName = env[USER_NAME_ENV]?.trim() || null

  const rawAllowed = input.allowedUsers ?? []
  if (!Array.isArray(rawAllowed)) invalid('allowedUsers', 'an array of user id strings')
  const allowedUsers: string[] = []
  for (const entry of rawAllowed) {
    const id = typeof entry === 'string' ? entry.trim() : ''
    if (id === '') invalid('allowedUsers', 'an array of user id strings')
    if (!allowedUsers.includes(id)) allowedUsers.push(id)
  }

  return Object.freeze({
    clientId,
    clientSecret,
    botName,
    allowedUsers: Object.freeze(allowedUsers),
    connectTimeoutMs: timeout(input, 'connectTimeoutMs', DEFAULT_CONNECT_TIMEOUT_MS),
    sendTimeoutMs: timeout(input, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS),
    markdown: input.markdown === true,
  })
}
