// DingTalk backend config validation.
//
// Only backend-owned keys are read; core keys and unknown keys are ignored.
// Client ID / Client Secret come from environment variables (never the YAML
// file). Errors name the env variable / key but never echo the value.

import { DEFAULT_API_BASE_URL, normalizeApiBaseUrl } from './api.mjs'

export const DEFAULT_CLIENT_ID_ENV = 'DSH_IMI_DINGTALK_CLIENT_ID'
export const DEFAULT_CLIENT_SECRET_ENV = 'DSH_IMI_DINGTALK_CLIENT_SECRET'
export const DEFAULT_SEND_TIMEOUT_MS = 30_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000

function invalid(key, expected) {
  throw new Error(`dsh-imi dingtalk: invalid config "${key}": expected ${expected}`)
}

function readEnvName(raw, key, fallback) {
  const value = raw[key] ?? fallback
  if (typeof value !== 'string' || !value.trim()) invalid(key, 'a non-empty string')
  return value.trim()
}

function readCredential(raw, key, defaultEnvName, env, label) {
  const envName = readEnvName(raw, key, defaultEnvName)
  const value = env[envName]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`dsh-imi dingtalk: missing ${label} in env "${envName}"`)
  }
  return { envName, value: value.trim() }
}

function parseAllowedUsers(raw) {
  const entries = raw.allowedUsers === undefined ? [] : raw.allowedUsers
  if (!Array.isArray(entries)) invalid('allowedUsers', 'an array of user ids')
  const seen = new Set()
  const allowed = []
  for (const entry of entries) {
    let id
    if (typeof entry === 'string' && entry.trim() && !entry.includes('\0')) {
      id = entry.trim()
    } else if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) {
      id = String(entry)
    } else {
      invalid('allowedUsers', 'an array of user ids')
    }
    if (seen.has(id)) continue
    seen.add(id)
    allowed.push(id)
  }
  return Object.freeze(allowed)
}

function parsePositiveInteger(raw, key, fallback) {
  const value = raw[key] === undefined ? fallback : raw[key]
  if (!Number.isInteger(value) || value <= 0) {
    invalid(key, 'a positive integer (milliseconds)')
  }
  return value
}

export function parseBackendConfig(raw, { env = process.env } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi dingtalk: invalid config: expected an object')
  }

  const clientId = readCredential(
    raw,
    'clientIdEnv',
    DEFAULT_CLIENT_ID_ENV,
    env,
    'clientId',
  )
  const clientSecret = readCredential(
    raw,
    'clientSecretEnv',
    DEFAULT_CLIENT_SECRET_ENV,
    env,
    'clientSecret',
  )

  let apiBaseUrl
  try {
    const rawBaseUrl = raw.apiBaseUrl === undefined ? DEFAULT_API_BASE_URL : raw.apiBaseUrl
    apiBaseUrl = normalizeApiBaseUrl(rawBaseUrl)
  } catch {
    invalid('apiBaseUrl', 'a trusted DingTalk HTTPS URL')
  }

  const outboundQuote = raw.outboundQuote
  if (outboundQuote !== undefined && outboundQuote !== 'none') {
    throw new Error('dsh-imi dingtalk: invalid config "outboundQuote": only "none" is supported')
  }

  return Object.freeze({
    clientId: clientId.value,
    clientSecret: clientSecret.value,
    allowedUsers: parseAllowedUsers(raw),
    sendTimeoutMs: parsePositiveInteger(raw, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS),
    connectTimeoutMs: parsePositiveInteger(raw, 'connectTimeoutMs', DEFAULT_CONNECT_TIMEOUT_MS),
    apiBaseUrl,
  })
}
