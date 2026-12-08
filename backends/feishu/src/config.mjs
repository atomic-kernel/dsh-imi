// Feishu backend config validation. Only backend-owned keys are read; core
// keys and unknown keys are ignored. Credentials come from environment
// variables and never from the config object.

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const DEFAULT_APP_ID_ENV = 'DSH_IMI_FEISHU_APP_ID'
const DEFAULT_APP_SECRET_ENV = 'DSH_IMI_FEISHU_APP_SECRET'
const DEFAULT_STATE_FILE = '~/.dsh-imi/feishu-state.json'
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_SEND_TIMEOUT_MS = 30_000
const DEFAULT_SEND_INTERVAL_MS = 250

function invalid(key, expected) {
  throw new Error(`dsh-imi feishu: invalid config "${key}": expected ${expected}`)
}

function readEnvName(raw, key, fallback) {
  const value = raw[key] ?? fallback
  if (typeof value !== 'string' || !value.trim()) invalid(key, 'a non-empty string')
  return value.trim()
}

function readInteger(raw, key, fallback, min) {
  const value = raw[key] ?? fallback
  if (!Number.isInteger(value) || value < min) {
    invalid(key, min > 0 ? 'a positive integer' : 'a non-negative integer')
  }
  return value
}

/** Expand a leading `~` and resolve relative paths against cwd. */
export function expandPath(value, { home = homedir(), cwd = process.cwd() } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError('path must be a non-empty string')
  }
  const text = value.trim()
  if (text.includes('\0')) throw new TypeError('path must not contain NUL bytes')
  let out
  if (text === '~') out = home
  else if (text.startsWith('~/') || text.startsWith('~\\')) out = join(home, text.slice(2))
  else out = text
  return resolve(cwd, out)
}

function readPath(raw, key, fallback, pathOptions) {
  try {
    return expandPath(raw[key] ?? fallback, pathOptions)
  } catch {
    invalid(key, 'a non-empty path')
  }
}

export function parseBackendConfig(
  raw,
  env = process.env,
  { home = homedir(), cwd = process.cwd() } = {},
) {
  const input = raw ?? {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('dsh-imi feishu: invalid config: expected an object')
  }

  const appIdEnv = readEnvName(input, 'appIdEnv', DEFAULT_APP_ID_ENV)
  const appSecretEnv = readEnvName(input, 'appSecretEnv', DEFAULT_APP_SECRET_ENV)

  const appId = env?.[appIdEnv]
  const appSecret = env?.[appSecretEnv]
  if (typeof appId !== 'string' || !appId.trim()) {
    throw new Error(`dsh-imi feishu: missing bot credentials in env "${appIdEnv}"`)
  }
  if (typeof appSecret !== 'string' || !appSecret.trim()) {
    throw new Error(`dsh-imi feishu: missing bot credentials in env "${appSecretEnv}"`)
  }

  const domain = input.domain ?? 'feishu'
  if (domain !== 'feishu' && domain !== 'lark') {
    invalid('domain', '"feishu" or "lark"')
  }

  const allowedRaw = input.allowedUsers ?? []
  if (!Array.isArray(allowedRaw)) invalid('allowedUsers', 'an array of open_ids')
  const allowedUsers = []
  const allowedSeen = new Set()
  for (const entry of allowedRaw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      invalid('allowedUsers', 'an array of open_ids')
    }
    const id = entry.trim()
    if (allowedSeen.has(id)) continue
    allowedSeen.add(id)
    allowedUsers.push(id)
  }

  const outboundQuote = input.outboundQuote ?? 'none'
  if (outboundQuote !== 'none' && outboundQuote !== 'last-input') {
    invalid('outboundQuote', '"none" or "last-input"')
  }

  return Object.freeze({
    appId: appId.trim(),
    appSecret: appSecret.trim(),
    domain,
    allowedUsers: Object.freeze(allowedUsers),
    outboundQuote,
    stateFile: readPath(input, 'stateFile', DEFAULT_STATE_FILE, { home, cwd }),
    connectTimeoutMs: readInteger(input, 'connectTimeoutMs', DEFAULT_CONNECT_TIMEOUT_MS, 1),
    sendTimeoutMs: readInteger(input, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS, 1),
    sendIntervalMs: readInteger(input, 'sendIntervalMs', DEFAULT_SEND_INTERVAL_MS, 0),
  })
}
