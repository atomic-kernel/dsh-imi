// Inbound messages, as pure functions: decide whether one SDK message is
// ignored, is the backend-owned `/set-window-here` command, or is input for the
// core, and assemble the quote block (design §3.4, §3.5).

export interface Chat {
  scope: 'c2c' | 'group'
  targetId: string
}

/** The fields of the SDK's normalized inbound message that the backend reads. */
export interface QqMessage {
  kind?: string
  rawEventType?: string
  author?: { id?: string; isBot?: boolean }
  messageId?: string
  groupOpenid?: string
  content?: string
  refMsgIdx?: string
  msgElements?: Array<{ message_type?: number; content?: string }> | null
}

export type IgnoreReason = 'unsupported' | 'full-mode' | 'bot' | 'missing-fields' | 'not-allowed' | 'empty'

export type Parsed =
  | { action: 'ignore'; reason: IgnoreReason; sender?: string }
  | { action: 'command'; chat: Chat; msgId: string }
  | { action: 'input'; chat: Chat; msgId: string; sender: string; text: string }

export const SET_WINDOW_HERE = '/set-window-here'
/** Longest quoted text, in UTF-16 code units. */
const QUOTE_MAX_UNITS = 2000
/** `msg_elements` entry type of a quoted message (research [S35][S7]). */
const QUOTED_ELEMENT_TYPE = 103

export function sameChat(a: Chat, b: Chat): boolean {
  return a.scope === b.scope && a.targetId === b.targetId
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** The quoted text of a reply: the `message_type: 103` element, else the first element, like the reference decoder (research [S7]). */
function quotedText(msg: QqMessage): string {
  if (!nonEmpty(msg.refMsgIdx) || !Array.isArray(msg.msgElements)) return ''
  const elements = msg.msgElements
  const element = elements.find((item) => item?.message_type === QUOTED_ELEMENT_TYPE) ?? elements[0]
  const content = element?.content
  return typeof content === 'string' ? truncate(content.trim()) : ''
}

function truncate(text: string): string {
  if (text.length <= QUOTE_MAX_UNITS) return text
  let cut = QUOTE_MAX_UNITS - 1
  const last = text.charCodeAt(cut - 1)
  const next = text.charCodeAt(cut)
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1
  return `${text.slice(0, cut)}…`
}

/** `> ` on every quoted line (empty lines too, so the core can strip the block), then a newline before the body. */
function quoteBlock(msg: QqMessage): string {
  const text = quotedText(msg)
  if (text === '') return ''
  return `${text
    .split(/\r\n|\r|\n/)
    .map((line) => `> ${line}`)
    .join('\n')}\n`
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
  if (body === '') return { action: 'ignore', reason: 'empty' }

  const chat: Chat = { scope, targetId }
  if (body === SET_WINDOW_HERE) return { action: 'command', chat, msgId }
  return { action: 'input', chat, msgId, sender, text: `${quoteBlock(msg)}${body}` }
}
