// QQ backend config validation. Only the keys below are read; every other key
// of the flat plugin config is ignored. Credentials come from the environment
// and never from the YAML (design §5).

export const DEFAULT_APP_ID_ENV = 'DSH_IMI_QQ_APP_ID'
export const DEFAULT_APP_SECRET_ENV = 'DSH_IMI_QQ_APP_SECRET'
export const DEFAULT_SEND_TIMEOUT_MS = 30_000

export interface QqConfig {
  appId: string
  appSecret: string
  /** Sender openids that may talk to the bot; empty means no restriction. */
  allowedUsers: readonly string[]
  /** Upper bound on waiting for one physical message (or the window receipt); positive integer, milliseconds. */
  sendTimeoutMs: number
  /** Core config key: when true, messages go out as QQ Markdown (`msg_type: 2`). */
  markdown: boolean
}

function invalid(key: string, expected: string): never {
  throw new Error(`dsh-imi qq: invalid config "${key}": expected ${expected}`)
}

function nonEmptyString(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.trim() === '') invalid(key, 'a non-empty string')
  return value.trim()
}

export function parseConfig(raw: unknown, env: Record<string, string | undefined> = process.env): QqConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('dsh-imi qq: invalid config: expected an object')
  }
  const input = raw as Record<string, unknown>

  const appIdEnv = nonEmptyString(input.appIdEnv ?? DEFAULT_APP_ID_ENV, 'appIdEnv')
  const appSecretEnv = nonEmptyString(input.appSecretEnv ?? DEFAULT_APP_SECRET_ENV, 'appSecretEnv')
  const appId = (env[appIdEnv] ?? '').trim()
  const appSecret = (env[appSecretEnv] ?? '').trim()
  if (appId === '') throw new Error(`dsh-imi qq: missing bot credentials in env "${appIdEnv}"`)
  if (appSecret === '') throw new Error(`dsh-imi qq: missing bot credentials in env "${appSecretEnv}"`)

  const allowedRaw = input.allowedUsers ?? []
  if (!Array.isArray(allowedRaw)) invalid('allowedUsers', 'an array of openids')
  const allowedUsers = allowedRaw.map((entry) => nonEmptyString(entry, 'allowedUsers'))

  const sendTimeoutRaw = input.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
  if (!Number.isInteger(sendTimeoutRaw) || (sendTimeoutRaw as number) <= 0) {
    invalid('sendTimeoutMs', 'a positive integer')
  }

  const markdownRaw = input.markdown ?? false
  if (typeof markdownRaw !== 'boolean') invalid('markdown', 'a boolean')

  return Object.freeze({
    appId,
    appSecret,
    allowedUsers: Object.freeze(allowedUsers),
    sendTimeoutMs: sendTimeoutRaw as number,
    markdown: markdownRaw,
  })
}
