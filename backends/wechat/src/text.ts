// Pure functions for the text that crosses between WeChat and the core.
//
// Inbound: extract the body of a message, build the `> ` quote block, recognize
// the backend-owned command, read the media references of an `item_list`
// (design §13.3). Outbound: rewrite `<` so the WeChat client does not swallow
// the rest of the line (design §7.3).
//
// Message and reference objects come straight from platform JSON, so every
// field is read defensively.
//
// The CDN address checks live here too (not in `api.ts`, which imports this
// module): both the inbound parser and the upload client need them.

/** A non-array object (platform JSON is never a class instance). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A platform id as a string: non-empty strings are trimmed, finite numbers stringified. */
export function idString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? null : trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

// ---- media references (design §13.3) ----

/** The only host media is ever downloaded from or uploaded to (research §9.2 / §9.3). */
export const CDN_HOST = 'novac2c.cdn.weixin.qq.com'
/** The CDN base every download / upload URL is built on when the platform does not give a full one. */
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

/** A media item that is downloaded: an image (type 2) or a file (type 4). */
export interface DownloadableRef {
  kind: 'image' | 'file'
  /** The 128-bit AES key; `null` when the platform gave none in a usable encoding (download fails → placeholder). */
  aesKey: Uint8Array | null
  /** The trusted download URL; `null` when there is neither a trusted `full_url` nor an `encrypt_query_param`. */
  url: string | null
  /** `file_item.file_name`; images have no meaningful name. */
  name?: string
  /** `file_item.len`, the plaintext size in bytes (a local pre-check, design §13.4). */
  size?: number
}

/** A video item (type 5): never downloaded, only announced in the bubble (lead decision 1). */
export interface VideoRef {
  kind: 'video'
}

/** One media item of a message, in `item_list` order. */
export type MediaRef = DownloadableRef | VideoRef

/**
 * Parse a CDN URL the platform handed over. Only `https` on exactly `CDN_HOST`,
 * default port, no credentials, and the path a `download` (`/c2c/…`) or an
 * `upload` (exactly `/c2c/upload`) may use is trusted; anything else is `null`
 * and the caller treats the media as undownloadable (research §9.2).
 */
export function trustedCdnUrl(value: string, kind: 'download' | 'upload'): URL | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  const pathOk = kind === 'download' ? url.pathname.startsWith('/c2c/') : url.pathname === '/c2c/upload'
  if (url.protocol !== 'https:' || url.hostname !== CDN_HOST || url.port !== '' || url.username !== '' || url.password !== '' || !pathOk) {
    return null
  }
  url.hash = ''
  return url
}

/**
 * The download URL of a `media` object: its `full_url` when trusted, else the CDN
 * address built from `encrypt_query_param`, else `null`.
 */
export function cdnDownloadUrl(media: unknown): string | null {
  if (!isRecord(media)) return null
  const full = nonEmptyString(media.full_url)
  if (full !== null) return trustedCdnUrl(full, 'download')?.toString() ?? null
  const param = nonEmptyString(media.encrypt_query_param)
  if (param === null) return null
  return `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(param)}`
}

const HEX_KEY = /^[0-9a-fA-F]{32}$/
const BASE64_STRICT = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * The 128-bit key of a media item, in either encoding the platform uses
 * (research §9.2): `image_item.aeskey` is bare hex; `media.aes_key` is base64
 * of the 16 raw bytes, or base64 of the 32-character hex string. `null` when
 * neither form decodes.
 */
export function parseAesKey(hex: unknown, base64: unknown): Uint8Array | null {
  if (typeof hex === 'string' && HEX_KEY.test(hex)) return Buffer.from(hex, 'hex')
  if (typeof base64 !== 'string' || base64.length % 4 !== 0 || !BASE64_STRICT.test(base64)) return null
  const raw = Buffer.from(base64, 'base64')
  if (raw.length === 16) return raw
  if (raw.length === 32) {
    const inner = raw.toString('latin1')
    if (HEX_KEY.test(inner)) return Buffer.from(inner, 'hex')
  }
  return null
}

/**
 * The media of a message, one entry per item in `item_list` order: type 2 →
 * image, type 4 → file, type 5 → video. Text, voice and anything else is not
 * media here (the text and the transcript are the body). An item without a
 * usable `media` still yields a reference, with `url: null` / `aesKey: null`,
 * so that the bubble keeps a placeholder where the user saw an attachment.
 */
export function mediaRefs(items: unknown): MediaRef[] {
  if (!Array.isArray(items)) return []
  const refs: MediaRef[] = []
  for (const item of items) {
    if (!isRecord(item)) continue
    if (item.type === 2 && isRecord(item.image_item)) {
      const image = item.image_item
      refs.push({
        kind: 'image',
        aesKey: parseAesKey(image.aeskey, isRecord(image.media) ? image.media.aes_key : undefined),
        url: cdnDownloadUrl(image.media),
      })
    } else if (item.type === 4 && isRecord(item.file_item)) {
      const file = item.file_item
      const name = nonEmptyString(file.file_name)
      const len = typeof file.len === 'string' || typeof file.len === 'number' ? Number(file.len) : Number.NaN
      refs.push({
        kind: 'file',
        aesKey: parseAesKey(undefined, isRecord(file.media) ? file.media.aes_key : undefined),
        url: cdnDownloadUrl(file.media),
        ...(name === null ? {} : { name }),
        ...(Number.isSafeInteger(len) && len >= 0 ? { size: len } : {}),
      })
    } else if (item.type === 5) {
      refs.push({ kind: 'video' })
    }
  }
  return refs
}

/**
 * The text a user sent: every text item in order, joined with newlines; when
 * there is no text item, the WeChat transcript of the first voice item that has
 * one. `''` when the message carries no text at all (image, file, video, voice
 * without a transcript).
 */
export function extractBody(message: unknown): string {
  if (!isRecord(message) || !Array.isArray(message.item_list)) return ''
  const texts: string[] = []
  let voice: string | null = null
  for (const item of message.item_list) {
    if (!isRecord(item)) continue
    if (item.type === 1) {
      const text = isRecord(item.text_item) ? nonEmptyString(item.text_item.text) : null
      if (text !== null) texts.push(text)
    } else if (item.type === 3 && voice === null) {
      voice = isRecord(item.voice_item) ? nonEmptyString(item.voice_item.text) : null
    }
  }
  if (texts.length > 0) return texts.join('\n')
  return voice ?? ''
}

/** The first `ref_msg` snapshot on a message, attached to one of its items. */
function findRefMsg(message: unknown): Record<string, unknown> | null {
  if (!isRecord(message) || !Array.isArray(message.item_list)) return null
  for (const item of message.item_list) {
    if (isRecord(item) && isRecord(item.ref_msg)) return item.ref_msg
  }
  return null
}

const QUOTE_MAX = 1000

/** Cut to at most `max` UTF-16 code units without splitting a surrogate pair; `…` marks a cut. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = max - 1
  const last = text.charCodeAt(cut - 1)
  const next = text.charCodeAt(cut)
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1
  return `${text.slice(0, cut)}…`
}

/**
 * The quoted text of a message, or `''` when it quotes nothing usable.
 *
 * Sources, in order: the referenced item's text, its voice transcript, the
 * reference title, then `sentTexts` keyed by the referenced message id (the
 * WeChat client may send only the id of a quoted bot message).
 */
export function quotedText(message: unknown, sentTexts: ReadonlyMap<string, string>): string {
  const ref = findRefMsg(message)
  if (ref === null) return ''
  const item = isRecord(ref.message_item) ? ref.message_item : {}
  const text = isRecord(item.text_item) ? nonEmptyString(item.text_item.text) : null
  const voice = isRecord(item.voice_item) ? nonEmptyString(item.voice_item.text) : null
  const direct = text ?? voice ?? nonEmptyString(ref.title)
  if (direct !== null) return direct
  const msgId = idString(item.msg_id)
  return msgId === null ? '' : sentTexts.get(msgId) ?? ''
}

/**
 * The quote text for a message, as the core expects a quote bubble's text (newlines normalised,
 * trailing blank lines dropped, no `> ` prefix — the core quotes it itself). `''` when there is nothing to quote.
 */
export function quoteText(message: unknown, sentTexts: ReadonlyMap<string, string>): string {
  const raw = quotedText(message, sentTexts)
  if (raw === '') return ''
  const lines = truncate(raw.replace(/\r\n?/g, '\n'), QUOTE_MAX).split('\n')
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  return lines.join('\n')
}

/** `/set-window-here` exactly, ignoring surrounding whitespace (backends/README.md §4). */
export function isWindowCommand(body: string): boolean {
  return body.trim() === '/set-window-here'
}

/** `<` becomes the full-width `＜` (U+FF1C): the WeChat client treats `<` as the start of a tag. */
export function escapeAngleBrackets(text: string): string {
  return text.replace(/</g, '＜')
}
