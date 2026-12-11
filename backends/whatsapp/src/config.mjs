// WhatsApp backend config validation.
//
// Pure functions only: no environment credentials, no disk IO, no logging.
// Baileys is not a package dependency (option C); the user installs it manually.

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const DEFAULT_AUTH_DIR = '~/.dsh-imi/whatsapp-auth'
export const DEFAULT_SEND_TIMEOUT_MS = 30_000

export const ACCESS_MODES = Object.freeze({
  selfOnly: 'self-only',
  allowlist: 'allowlist',
  open: 'open',
})

const ACCESS_MODE_VALUES = Object.freeze(Object.values(ACCESS_MODES))
const PHONE_NUMBER = /^\+?[1-9]\d{4,14}$/
const USER_JID = /^(\d{5,32})@(s\.whatsapp\.net|lid|c\.us)$/i

function invalid(key, expected) {
  throw new Error(`dsh-imi whatsapp: invalid config "${key}": expected ${expected}`)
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

/** Canonicalize one allowedUsers entry (phone number or user JID), or null. */
export function normalizeAllowedUser(entry) {
  if (typeof entry !== 'string') return null
  const value = entry.trim()
  if (!value) return null
  if (PHONE_NUMBER.test(value)) {
    return `${value.replace(/^\+/, '')}@s.whatsapp.net`
  }
  const match = USER_JID.exec(value)
  if (!match) return null
  const server = match[2].toLowerCase() === 'c.us' ? 's.whatsapp.net' : match[2].toLowerCase()
  return `${match[1]}@${server}`
}

function parseAuthDir(raw, options) {
  const value = raw.authDir ?? DEFAULT_AUTH_DIR
  try {
    return expandPath(value, options)
  } catch {
    invalid('authDir', 'a non-empty path')
  }
}

function parseAccessMode(raw) {
  const value = raw.accessMode ?? ACCESS_MODES.selfOnly
  if (!ACCESS_MODE_VALUES.includes(value)) {
    invalid('accessMode', '"self-only", "allowlist" or "open"')
  }
  return value
}

function parseAllowedUsers(raw) {
  const entries = raw.allowedUsers === undefined ? [] : raw.allowedUsers
  if (!Array.isArray(entries)) {
    invalid('allowedUsers', 'an array of phone numbers or JIDs; null is not allowed')
  }
  const allowed = []
  const seen = new Set()
  for (const entry of entries) {
    const jid = normalizeAllowedUser(entry)
    if (!jid) invalid('allowedUsers', 'an array of phone numbers or JIDs')
    if (seen.has(jid)) continue
    seen.add(jid)
    allowed.push(jid)
  }
  return allowed
}

function parseSendTimeout(raw) {
  const value = raw.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
  if (!Number.isInteger(value) || value <= 0) {
    invalid('sendTimeoutMs', 'a positive integer (milliseconds)')
  }
  return value
}

function parseWebVersion(raw) {
  const value = raw.webVersion
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length !== 3
    || !value.every((part) => Number.isSafeInteger(part) && part >= 0)
    || value[0] <= 0) {
    invalid('webVersion', '[major, minor, patch] non-negative integers with major > 0')
  }
  return Object.freeze([...value])
}

/**
 * Parse backend-owned config keys. Unknown keys (including core keys) are ignored.
 * allowedUsers is valid only for accessMode=allowlist:
 * - allowlist requires a non-empty list;
 * - self-only/open require an empty list.
 */
export function parseBackendConfig(raw, { home = homedir(), cwd = process.cwd() } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-imi whatsapp: invalid config: expected an object')
  }

  const authDir = parseAuthDir(raw, { home, cwd })
  const accessMode = parseAccessMode(raw)
  const allowedUsers = parseAllowedUsers(raw)

  if (accessMode === ACCESS_MODES.allowlist && allowedUsers.length === 0) {
    invalid('allowedUsers', 'a non-empty list when accessMode is "allowlist"')
  }
  if (accessMode !== ACCESS_MODES.allowlist && allowedUsers.length > 0) {
    invalid('allowedUsers', 'only valid with accessMode "allowlist"')
  }

  if (raw.outboundQuote !== undefined && raw.outboundQuote !== 'none') {
    invalid('outboundQuote', '"none" (outbound quote is not supported)')
  }

  const sendTimeoutMs = parseSendTimeout(raw)
  const webVersion = parseWebVersion(raw)

  return Object.freeze({
    authDir,
    accessMode,
    allowedUsers: Object.freeze(allowedUsers),
    sendTimeoutMs,
    ...(webVersion ? { webVersion } : {}),
  })
}
