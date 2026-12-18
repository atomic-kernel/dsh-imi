// Slack backend config: validates the backend-owned keys and reads the two
// tokens from environment variables. Tokens are never accepted from YAML and
// never appear in error messages, which name the variable instead.

export const DEFAULT_BOT_TOKEN_ENV = 'DSH_IMI_SLACK_BOT_TOKEN'
export const DEFAULT_APP_TOKEN_ENV = 'DSH_IMI_SLACK_APP_TOKEN'

const BOT_TOKEN_PREFIX = 'xoxb-'
const APP_TOKEN_PREFIX = 'xapp-'

export interface BackendConfig {
  /** Bot Token (xoxb-…): chat.postMessage and auth.test. */
  readonly botToken: string
  /** App-Level Token (xapp-…): apps.connections.open. */
  readonly appToken: string
  /** Slack member ids (U… / W…) allowed to talk to the bot; empty = everyone. */
  readonly allowedUsers: readonly string[]
  /** Core key: output is markdown. The backend only reads whether it is true. */
  readonly markdown: boolean
}

type Env = Readonly<Record<string, string | undefined>>

function invalid(key: string, expected: string): never {
  throw new Error(`dsh-imi slack: invalid config "${key}": expected ${expected}`)
}

function envName(raw: Record<string, unknown>, key: string, fallback: string): string {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.trim() === '') invalid(key, 'an environment variable name')
  return value.trim()
}

function readToken(env: Env, name: string, prefix: string, label: string): string {
  const value = env[name]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`dsh-imi slack: missing ${label} in environment variable "${name}"`)
  }
  const token = value.trim()
  if (/\s/u.test(token) || !token.startsWith(prefix)) {
    throw new Error(`dsh-imi slack: invalid ${label} in environment variable "${name}": expected a token starting with ${prefix}`)
  }
  return token
}

function parseAllowedUsers(raw: Record<string, unknown>): readonly string[] {
  const value = raw.allowedUsers
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value)) invalid('allowedUsers', 'an array of Slack member ids')
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') invalid('allowedUsers', 'an array of Slack member ids')
    const id = entry.trim()
    if (!ids.includes(id)) ids.push(id)
  }
  return Object.freeze(ids)
}

/**
 * Validate the backend-owned keys of the plugin's flat config.
 *
 * @param raw - the config object the core passes to imi_backend_start.
 * @param env - where the tokens are read from; defaults to `process.env`.
 * @returns a frozen config with defaults applied.
 * @throws Error naming the offending key or environment variable; never the token.
 */
export function parseBackendConfig(raw: unknown, env: Env = process.env): BackendConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi slack: invalid config: expected an object')
  }
  const record = raw as Record<string, unknown>
  const botTokenEnv = envName(record, 'botTokenEnv', DEFAULT_BOT_TOKEN_ENV)
  const appTokenEnv = envName(record, 'appTokenEnv', DEFAULT_APP_TOKEN_ENV)
  return Object.freeze({
    botToken: readToken(env, botTokenEnv, BOT_TOKEN_PREFIX, 'bot token'),
    appToken: readToken(env, appTokenEnv, APP_TOKEN_PREFIX, 'app-level token'),
    allowedUsers: parseAllowedUsers(record),
    markdown: record.markdown === true,
  })
}
