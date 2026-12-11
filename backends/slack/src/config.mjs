// Slack backend config validation.
//
// Only backend-owned keys are read; core keys and unknown keys are ignored.
// Bot/App tokens are read from environment variables (never YAML), and every
// error names the config key or env var but never the token value.

import { DEFAULT_API_BASE_URL, normalizeApiBaseUrl } from './api.mjs'

export const DEFAULT_BOT_TOKEN_ENV = 'DSH_IMI_SLACK_BOT_TOKEN'
export const DEFAULT_APP_TOKEN_ENV = 'DSH_IMI_SLACK_APP_TOKEN'
export const DEFAULT_SEND_TIMEOUT_MS = 30_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000

export const BOT_TOKEN_PATTERN = /^xoxb-[A-Za-z0-9-]{16,}$/
export const APP_TOKEN_PATTERN = /^xapp-[A-Za-z0-9-]{16,}$/
export const ALLOWED_USER_PATTERN = /^[A-Z][A-Z0-9]{4,30}$/i

function invalid(key, expected) {
  throw new Error(`dsh-imi slack: invalid config "${key}": expected ${expected}`)
}

function readEnvName(raw, key, fallback) {
  const value = raw[key] === undefined ? fallback : raw[key]
  if (typeof value !== 'string' || !value.trim()) invalid(key, 'a non-empty string')
  return value.trim()
}

function readCredential(raw, env, { key, fallback, pattern, label }) {
  const envName = readEnvName(raw, key, fallback)
  const value = env[envName]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`dsh-imi slack: missing ${label} in env "${envName}"`)
  }
  const token = value.trim()
  if (!pattern.test(token)) {
    throw new Error(`dsh-imi slack: invalid ${label} in env "${envName}"`)
  }
  return { envName, token }
}

function parseAllowedUsers(raw) {
  const entries = raw.allowedUsers === undefined ? [] : raw.allowedUsers
  if (!Array.isArray(entries)) {
    invalid('allowedUsers', 'an array of Slack member ids')
  }
  const seen = new Set()
  const allowed = []
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.trim()) {
      invalid('allowedUsers', 'an array of Slack member ids')
    }
    const id = entry.trim().toUpperCase()
    if (!ALLOWED_USER_PATTERN.test(id)) {
      invalid('allowedUsers', 'an array of Slack member ids')
    }
    if (seen.has(id)) continue
    seen.add(id)
    allowed.push(id)
  }
  return allowed
}

function parsePositiveInteger(raw, key, fallback) {
  const value = raw[key] === undefined ? fallback : raw[key]
  if (!Number.isSafeInteger(value) || value <= 0) {
    invalid(key, 'a positive integer (milliseconds)')
  }
  return value
}

export function parseBackendConfig(raw, { env = process.env } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi slack: invalid config: expected an object')
  }

  const bot = readCredential(raw, env, {
    key: 'botTokenEnv',
    fallback: DEFAULT_BOT_TOKEN_ENV,
    pattern: BOT_TOKEN_PATTERN,
    label: 'bot token',
  })
  const app = readCredential(raw, env, {
    key: 'appTokenEnv',
    fallback: DEFAULT_APP_TOKEN_ENV,
    pattern: APP_TOKEN_PATTERN,
    label: 'app token',
  })

  let apiBaseUrl
  try {
    apiBaseUrl = normalizeApiBaseUrl(
      raw.apiBaseUrl === undefined ? DEFAULT_API_BASE_URL : raw.apiBaseUrl,
    )
  } catch {
    invalid('apiBaseUrl', 'an HTTPS URL')
  }

  return Object.freeze({
    botToken: bot.token,
    appToken: app.token,
    botTokenEnv: bot.envName,
    appTokenEnv: app.envName,
    allowedUsers: Object.freeze(parseAllowedUsers(raw)),
    sendTimeoutMs: parsePositiveInteger(raw, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS),
    connectTimeoutMs: parsePositiveInteger(raw, 'connectTimeoutMs', DEFAULT_CONNECT_TIMEOUT_MS),
    apiBaseUrl,
  })
}
