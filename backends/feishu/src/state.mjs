// Recent message-id persistence for inbound dedupe.
//
// State is a small JSON object (`{ seen: ["om_..."] }`) written atomically
// with mode 0600. A missing or corrupt file degrades to an empty list; state
// problems never block inbound delivery.

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const TAG = '[dsh-imi:backend:feishu]'
export const MAX_SEEN_IDS = 1000

function normalizeSeen(ids, maxSeen) {
  const seen = []
  const set = new Set()
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || !id) continue
    if (set.has(id)) continue
    set.add(id)
    seen.push(id)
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
 * Seen-id store. load() returns recent ids (oldest first); save() replaces the
 * file atomically and serializes concurrent writes.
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
      if (error?.code === 'ENOENT') return []
      log('warn', `state file could not be read (${error?.code ?? 'ERROR'}); starting from empty state`)
      return []
    }

    let raw
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      log('warn', 'state file is corrupt; starting from empty state')
      return []
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.seen)) {
      log('warn', 'state file is corrupt; starting from empty state')
      return []
    }
    return normalizeSeen(raw.seen, maxSeen)
  }

  function save(ids) {
    const snapshot = { seen: normalizeSeen(ids, maxSeen) }
    const run = writeChain.then(() => writeJsonAtomic(filePath, snapshot))
    writeChain = run.catch(() => {})
    return run
  }

  async function flush() {
    try {
      await writeChain
    } catch {
      // save() reports its own failure to the caller that awaited it.
    }
  }

  return Object.freeze({ load, save, flush, filePath })
}
