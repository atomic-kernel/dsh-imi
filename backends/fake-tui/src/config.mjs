// fake-tui backend config validation. Only backend-owned keys are read; core
// keys, unknown keys and legacy keys are ignored.

import { parseAddress } from './protocol/index.mjs'

const DEFAULT_USERNAME_ENV = 'DSH_IMI_USERNAME'
const DEFAULT_PASSWORD_ENV = 'DSH_IMI_PASSWORD'

function invalid(key, expected) {
  throw new Error(`dsh-imi fake-tui: invalid config "${key}": expected ${expected}`)
}

export function parseBackendConfig(raw, env = process.env) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi fake-tui: invalid config: expected an object')
  }

  let address
  try {
    address = parseAddress(raw.server)
  } catch {
    invalid('server', '"host:port"')
  }

  const usernameEnv = raw.usernameEnv ?? DEFAULT_USERNAME_ENV
  if (typeof usernameEnv !== 'string' || !usernameEnv) invalid('usernameEnv', 'a non-empty string')
  const passwordEnv = raw.passwordEnv ?? DEFAULT_PASSWORD_ENV
  if (typeof passwordEnv !== 'string' || !passwordEnv) invalid('passwordEnv', 'a non-empty string')

  const username = env[usernameEnv]
  const password = env[passwordEnv]
  if (typeof username !== 'string' || !username) {
    throw new Error(`dsh-imi fake-tui: missing bot credentials in env "${usernameEnv}"`)
  }
  if (typeof password !== 'string' || !password) {
    throw new Error(`dsh-imi fake-tui: missing bot credentials in env "${passwordEnv}"`)
  }

  const allowedRaw = raw.allowedUsers ?? []
  if (!Array.isArray(allowedRaw)) invalid('allowedUsers', 'an array of usernames')
  const allowedUsers = allowedRaw.map((entry) => {
    if (typeof entry !== 'string' || !entry.trim()) invalid('allowedUsers', 'an array of usernames')
    return entry.trim()
  })

  const outboundQuote = raw.outboundQuote ?? 'none'
  if (outboundQuote !== 'none' && outboundQuote !== 'last-input') {
    invalid('outboundQuote', '"none" or "last-input"')
  }

  return Object.freeze({
    host: address.host,
    port: address.port,
    username,
    password,
    allowedUsers: Object.freeze(allowedUsers),
    outboundQuote,
  })
}
