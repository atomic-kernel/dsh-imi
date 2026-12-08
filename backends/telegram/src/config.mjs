// Telegram backend config validation.
//
// Only backend-owned keys are read; core keys and unknown keys are ignored.
// The Bot Token comes from an environment variable (never the YAML file), and
// paths are expanded from `~` and resolved against the process cwd.

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DEFAULT_BASE_URL,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  normalizeBaseUrl,
} from './api.mjs'

export const DEFAULT_BOT_TOKEN_ENV = 'DSH_IMI_TELEGRAM_BOT_TOKEN'
export const DEFAULT_STATE_FILE = '~/.dsh-imi/telegram-state.json'
export const DEFAULT_SEND_LIMIT_PER_MINUTE = 15
export const MIN_SEND_LIMIT_PER_MINUTE = 1
export const MAX_SEND_LIMIT_PER_MINUTE = 30

function invalid(key, expected) {
  throw new Error(`dsh-imi telegram: invalid config "${key}": expected ${expected}`)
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

function parsePath(raw, key, fallback, options) {
  const value = raw[key] ?? fallback
  try {
    return expandPath(value, options)
  } catch {
    invalid(key, 'a non-empty path')
  }
}

function readEnvName(raw, key, fallback) {
  const value = raw[key] ?? fallback
  if (typeof value !== 'string' || !value.trim()) invalid(key, 'a non-empty string')
  return value.trim()
}

function readToken(raw, env) {
  const envName = readEnvName(raw, 'botTokenEnv', DEFAULT_BOT_TOKEN_ENV)
  const value = env[envName]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`dsh-imi telegram: missing bot token in env "${envName}"`)
  }
  const token = value.trim()
  // The token is placed in the request path; reject values that would break it
  // or leak into logs. The value itself is never included in an error.
  if (token.length > 512 || /[\s/?#]/.test(token)) {
    invalid('botTokenEnv', `a valid bot token in env "${envName}"`)
  }
  return { envName, token }
}

function parseAllowedUsers(raw) {
  const entries = raw.allowedUsers ?? []
  if (!Array.isArray(entries)) invalid('allowedUsers', 'an array of Telegram user ids')
  const seen = new Set()
  const allowed = []
  for (const entry of entries) {
    let id
    if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) id = String(entry)
    else if (typeof entry === 'string' && /^\d+$/.test(entry.trim())) id = entry.trim()
    else invalid('allowedUsers', 'an array of Telegram user ids')
    if (seen.has(id)) continue
    seen.add(id)
    allowed.push(id)
  }
  return allowed
}

function parsePositiveInteger(raw, key, fallback, expected = 'a positive integer') {
  const value = raw[key] ?? fallback
  if (!Number.isInteger(value) || value <= 0) invalid(key, expected)
  return value
}

function parseSendLimit(raw) {
  const value = raw.sendLimitPerMinute ?? DEFAULT_SEND_LIMIT_PER_MINUTE
  if (!Number.isInteger(value)
    || value < MIN_SEND_LIMIT_PER_MINUTE
    || value > MAX_SEND_LIMIT_PER_MINUTE) {
    invalid('sendLimitPerMinute', 'an integer between 1 and 30')
  }
  return value
}

export function parseBackendConfig(raw, {
  env = process.env,
  home = homedir(),
  cwd = process.cwd(),
} = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi telegram: invalid config: expected an object')
  }

  const { envName, token } = readToken(raw, env)
  const stateFile = parsePath(raw, 'stateFile', DEFAULT_STATE_FILE, { home, cwd })

  const outboundQuote = raw.outboundQuote ?? 'none'
  if (outboundQuote !== 'none' && outboundQuote !== 'last-input') {
    invalid('outboundQuote', '"none" or "last-input"')
  }

  let baseUrl
  try {
    baseUrl = normalizeBaseUrl(raw.baseUrl ?? DEFAULT_BASE_URL)
  } catch {
    invalid('baseUrl', 'an HTTPS URL (HTTP only for loopback)')
  }

  return Object.freeze({
    token,
    botTokenEnv: envName,
    allowedUsers: Object.freeze(parseAllowedUsers(raw)),
    outboundQuote,
    stateFile,
    baseUrl,
    longPollTimeoutMs: parsePositiveInteger(
      raw, 'longPollTimeoutMs', DEFAULT_LONG_POLL_TIMEOUT_MS, 'a positive integer (milliseconds)',
    ),
    sendTimeoutMs: parsePositiveInteger(
      raw, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS, 'a positive integer (milliseconds)',
    ),
    sendLimitPerMinute: parseSendLimit(raw),
  })
}
