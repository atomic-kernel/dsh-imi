// WeChat backend config validation.
//
// Only backend-owned keys are read; core keys and unknown keys are ignored.
// Paths are expanded from `~` and resolved against the process cwd.

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  normalizeBaseUrl,
} from './api.mjs'

export const DEFAULT_TOKEN_FILE = '~/.dsh-imi/wechat.json'
export const DEFAULT_STATE_FILE = '~/.dsh-imi/wechat-state.json'

function invalid(key, expected) {
  throw new Error(`dsh-imi wechat: invalid config "${key}": expected ${expected}`)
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

function parsePositiveInteger(raw, key, fallback) {
  const value = raw[key] ?? fallback
  if (!Number.isInteger(value) || value <= 0) {
    invalid(key, 'a positive integer (milliseconds)')
  }
  return value
}

export function parseBackendConfig(raw, { home = homedir(), cwd = process.cwd() } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi wechat: invalid config: expected an object')
  }

  const tokenFile = parsePath(raw, 'tokenFile', DEFAULT_TOKEN_FILE, { home, cwd })
  const stateFile = parsePath(raw, 'stateFile', DEFAULT_STATE_FILE, { home, cwd })

  const allowedRaw = raw.allowedUsers ?? []
  if (!Array.isArray(allowedRaw)) invalid('allowedUsers', 'an array of ilink user ids')
  const allowedUsers = []
  const allowedSeen = new Set()
  for (const entry of allowedRaw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      invalid('allowedUsers', 'an array of ilink user ids')
    }
    const id = entry.trim()
    if (allowedSeen.has(id)) continue
    allowedSeen.add(id)
    allowedUsers.push(id)
  }

  const outboundQuote = raw.outboundQuote ?? 'none'
  if (outboundQuote !== 'none') {
    invalid('outboundQuote', '"none" (outbound quote is not supported yet)')
  }

  const longPollTimeoutMs = parsePositiveInteger(
    raw, 'longPollTimeoutMs', DEFAULT_LONG_POLL_TIMEOUT_MS,
  )
  const sendTimeoutMs = parsePositiveInteger(raw, 'sendTimeoutMs', DEFAULT_SEND_TIMEOUT_MS)

  let baseUrl
  if (raw.baseUrl !== undefined && raw.baseUrl !== null) {
    if (typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) {
      invalid('baseUrl', 'an HTTPS URL on a trusted weixin host')
    }
    try {
      baseUrl = normalizeBaseUrl(raw.baseUrl)
    } catch {
      invalid('baseUrl', 'an HTTPS URL on a trusted weixin host')
    }
  }

  return Object.freeze({
    tokenFile,
    stateFile,
    allowedUsers: Object.freeze(allowedUsers),
    outboundQuote,
    longPollTimeoutMs,
    sendTimeoutMs,
    ...(baseUrl ? { baseUrl } : {}),
  })
}
