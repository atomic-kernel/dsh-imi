// Pure functions for the text that crosses between WeChat and the core.
//
// Inbound: extract the body of a message, build the `> ` quote block, recognize
// the backend-owned command. Outbound: rewrite `<` so the WeChat client does not
// swallow the rest of the line (design §7.3).
//
// Message and reference objects come straight from platform JSON, so every
// field is read defensively.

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
 * The quote block for a message: every line prefixed with `> `, ending with a
 * newline so the body follows directly. `''` when there is nothing to quote.
 */
export function quoteBlock(message: unknown, sentTexts: ReadonlyMap<string, string>): string {
  const raw = quotedText(message, sentTexts)
  if (raw === '') return ''
  const lines = truncate(raw.replace(/\r\n?/g, '\n'), QUOTE_MAX).split('\n')
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  if (lines.length === 0) return ''
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

/** `/set-window-here` exactly, ignoring surrounding whitespace (backends/README.md §4). */
export function isWindowCommand(body: string): boolean {
  return body.trim() === '/set-window-here'
}

/** `<` becomes the full-width `＜` (U+FF1C): the WeChat client treats `<` as the start of a tag. */
export function escapeAngleBrackets(text: string): string {
  return text.replace(/</g, '＜')
}
