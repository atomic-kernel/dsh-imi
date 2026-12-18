// fake-tui wire protocol, shared by the backend, the fake chat server and the
// chat client. Pure: constants, types, codecs and small helpers. No I/O.
//
// Framing: newline-delimited JSON (NDJSON) over TCP.
//   { t: 'req', rid, type, data? }
//   { t: 'res', rid, ok: true, data? } | { t: 'res', rid, ok: false, err: { code, message } }
//   { t: 'evt', e, data }
// The full request / event surface is specified in docs/design/fake-tui.md §3.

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
  /** Max UTF-16 code units per message: the server's limit and the backend's segment size. */
  textMax: 4000,
  historyDefault: 50,
  historyMax: 200,
  mentionsMax: 20,
  frameMaxBytes: 1024 * 1024,
})

/** Error codes the server puts in a failed response. */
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
  REPLY_INVALID: 'REPLY_INVALID',
  INTERNAL: 'INTERNAL',
})

/** An error with a protocol error code. Server-side rule violations and client-side transport failures alike. */
export class ChatError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ChatError'
    this.code = code
  }
}

/** One line for a log: the code of a ChatError, otherwise just the message. */
export function errorReason(error: unknown): string {
  if (error instanceof ChatError) return `${error.code} ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

export interface Account {
  id: string
  username: string
  displayName: string
}

/** The message a message replies to: its id and its own text (never the reply chain). */
export interface ReplyRef {
  id: string
  text: string
}

export interface Message {
  id: string
  senderId: string
  senderUsername: string
  senderName: string
  text: string
  replyTo: ReplyRef | null
}

export interface GroupMessage extends Message {
  groupId: string
  /** Account ids of the group members the text mentions; resolved by the server. */
  mentions: string[]
}

export interface DirectMessage extends Message {
  conversationId: string
}

export interface Group {
  id: string
  name: string
}

export interface DirectConversation {
  /** `dm_<smaller accountId>_<larger accountId>`: the same for both participants. */
  id: string
  /** The other participant, from the viewer's perspective. */
  peer: Account
}

export interface ReqFrame {
  t: 'req'
  rid: string | null
  type: string
  data?: unknown
}

export type ResFrame =
  | { t: 'res'; rid: string | null; ok: true; data?: unknown }
  | { t: 'res'; rid: string | null; ok: false; err: { code: string; message: string } }

export interface EvtFrame {
  t: 'evt'
  e: string
  data: unknown
}

export function req(rid: string, type: string, data?: unknown): ReqFrame {
  return data === undefined ? { t: 'req', rid, type } : { t: 'req', rid, type, data }
}

export function encode(frame: unknown): string {
  return JSON.stringify(frame) + '\n'
}

export interface LineDecoder {
  /** Feed one chunk; calls `onFrame` for every complete frame it completes. */
  push(chunk: string): void
}

/**
 * Incremental NDJSON decoder over text chunks (the socket decodes UTF-8).
 * Blank lines are skipped and a trailing `\r` is tolerated. Throws a
 * ChatError with code BAD_FRAME on an oversized or unparsable frame.
 */
export function createLineDecoder(onFrame: (frame: unknown) => void, maxLineBytes = LIMITS.frameMaxBytes): LineDecoder {
  let buffer = ''
  return {
    push(chunk) {
      buffer += chunk
      if (!buffer.includes('\n') && Buffer.byteLength(buffer, 'utf8') > maxLineBytes) {
        buffer = ''
        throw new ChatError(ERR.BAD_FRAME, 'frame too large')
      }
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        if (Buffer.byteLength(line, 'utf8') > maxLineBytes) throw new ChatError(ERR.BAD_FRAME, 'frame too large')
        let frame: unknown
        try {
          frame = JSON.parse(line)
        } catch {
          throw new ChatError(ERR.BAD_FRAME, 'invalid json frame')
        }
        onFrame(frame)
      }
    },
  }
}

export const USERNAME_RE = /^[a-z][a-z0-9_-]{2,19}$/

// Mention syntax: `@username` preceded by start-of-text or a character that is
// neither a word character nor `@`. The server resolves mentions with this rule
// and the backend strips `@bot` with the same one, so their boundaries agree.
export const MENTION_RE = /(^|[^\w@])@([a-z][a-z0-9_-]{2,19})/g

export function isValidUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME_RE.test(value)
}

/** Usernames mentioned in `text`, unique, in order of first appearance, at most LIMITS.mentionsMax. */
export function mentionNames(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(MENTION_RE)) {
    if (!names.includes(match[2])) names.push(match[2])
    if (names.length >= LIMITS.mentionsMax) break
  }
  return names
}

/** Parse "host:port"; throws a plain Error on invalid input. */
export function parseAddress(value: unknown): { host: string; port: number } {
  const text = typeof value === 'string' ? value.trim() : ''
  const index = text.lastIndexOf(':')
  const host = index > 0 ? text.slice(0, index).trim() : ''
  const port = Number(text.slice(index + 1))
  if (index <= 0 || index === text.length - 1 || host === '' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('expected host:port')
  }
  return { host, port }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
