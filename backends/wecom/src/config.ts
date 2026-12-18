// WeCom backend config validation. Only the keys below are read; every other
// key of the flat plugin config is ignored. Credentials come from the
// environment and never from the YAML (design §5).

export const DEFAULT_BOT_ID_ENV = 'DSH_IMI_WECOM_BOT_ID'
export const DEFAULT_SECRET_ENV = 'DSH_IMI_WECOM_SECRET'

export interface WecomConfig {
  botId: string
  secret: string
  /** Sender userids that may talk to the bot; empty means no restriction. */
  allowedUsers: readonly string[]
  /** The bot's display name, used to strip `@name` from group messages exactly; null when not configured. */
  botName: string | null
  /** Long-connection address for private deployments; null means the SDK default. */
  wsUrl: string | null
}

function invalid(key: string, expected: string): never {
  throw new Error(`dsh-imi wecom: invalid config "${key}": expected ${expected}`)
}

function nonEmptyString(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.trim() === '') invalid(key, 'a non-empty string')
  return value.trim()
}

/** `undefined` and `null` mean "not set"; anything else must be a non-empty single-line string. */
function optionalString(value: unknown, key: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || /[\r\n]/u.test(value)) invalid(key, 'a single-line string')
  const trimmed = value.trim()
  if (trimmed === '') invalid(key, 'a non-empty string')
  return trimmed
}

function parseWsUrl(value: unknown): string | null {
  const raw = optionalString(value, 'wsUrl')
  if (raw === null) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    invalid('wsUrl', 'a wss:// URL')
  }
  // The SDK sends the Secret to this address: no plain WebSocket, no credentials in the URL.
  if (url.protocol !== 'wss:' || url.username !== '' || url.password !== '') invalid('wsUrl', 'a wss:// URL without credentials')
  return url.toString()
}

export function parseBackendConfig(raw: unknown, env: Record<string, string | undefined> = process.env): WecomConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('dsh-imi wecom: invalid config: expected an object')
  }
  const input = raw as Record<string, unknown>

  const botIdEnv = nonEmptyString(input.botIdEnv ?? DEFAULT_BOT_ID_ENV, 'botIdEnv')
  const secretEnv = nonEmptyString(input.secretEnv ?? DEFAULT_SECRET_ENV, 'secretEnv')
  const botId = (env[botIdEnv] ?? '').trim()
  const secret = (env[secretEnv] ?? '').trim()
  if (botId === '') throw new Error(`dsh-imi wecom: missing bot id in env "${botIdEnv}"`)
  if (secret === '') throw new Error(`dsh-imi wecom: missing secret in env "${secretEnv}"`)

  // Only an absent key means the default empty list. `null` is a config
  // error: silently turning it into [] would disable the allowlist.
  const allowedRaw = input.allowedUsers === undefined ? [] : input.allowedUsers
  if (!Array.isArray(allowedRaw)) invalid('allowedUsers', 'an array of userids')
  const allowedUsers = allowedRaw.map((entry) => nonEmptyString(entry, 'allowedUsers'))

  return Object.freeze({
    botId,
    secret,
    allowedUsers: Object.freeze(allowedUsers),
    botName: optionalString(input.botName, 'botName'),
    wsUrl: parseWsUrl(input.wsUrl),
  })
}
