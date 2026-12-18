// Telegram backend config validation (docs/design/telegram.md §5).
//
// Only the backend-owned keys are read; core keys and unknown keys are ignored.
// The Bot Token comes from an environment variable and is never part of the
// config object handed out here, nor of any error message.

export const DEFAULT_BOT_TOKEN_ENV = 'DSH_IMI_TELEGRAM_BOT_TOKEN'

/** `<bot id>:<secret>` as issued by @BotFather; the value is placed in a URL path. */
const TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]+$/

export type OutboundQuote = 'none' | 'last-input'

export interface BackendConfig {
  /** Bot Token, trimmed. */
  readonly token: string
  /** Allowed Telegram user ids as decimal strings; empty means no restriction. */
  readonly allowedUsers: readonly string[]
  readonly outboundQuote: OutboundQuote
}

type Env = Record<string, string | undefined>

function invalid(key: string, expected: string): never {
  throw new Error(`dsh-imi telegram: invalid config "${key}": expected ${expected}`)
}

function readEnvName(raw: Record<string, unknown>): string {
  const value = raw.botTokenEnv ?? DEFAULT_BOT_TOKEN_ENV
  if (typeof value !== 'string' || value.trim() === '') invalid('botTokenEnv', 'a non-empty string')
  return value.trim()
}

function readToken(envName: string, env: Env): string {
  const value = env[envName]
  // The reason is deliberately vague: a malformed token must not be echoed.
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value.trim())) {
    throw new Error(`dsh-imi telegram: missing or malformed bot token in env "${envName}"`)
  }
  return value.trim()
}

function readAllowedUsers(raw: Record<string, unknown>): string[] {
  const entries = raw.allowedUsers ?? []
  if (!Array.isArray(entries)) invalid('allowedUsers', 'an array of Telegram user ids')
  const allowed: string[] = []
  for (const entry of entries) {
    const id = typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0
      ? String(entry)
      : typeof entry === 'string' && /^\d+$/.test(entry.trim()) ? entry.trim() : null
    if (id === null) invalid('allowedUsers', 'an array of Telegram user ids')
    if (!allowed.includes(id)) allowed.push(id)
  }
  return allowed
}

function readOutboundQuote(raw: Record<string, unknown>): OutboundQuote {
  const value = raw.outboundQuote ?? 'none'
  if (value !== 'none' && value !== 'last-input') invalid('outboundQuote', '"none" or "last-input"')
  return value
}

/**
 * Validate the Telegram backend keys of the flat plugin config.
 *
 * @throws Error naming the offending key (never the token) so the plugin load fails fast.
 */
export function parseBackendConfig(raw: unknown, env: Env = process.env): BackendConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('dsh-imi telegram: invalid config: expected an object')
  }
  const record = raw as Record<string, unknown>
  const envName = readEnvName(record)
  return Object.freeze({
    token: readToken(envName, env),
    allowedUsers: Object.freeze(readAllowedUsers(record)),
    outboundQuote: readOutboundQuote(record),
  })
}
