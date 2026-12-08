// QQ backend config validation. Only backend-owned keys are read; core keys,
// unknown keys and credentials files are ignored. Credentials come from env.

const DEFAULT_APP_ID_ENV = 'DSH_IMI_QQ_APP_ID'
const DEFAULT_APP_SECRET_ENV = 'DSH_IMI_QQ_APP_SECRET'
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000
const DEFAULT_SEND_TIMEOUT_MS = 30_000

function invalid(key, expected) {
  throw new Error(`dsh-imi qq: invalid config "${key}": expected ${expected}`)
}

function readEnvName(raw, key, fallback) {
  const value = raw[key] ?? fallback
  if (typeof value !== 'string' || !value.trim()) invalid(key, 'a non-empty string')
  return value
}

function readPositiveInt(raw, key, fallback) {
  const value = raw[key] ?? fallback
  if (!Number.isInteger(value) || value <= 0) invalid(key, 'a positive integer')
  return value
}

export function parseBackendConfig(raw, env = process.env) {
  const input = raw ?? {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('dsh-imi qq: invalid config: expected an object')
  }

  const appIdEnv = readEnvName(input, 'appIdEnv', DEFAULT_APP_ID_ENV)
  const appSecretEnv = readEnvName(input, 'appSecretEnv', DEFAULT_APP_SECRET_ENV)

  const appId = env[appIdEnv]
  const appSecret = env[appSecretEnv]
  if (typeof appId !== 'string' || !appId.trim()) {
    throw new Error(`dsh-imi qq: missing bot credentials in env "${appIdEnv}"`)
  }
  if (typeof appSecret !== 'string' || !appSecret.trim()) {
    throw new Error(`dsh-imi qq: missing bot credentials in env "${appSecretEnv}"`)
  }

  const allowedRaw = input.allowedUsers ?? []
  if (!Array.isArray(allowedRaw)) invalid('allowedUsers', 'an array of openids')
  const allowedUsers = allowedRaw.map((entry) => {
    if (typeof entry !== 'string' || !entry.trim()) invalid('allowedUsers', 'an array of openids')
    return entry.trim()
  })

  const outboundQuote = input.outboundQuote ?? 'none'
  if (outboundQuote !== 'none' && outboundQuote !== 'last-input') {
    invalid('outboundQuote', '"none" or "last-input"')
  }

  return Object.freeze({
    appId: appId.trim(),
    appSecret: appSecret.trim(),
    allowedUsers: Object.freeze(allowedUsers),
    outboundQuote,
    connectTimeoutMs: readPositiveInt(input, 'connectTimeoutMs', DEFAULT_CONNECT_TIMEOUT_MS),
    sendTimeoutMs: readPositiveInt(input, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS),
  })
}
