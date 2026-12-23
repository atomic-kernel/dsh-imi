// Inbound messages, as pure functions: decide whether one SDK message is
// ignored, is the backend-owned `/set-window-here` command, or is input for the
// core; map attachments to media references and pick out the quoted message
// (design §3.4, §3.5, §12.3, §12.5).

export interface Chat {
  scope: 'c2c' | 'group'
  targetId: string
}

/** One entry of an event's `attachments[]` (research [S54][S56]). */
export interface QqAttachment {
  url?: string
  content_type?: string
  filename?: string
  size?: number
  /** ASR transcription the platform attaches to voice messages. */
  asr_refer_text?: string
}

/** One entry of `msg_elements[]`; `attachments` carries the media of a quoted message (research [S54]). */
export interface QqMsgElement {
  message_type?: number
  content?: string
  attachments?: QqAttachment[] | null
}

/** The fields of the SDK's normalized inbound message that the backend reads. */
export interface QqMessage {
  kind?: string
  rawEventType?: string
  author?: { id?: string; isBot?: boolean }
  messageId?: string
  groupOpenid?: string
  content?: string
  attachments?: QqAttachment[] | null
  refMsgIdx?: string
  msgElements?: QqMsgElement[] | null
}

export type IgnoreReason = 'unsupported' | 'full-mode' | 'bot' | 'missing-fields' | 'not-allowed' | 'empty'

/**
 * A media item of one message, in the order the platform listed it. `url === null`
 * means there is nothing to download: for image / file that is a failed download
 * (a placeholder); voice and video are never downloaded, they only leave a line of text.
 */
export interface MediaRef {
  kind: 'image' | 'file' | 'voice' | 'video'
  url: string | null
  name?: string
  mediaType?: string
  /** Voice only: the platform's ASR text (`asr_refer_text`), when it is non-empty. */
  text?: string
}

/** The quoted message: its text first (possibly cut, possibly empty), then its attachments. `null` when there is nothing to quote. */
export interface Quote {
  text: string
  attachments: MediaRef[]
}

export type Parsed =
  | { action: 'ignore'; reason: IgnoreReason; sender?: string }
  | { action: 'command'; chat: Chat; msgId: string }
  | { action: 'input'; chat: Chat; msgId: string; sender: string; text: string; attachments: MediaRef[]; quote: Quote | null }

export const SET_WINDOW_HERE = '/set-window-here'
/** Longest quoted text, in UTF-16 code units. */
const QUOTE_MAX_UNITS = 2000
/** `msg_elements` entry type of a quoted message (research [S35][S7]). */
const QUOTED_ELEMENT_TYPE = 103

export function sameChat(a: Chat, b: Chat): boolean {
  return a.scope === b.scope && a.targetId === b.targetId
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Attachments → media references, in order: `image/*` is read into bytes, `voice`
 * and `video/*` are not downloaded (they leave a line of text), everything else
 * (`file`, a missing or unknown `content_type`) is staged as a file (design §12.3).
 */
export function mediaRefs(attachments: readonly QqAttachment[] | null | undefined): MediaRef[] {
  const refs: MediaRef[] = []
  for (const item of attachments ?? []) {
    const url = nonEmpty(item.url) ?? null
    const name = nonEmpty(item.filename)
    const type = nonEmpty(item.content_type) ?? ''
    if (type === 'voice') {
      const text = nonEmpty(item.asr_refer_text?.trim())
      refs.push({ kind: 'voice', url: null, ...(text === undefined ? {} : { text }) })
    } else if (type.startsWith('video/')) {
      refs.push({ kind: 'video', url: null })
    } else if (type.startsWith('image/')) {
      refs.push({ kind: 'image', url, mediaType: type, ...(name === undefined ? {} : { name }) })
    } else {
      refs.push({ kind: 'file', url, name: name ?? 'file' })
    }
  }
  return refs
}

/** The quoted message of a reply: the `message_type: 103` element, else the first element, like the reference decoder (research [S7]).
 *  Returned raw (newlines normalised) — the core quotes it as its own bubble (contract §6). */
export function quoteOf(msg: QqMessage): Quote | null {
  if (!nonEmpty(msg.refMsgIdx) || !Array.isArray(msg.msgElements)) return null
  const elements = msg.msgElements
  const element = elements.find((item) => item?.message_type === QUOTED_ELEMENT_TYPE) ?? elements[0]
  if (!element) return null
  const text = typeof element.content === 'string' ? truncate(element.content.trim()).replace(/\r\n|\r/gu, '\n') : ''
  const attachments = mediaRefs(element.attachments)
  return text === '' && attachments.length === 0 ? null : { text, attachments }
}

function truncate(text: string): string {
  if (text.length <= QUOTE_MAX_UNITS) return text
  let cut = QUOTE_MAX_UNITS - 1
  const last = text.charCodeAt(cut - 1)
  const next = text.charCodeAt(cut)
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1
  return `${text.slice(0, cut)}…`
}


export function parseInbound(msg: QqMessage, allowedUsers: readonly string[]): Parsed {
  const kind = msg.kind
  const type = msg.rawEventType
  let scope: Chat['scope']
  if (kind === 'c2c' && type === 'C2C_MESSAGE_CREATE') scope = 'c2c'
  else if (kind === 'group' && type === 'GROUP_AT_MESSAGE_CREATE') scope = 'group'
  else if (kind === 'group' && type === 'GROUP_MESSAGE_CREATE') return { action: 'ignore', reason: 'full-mode' }
  else return { action: 'ignore', reason: 'unsupported' }

  if (msg.author?.isBot === true) return { action: 'ignore', reason: 'bot' }

  // The platform strips the @bot prefix from GROUP_AT_MESSAGE_CREATE itself (research [S33]).
  const sender = nonEmpty(msg.author?.id)
  const targetId = scope === 'group' ? nonEmpty(msg.groupOpenid) : sender
  const msgId = nonEmpty(msg.messageId)
  if (sender === undefined || targetId === undefined || msgId === undefined) {
    return { action: 'ignore', reason: 'missing-fields' }
  }
  if (allowedUsers.length > 0 && !allowedUsers.includes(sender)) {
    return { action: 'ignore', reason: 'not-allowed', sender }
  }

  const body = (typeof msg.content === 'string' ? msg.content : '').trim()
  const attachments = mediaRefs(msg.attachments)
  const quote = quoteOf(msg)
  if (body === '' && attachments.length === 0 && quote === null) return { action: 'ignore', reason: 'empty' }

  const chat: Chat = { scope, targetId }
  if (body === SET_WINDOW_HERE) return { action: 'command', chat, msgId }
  return { action: 'input', chat, msgId, sender, text: body, attachments, quote }
}
