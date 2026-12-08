// Credential and poll-state persistence for the WeChat backend.
//
// Credentials are read-only for the backend and written by login/login.mjs.
// State is a small JSON object (cursor + recent message ids) written atomically
// with mode 0600.

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { normalizeBaseUrl } from './api.mjs'

const TAG = '[dsh-imi:backend:wechat]'
export const MAX_SEEN_IDS = 500

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code })
}

function normalizeCredentials(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const botToken = nonEmptyString(raw.botToken)
  const botId = nonEmptyString(raw.botId) ?? nonEmptyString(raw.accountId)
  const accountId = nonEmptyString(raw.accountId) ?? botId
  const ownerUserId = nonEmptyString(raw.ownerUserId)
  const baseUrlRaw = nonEmptyString(raw.baseUrl)
  if (!botToken || !botId || !ownerUserId || !baseUrlRaw) return null
  let baseUrl
  try {
    baseUrl = normalizeBaseUrl(baseUrlRaw)
  } catch {
    return null
  }
  return {
    botToken,
    botId,
    accountId,
    ownerUserId,
    baseUrl,
    ...(nonEmptyString(raw.loggedInAt) ? { loggedInAt: nonEmptyString(raw.loggedInAt) } : {}),
  }
}

/** Read and validate the login script's credential file. Never logs values. */
export async function readTokenFile(tokenFile) {
  let text
  try {
    text = await readFile(tokenFile, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw codedError(
        'TOKEN_MISSING',
        `dsh-imi wechat: token file not found: ${tokenFile}; `
          + `run the login script first: node backends/wechat/login/login.mjs --out ${tokenFile}`,
      )
    }
    throw codedError(
      'TOKEN_INVALID',
      `dsh-imi wechat: token file could not be read: ${tokenFile}; run the login script again`,
    )
  }

  let raw
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    raw = null
  }
  const credentials = normalizeCredentials(raw)
  if (!credentials) {
    throw codedError(
      'TOKEN_INVALID',
      `dsh-imi wechat: invalid token file: ${tokenFile}; run the login script again`,
    )
  }
  return Object.freeze(credentials)
}

async function writeJsonAtomic(filePath, value) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, filePath)
    await chmod(filePath, 0o600)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** Atomic credential write used by the login script. */
export async function writeTokenFile(tokenFile, raw) {
  const credentials = normalizeCredentials(raw)
  if (!credentials) throw new TypeError('writeTokenFile: invalid credential fields')
  await writeJsonAtomic(tokenFile, credentials)
  return Object.freeze(credentials)
}

function emptyState() {
  return { getUpdatesBuf: '', seen: [] }
}

/**
 * Poll state store: load() returns `{ getUpdatesBuf, seen }`; save() replaces
 * the file atomically. A corrupt file degrades to an empty state with a warn.
 */
export function createStateStore({ filePath, logger, maxSeen = MAX_SEEN_IDS } = {}) {
  if (typeof filePath !== 'string' || !filePath) {
    throw new TypeError('createStateStore: filePath must be a non-empty string')
  }
  if (!Number.isInteger(maxSeen) || maxSeen <= 0) {
    throw new TypeError('createStateStore: maxSeen must be a positive integer')
  }

  let writeChain = Promise.resolve()

  const log = (level, message) => {
    try {
      logger?.[level]?.(`${TAG} ${message}`)
    } catch {
      // logging must never break the backend
    }
  }

  async function load() {
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState()
      log('warn', `state file could not be read (${error?.code ?? 'ERROR'}); starting from empty state`)
      return emptyState()
    }

    let raw
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      log('warn', 'state file is corrupt; starting from empty state')
      return emptyState()
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || typeof raw.getUpdatesBuf !== 'string'
      || !Array.isArray(raw.seen)
      || raw.seen.some((id) => typeof id !== 'string' || !id)) {
      log('warn', 'state file is corrupt; starting from empty state')
      return emptyState()
    }
    return {
      getUpdatesBuf: raw.getUpdatesBuf,
      seen: raw.seen.slice(-maxSeen),
    }
  }

  function save({ getUpdatesBuf = '', seen = [] } = {}) {
    const snapshot = {
      getUpdatesBuf: typeof getUpdatesBuf === 'string' ? getUpdatesBuf : '',
      seen: (Array.isArray(seen) ? seen : [])
        .filter((id) => typeof id === 'string' && id)
        .slice(-maxSeen),
    }
    const run = writeChain.then(() => writeJsonAtomic(filePath, snapshot))
    writeChain = run.catch(() => {})
    return run
  }

  async function flush() {
    try {
      await writeChain
    } catch {
      // save() failure is reported by the caller that awaited it.
    }
  }

  return Object.freeze({ load, save, flush, filePath })
}
