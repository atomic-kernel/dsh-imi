// Discord backend config validation (docs/design/discord.md §5).
//
// Only the backend-owned keys are read; core keys and unknown keys are ignored.
// The Bot Token comes from an environment variable and is never part of the
// config object handed out here, nor of any error message.

export const DEFAULT_BOT_TOKEN_ENV = 'DSH_IMI_DISCORD_BOT_TOKEN'

const MAX_TOKEN_LENGTH = 512

export interface BackendConfig {
  /** Bot Token, trimmed. */
  readonly token: string
  /** Allowed Discord user ids (snowflakes) as strings; empty means no restriction. */
  readonly allowedUsers: readonly string[]
}

type Env = Record<string, string | undefined>

function invalid(key: string, expected: string): never {
  throw new Error(`dsh-imi discord: invalid config "${key}": expected ${expected}`)
}

function readEnvName(raw: Record<string, unknown>): string {
  const value = raw.botTokenEnv === undefined ? DEFAULT_BOT_TOKEN_ENV : raw.botTokenEnv
  if (typeof value !== 'string' || value.trim() === '') invalid('botTokenEnv', 'a non-empty string')
  return value.trim()
}

function readToken(envName: string, env: Env): string {
  const value = env[envName]
  // The reason is deliberately vague: a malformed token must not be echoed.
  if (typeof value !== 'string') {
    throw new Error(`dsh-imi discord: missing bot token in env "${envName}"`)
  }
  const token = value.trim()
  if (token === '' || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) {
    throw new Error(`dsh-imi discord: invalid bot token in env "${envName}"`)
  }
  return token
}

function readAllowedUsers(raw: Record<string, unknown>): string[] {
  // An explicit null is a configuration error, never "no restriction".
  const entries = raw.allowedUsers === undefined ? [] : raw.allowedUsers
  if (!Array.isArray(entries)) invalid('allowedUsers', 'an array of Discord user ids')
  const allowed: string[] = []
  for (const entry of entries) {
    // Snowflakes exceed 2^53, so an unquoted YAML integer has already lost
    // digits: only the quoted string form is accepted.
    const id = typeof entry === 'string' && /^\d{1,20}$/.test(entry.trim()) ? entry.trim() : null
    if (id === null) invalid('allowedUsers', 'an array of Discord user ids written as quoted strings')
    if (!allowed.includes(id)) allowed.push(id)
  }
  return allowed
}

/**
 * Validate the Discord backend keys of the flat plugin config.
 *
 * @throws Error naming the offending key (never the token) so the plugin load fails fast.
 */
export function parseBackendConfig(raw: unknown, env: Env = process.env): BackendConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('dsh-imi discord: invalid config: expected an object')
  }
  const record = raw as Record<string, unknown>
  const envName = readEnvName(record)
  return Object.freeze({
    token: readToken(envName, env),
    allowedUsers: Object.freeze(readAllowedUsers(record)),
  })
}
