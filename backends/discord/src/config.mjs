// Discord backend config validation.
//
// Only backend-owned keys are read; core keys and unknown keys are ignored.
// The Bot Token comes from an environment variable and is never written anywhere.
// `start` does not validate the token over the network; this module only checks
// presence/shape so local configuration errors fail fast.

import { DEFAULT_API_BASE_URL, normalizeApiBaseUrl } from './api.mjs'
import { DEFAULT_GATEWAY_URL, normalizeGatewayUrl } from './gateway.mjs'

export const DEFAULT_BOT_TOKEN_ENV = 'DSH_IMI_DISCORD_BOT_TOKEN'
export const DEFAULT_SEND_TIMEOUT_MS = 30_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000

function invalid(key, expected) {
  throw new Error(`dsh-imi discord: invalid config "${key}": expected ${expected}`)
}

// Only an absent/undefined key gets the default. An explicit YAML null
// (e.g. `allowedUsers:`) is a configuration error, never "unrestricted".
function valueOrDefault(raw, key, fallback) {
  return raw[key] === undefined ? fallback : raw[key]
}

function readEnvName(raw) {
  const value = valueOrDefault(raw, 'botTokenEnv', DEFAULT_BOT_TOKEN_ENV)
  if (typeof value !== 'string' || !value.trim()) invalid('botTokenEnv', 'a non-empty string')
  return value.trim()
}

function readToken(raw, env) {
  const envName = readEnvName(raw)
  const value = env[envName]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`dsh-imi discord: missing bot token in env "${envName}"`)
  }
  const token = value.trim()
  if (token.length > 512 || /[\s\u0000-\u001f\u007f]/.test(token)) {
    invalid('botTokenEnv', `a valid bot token in env "${envName}"`)
  }
  return { envName, token }
}

function parseAllowedUsers(raw) {
  const entries = valueOrDefault(raw, 'allowedUsers', [])
  if (!Array.isArray(entries)) {
    invalid('allowedUsers', 'an array of Discord user id strings')
  }
  const seen = new Set()
  const allowed = []
  for (const entry of entries) {
    if (typeof entry === 'number') {
      invalid('allowedUsers', 'an array of Discord user id strings (quote snowflake ids in YAML)')
    }
    if (typeof entry !== 'string' || !/^\d{1,20}$/.test(entry.trim())) {
      invalid('allowedUsers', 'an array of Discord user id strings')
    }
    const id = entry.trim()
    if (seen.has(id)) continue
    seen.add(id)
    allowed.push(id)
  }
  return allowed
}

function parsePositiveInteger(raw, key, fallback) {
  const value = valueOrDefault(raw, key, fallback)
  if (!Number.isInteger(value) || value <= 0) {
    invalid(key, 'a positive integer (milliseconds)')
  }
  return value
}

function parseGatewayUrl(raw) {
  try {
    return normalizeGatewayUrl(valueOrDefault(raw, 'gatewayUrl', DEFAULT_GATEWAY_URL))
  } catch {
    invalid('gatewayUrl', 'a wss URL')
  }
}

function parseApiBaseUrl(raw) {
  try {
    return normalizeApiBaseUrl(valueOrDefault(raw, 'apiBaseUrl', DEFAULT_API_BASE_URL))
  } catch {
    invalid('apiBaseUrl', 'an HTTPS URL')
  }
}

export function parseBackendConfig(raw, { env = process.env } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi discord: invalid config: expected an object')
  }

  const { envName, token } = readToken(raw, env)

  const outboundQuote = valueOrDefault(raw, 'outboundQuote', 'none')
  if (outboundQuote !== 'none' && outboundQuote !== 'last-input') {
    invalid('outboundQuote', '"none" or "last-input"')
  }

  return Object.freeze({
    token,
    botTokenEnv: envName,
    allowedUsers: Object.freeze(parseAllowedUsers(raw)),
    outboundQuote,
    sendTimeoutMs: parsePositiveInteger(
      raw, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS,
    ),
    connectTimeoutMs: parsePositiveInteger(
      raw, 'connectTimeoutMs', DEFAULT_CONNECT_TIMEOUT_MS,
    ),
    gatewayUrl: parseGatewayUrl(raw),
    apiBaseUrl: parseApiBaseUrl(raw),
  })
}
