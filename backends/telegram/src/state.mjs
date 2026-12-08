// Telegram poll-state persistence: long-poll cursor + recent update ids.
//
// The state file is a small JSON object written atomically with mode 0600.
// A missing file means "no cursor yet" (startup then asks Telegram for the
// latest update); a corrupt file degrades to empty state with a warning.

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const TAG = '[dsh-imi:backend:telegram]'
export const MAX_SEEN_IDS = 1000

function emptyState() {
  return { cursor: null, seen: [] }
}

function validCursor(value) {
  return value === null || (Number.isSafeInteger(value) && value >= 0)
}

function normalizeSeen(raw, maxSeen) {
  if (!Array.isArray(raw)) return null
  const seen = []
  for (const value of raw) {
    if (!Number.isSafeInteger(value) || value < 0) return null
    seen.push(value)
  }
  return seen.slice(-maxSeen)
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

/**
 * Poll state store: load() returns `{ cursor, seen }`; save() replaces the file
 * atomically. save() calls are serialized so concurrent writes cannot interleave.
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
      log('warn', `state file could not be read (${error?.code ?? 'ERROR'}); starting empty`)
      return emptyState()
    }

    let raw
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      log('warn', 'state file is corrupt; starting empty')
      return emptyState()
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !validCursor(raw.cursor ?? null)) {
      log('warn', 'state file is corrupt; starting empty')
      return emptyState()
    }
    const seen = normalizeSeen(raw.seen ?? [], maxSeen)
    if (seen === null) {
      log('warn', 'state file is corrupt; starting empty')
      return emptyState()
    }
    return { cursor: raw.cursor ?? null, seen }
  }

  function save({ cursor = null, seen = [] } = {}) {
    if (!validCursor(cursor)) return Promise.reject(new TypeError('state cursor is invalid'))
    const seenList = normalizeSeen(Array.isArray(seen) ? seen : [], maxSeen)
    if (seenList === null) return Promise.reject(new TypeError('state seen list is invalid'))
    const snapshot = { cursor, seen: seenList }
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
