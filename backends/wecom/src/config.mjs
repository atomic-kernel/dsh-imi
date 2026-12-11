// WeCom backend config validation.
//
// Only backend-owned keys are read; core keys and unknown keys are ignored.
// Credentials come from environment variables (never from YAML/logs/disk).

export const DEFAULT_BOT_ID_ENV = 'DSH_IMI_WECOM_BOT_ID'
export const DEFAULT_SECRET_ENV = 'DSH_IMI_WECOM_SECRET'
export const DEFAULT_SEND_TIMEOUT_MS = 30_000
export const MAX_SEND_TIMEOUT_MS = 600_000
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 10

function invalid(key, expected) {
  throw new Error(`dsh-imi wecom: invalid config "${key}": expected ${expected}`)
}

function readEnvName(raw, key, fallback) {
  const value = raw[key] === undefined ? fallback : raw[key]
  if (typeof value !== 'string' || !value.trim()) {
    invalid(key, 'a non-empty environment variable name')
  }
  return value.trim()
}

function readCredential(env, envName, label) {
  const value = env[envName]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`dsh-imi wecom: missing ${label} in env "${envName}"`)
  }
  return value.trim()
}

function parseAllowedUsers(raw) {
  // Only an absent key (or explicit undefined) means the default empty list.
  // null/other non-arrays are config errors: silently turning null into []
  // would disable the allowlist (security bypass).
  const entries = raw.allowedUsers === undefined ? [] : raw.allowedUsers
  if (!Array.isArray(entries)) {
    invalid('allowedUsers', 'an array of non-empty strings')
  }

  const seen = new Set()
  const allowed = []
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.trim()) {
      invalid('allowedUsers', 'an array of non-empty strings')
    }
    const value = entry.trim()
    if (seen.has(value)) continue
    seen.add(value)
    allowed.push(value)
  }
  return allowed
}

function parseSendTimeoutMs(raw) {
  const value = raw.sendTimeoutMs === undefined ? DEFAULT_SEND_TIMEOUT_MS : raw.sendTimeoutMs
  if (!Number.isInteger(value) || value <= 0 || value > MAX_SEND_TIMEOUT_MS) {
    invalid('sendTimeoutMs', `a positive integer <= ${MAX_SEND_TIMEOUT_MS}`)
  }
  return value
}

function parseMaxReconnectAttempts(raw) {
  const value = raw.maxReconnectAttempts === undefined ? DEFAULT_MAX_RECONNECT_ATTEMPTS : raw.maxReconnectAttempts
  if (!Number.isInteger(value) || value < -1) {
    invalid('maxReconnectAttempts', 'an integer >= -1')
  }
  return value
}

function parseWsUrl(raw) {
  const value = raw.wsUrl
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !value.trim()) {
    invalid('wsUrl', 'a wss:// URL')
  }

  let url
  try {
    url = new URL(value.trim())
  } catch {
    invalid('wsUrl', 'a wss:// URL')
  }
  if (url.protocol !== 'wss:') invalid('wsUrl', 'a wss:// URL')
  return url.toString()
}

/**
 * Parse and validate the flat plugin config.
 * @param {object} raw - plugin YAML config.
 * @param {{env?: NodeJS.ProcessEnv}} [options]
 * @returns {Readonly<object>} validated backend config.
 */
export function parseBackendConfig(raw, { env = process.env } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi wecom: invalid config: expected an object')
  }

  const botIdEnv = readEnvName(raw, 'botIdEnv', DEFAULT_BOT_ID_ENV)
  const secretEnv = readEnvName(raw, 'secretEnv', DEFAULT_SECRET_ENV)
  const botId = readCredential(env, botIdEnv, 'bot id')
  const secret = readCredential(env, secretEnv, 'secret')

  return Object.freeze({
    botId,
    secret,
    botIdEnv,
    secretEnv,
    allowedUsers: Object.freeze(parseAllowedUsers(raw)),
    sendTimeoutMs: parseSendTimeoutMs(raw),
    maxReconnectAttempts: parseMaxReconnectAttempts(raw),
    wsUrl: parseWsUrl(raw),
  })
}
