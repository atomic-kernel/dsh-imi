/**
 * Shared wire protocol for the mock office chat and the DSH bridge.
 *
 * Framing: newline-delimited JSON (NDJSON) over TCP. Every frame is one line.
 * Client frames:  { t: 'req', rid, type, data? }
 * Server replies: { t: 'res', rid, ok, data?, err? }
 * Server events:  { t: 'evt', e, data }
 *
 * The same protocol is transport-agnostic on purpose: the TUI client and the
 * DSH bridge both speak it, and later adapters (Telegram, Slack, ...) only need
 * to map their native events onto these frames.
 */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 7474;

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
});

export const USERNAME_RE = /^[a-z][a-z0-9_-]{2,19}$/;
export const MENTION_RE = /(^|[^\w@])@([a-z][a-z0-9_-]{2,19})/g;

/** Stable error codes shared by server and clients. */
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
});

/** One request frame. */
export function req(rid, type, data) {
  return { t: 'req', rid, type, ...(data === undefined ? {} : { data }) };
}

/** One successful reply frame. */
export function ok(rid, data) {
  return { t: 'res', rid, ok: true, ...(data === undefined ? {} : { data }) };
}

/** One error reply frame. */
export function fail(rid, code, message) {
  return { t: 'res', rid, ok: false, err: { code, message } };
}

/** One server-pushed event frame. */
export function evt(event, data) {
  return { t: 'evt', e: event, data };
}

/** Serialize one frame to an NDJSON line. */
export function encode(frame) {
  return JSON.stringify(frame) + '\n';
}

/**
 * Incremental NDJSON decoder. Feed it chunks; it calls `onFrame` per complete
 * line and ignores blank lines. Oversized lines are rejected by the caller via
 * the returned error object.
 */
export function createLineDecoder(onFrame, maxLineBytes = 1024 * 1024) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes && !buffer.includes('\n')) {
        const error = new Error('frame too large');
        error.code = ERR.BAD_FRAME;
        buffer = '';
        throw error;
      }
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          const error = new Error('invalid json frame');
          error.code = ERR.BAD_FRAME;
          throw error;
        }
        onFrame(frame);
      }
    },
    reset() {
      buffer = '';
    },
  };
}

/** True when a string is a valid account username. */
export function isValidUsername(name) {
  return typeof name === 'string' && USERNAME_RE.test(name);
}

/** Extract unique @username occurrences in their original order. */
export function parseMentionNames(text) {
  const names = [];
  const seen = new Set();
  if (typeof text !== 'string') return names;
  for (const match of text.matchAll(MENTION_RE)) {
    const name = match[2];
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= LIMITS.mentionsMax) break;
  }
  return names;
}

/**
 * Resolve @usernames against a member list.
 * `members` is `[{ id, username, displayName }]`. Unknown names are ignored;
 * the caller decides whether that is an error.
 */
export function resolveMentions(text, members) {
  const byName = new Map(members.map((m) => [m.username, m.id]));
  return parseMentionNames(text)
    .map((name) => byName.get(name))
    .filter((id) => typeof id === 'string');
}

/** One-line preview used by reply quotes and group lists. */
export function previewText(text, max = 60) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1) + '…';
}

/** Normalize a host:port string. */
export function parseAddress(value, fallback = `${DEFAULT_HOST}:${DEFAULT_PORT}`) {
  const text = String(value ?? '').trim() || fallback;
  const index = text.lastIndexOf(':');
  if (index === -1) return { host: text, port: Number(fallback.split(':')[1]) };
  return { host: text.slice(0, index) || DEFAULT_HOST, port: Number(text.slice(index + 1)) };
}
