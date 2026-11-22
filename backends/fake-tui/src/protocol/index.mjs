// fake-tui shared wire protocol. Used by the backend, the fake chat server, the
// TUI and the seed script. Zero dependencies, zero DSH imports.
//
// Framing: newline-delimited JSON (NDJSON) over TCP.
//   { t:'req', rid, type, data? }
//   { t:'res', rid, ok, data?, err? }
//   { t:'evt', e, data }

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 7474

export const LIMITS = Object.freeze({
  usernameMin: 3,
  usernameMax: 20,
  displayNameMin: 1,
  displayNameMax: 24,
  passwordMin: 4,
  passwordMax: 128,
  groupNameMin: 1,
  groupNameMax: 40,
  textMax: 4000,
  historyDefault: 50,
  historyMax: 200,
  mentionsMax: 20,
  frameMaxBytes: 1024 * 1024,
})

export const ERR = Object.freeze({
  BAD_FRAME: 'BAD_FRAME',
  BAD_REQUEST: 'BAD_REQUEST',
  UNAUTHORIZED: 'UNAUTHORIZED',
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  USERNAME_INVALID: 'USERNAME_INVALID',
  CREDENTIALS: 'CREDENTIALS',
  NOT_FOUND: 'NOT_FOUND',
  NOT_MEMBER: 'NOT_MEMBER',
  TEXT_INVALID: 'TEXT_INVALID',
  GROUP_NAME_INVALID: 'GROUP_NAME_INVALID',
  GROUP_MIN_MEMBERS: 'GROUP_MIN_MEMBERS',
  REPLY_INVALID: 'REPLY_INVALID',
  INTERNAL: 'INTERNAL',
})

export const USERNAME_RE = /^[a-z][a-z0-9_-]{2,19}$/
// Boundary-aware mention syntax; the same rule the server uses to resolve them.
export const MENTION_RE = /(^|[^\w@])@([a-z][a-z0-9_-]{2,19})/g

export function req(rid, type, data) {
  return data === undefined ? { t: 'req', rid, type } : { t: 'req', rid, type, data }
}

export function ok(rid, data) {
  return data === undefined ? { t: 'res', rid, ok: true } : { t: 'res', rid, ok: true, data }
}

export function fail(rid, code, message) {
  return { t: 'res', rid, ok: false, err: { code, message } }
}

export function evt(event, data) {
  return { t: 'evt', e: event, data }
}

export function encode(frame) {
  return JSON.stringify(frame) + '\n'
}

function badFrame(message) {
  return Object.assign(new Error(message), { code: ERR.BAD_FRAME })
}

/**
 * Incremental NDJSON decoder. Calls onFrame for each complete non-empty line.
 * Throws an error with code BAD_FRAME on oversized or invalid frames.
 */
export function createLineDecoder(onFrame, maxLineBytes = LIMITS.frameMaxBytes) {
  let buffer = ''
  return {
    push(chunk) {
      buffer += chunk
      if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes && !buffer.includes('\n')) {
        buffer = ''
        throw badFrame('frame too large')
      }
      let index
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        if (Buffer.byteLength(line, 'utf8') > maxLineBytes) throw badFrame('frame too large')
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          throw badFrame('invalid json frame')
        }
        onFrame(frame)
      }
    },
    reset() {
      buffer = ''
    },
  }
}

export function isValidUsername(value) {
  return typeof value === 'string' && USERNAME_RE.test(value)
}

/** Unique @username occurrences in their original order (max 20). */
export function parseMentionNames(text) {
  const names = []
  const seen = new Set()
  if (typeof text !== 'string') return names
  for (const match of text.matchAll(MENTION_RE)) {
    const name = match[2]
    if (seen.has(name)) continue
    seen.add(name)
    names.push(name)
    if (names.length >= LIMITS.mentionsMax) break
  }
  return names
}

/** Resolve @usernames against [{id,username,displayName}]; unknown names ignored. */
export function resolveMentions(text, members) {
  const byName = new Map(members.map((member) => [member.username, member.id]))
  return parseMentionNames(text)
    .map((name) => byName.get(name))
    .filter((id) => typeof id === 'string')
}

/** One-line preview used by reply quotes and list rows. */
export function previewText(text, max = 60) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max - 1) + '…'
}

/** Parse "host:port"; throws plain Error on invalid input. */
export function parseAddress(value) {
  if (typeof value !== 'string') throw new Error('expected host:port')
  const text = value.trim()
  if (!text) throw new Error('expected host:port')
  const index = text.lastIndexOf(':')
  if (index <= 0 || index === text.length - 1) throw new Error('expected host:port')
  const host = text.slice(0, index).trim()
  const port = Number(text.slice(index + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('expected host:port')
  }
  return { host, port }
}
