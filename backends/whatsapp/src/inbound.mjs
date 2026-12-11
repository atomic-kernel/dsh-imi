// WhatsApp inbound normalization.
//
// Pure functions: JID/account aliases, self-chat detection, system-event
// filtering, access policy, group mention detection, mention stripping and
// quote assembly. The runtime owns dedupe, the pinned window and core delivery.
//
// The mention-stripped, trimmed live body is returned separately from the
// assembled text so the runtime can match the backend-owned /set-window-here
// command BEFORE quote assembly (contract §15).

export const DEFAULT_MAX_QUOTE_CHARS = 500

const MESSAGE_WRAPPER_KEYS = Object.freeze([
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Canonicalize a WhatsApp user JID; strips a `:device` suffix and maps c.us. */
export function normalizeJid(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  const at = text.lastIndexOf('@')
  if (at <= 0) return null
  const rawUser = text.slice(0, at)
  const server = text.slice(at + 1)
  const user = rawUser.split(':')[0]
  if (!/^\d{1,32}$/.test(user)) return null
  let normalizedServer
  if (server === 's.whatsapp.net' || server === 'c.us') normalizedServer = 's.whatsapp.net'
  else if (server === 'lid') normalizedServer = 'lid'
  else return null
  return `${user}@${normalizedServer}`
}

/** Canonicalize a chat JID (user or group); status/broadcast/newsletter are rejected. */
export function normalizeRemoteJid(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (!text) return null
  if (text === 'status@broadcast' || text.endsWith('@broadcast')
    || text.endsWith('@newsletter')) return null
  if (text.endsWith('@g.us')) {
    const user = text.slice(0, -'@g.us'.length)
    if (!user || /[\s@]/.test(user)) return null
    return `${user}@g.us`
  }
  return normalizeJid(text)
}

function addAccountJid(set, value) {
  const jid = normalizeJid(value)
  if (jid) set.add(jid)
}

/**
 * Build the linked account aliases from socket.user / auth creds.
 * Returns { jids, userParts } or null when no valid identity exists.
 */
export function buildAccountContext(user) {
  if (!isRecord(user)) return null
  const jids = new Set()
  addAccountJid(jids, user.id)
  addAccountJid(jids, user.lid)
  const phone = typeof user.phoneNumber === 'number' && Number.isSafeInteger(user.phoneNumber)
    ? String(user.phoneNumber)
    : nonEmptyString(user.phoneNumber)
  if (phone && /^\d{5,32}$/.test(phone)) jids.add(`${phone}@s.whatsapp.net`)
  if (jids.size === 0) return null
  const userParts = [...new Set([...jids].map((jid) => jid.split('@')[0]))]
  return Object.freeze({
    jids: Object.freeze([...jids]),
    userParts: Object.freeze(userParts),
  })
}

/** Unwrap ephemeral/view-once/document-with-caption envelopes (max 5 levels). */
export function unwrapMessage(content) {
  let current = content
  for (let depth = 0; depth < 5 && isRecord(current); depth += 1) {
    const key = MESSAGE_WRAPPER_KEYS.find((candidate) => (
      isRecord(current[candidate]) && isRecord(current[candidate].message)
    ))
    if (!key) break
    current = current[key].message
  }
  return current
}

/** contextInfo can live on several text/media message shapes. */
export function messageContext(content) {
  if (!isRecord(content)) return null
  return content.extendedTextMessage?.contextInfo
    ?? content.imageMessage?.contextInfo
    ?? content.videoMessage?.contextInfo
    ?? content.documentMessage?.contextInfo
    ?? null
}

/** First non-empty text candidate: conversation, extended text, media caption. */
export function extractText(content) {
  if (!isRecord(content)) return ''
  const candidates = [
    content.conversation,
    content.extendedTextMessage?.text,
    content.imageMessage?.caption,
    content.videoMessage?.caption,
    content.documentMessage?.caption,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate
  }
  return ''
}

function isSystemStub(rawMessage) {
  return Number.isInteger(rawMessage?.messageStubType) && rawMessage.messageStubType !== 0
}

/** Remove all `@<account user part>` mentions, preserving other text. */
export function stripAccountMentions(text, userParts) {
  if (typeof text !== 'string' || text === '' || !Array.isArray(userParts) || userParts.length === 0) {
    return text
  }
  const parts = new Set(userParts)
  return text.replace(/(^|[^A-Za-z0-9_@])@(\d+)(?![A-Za-z0-9_])/g, (match, prefix, digits) => (
    parts.has(digits) ? prefix : match
  ))
}

function truncate(text, maxChars) {
  if (!Number.isInteger(maxChars) || maxChars <= 0 || text.length <= maxChars) return text
  let cut = maxChars - 1
  if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1)) && isLowSurrogate(text.charCodeAt(cut))) {
    cut -= 1
  }
  return `${text.slice(0, cut)}…`
}

/**
 * Build a quoted block (one "> " line per source line) ending in a newline.
 * Returns '' when the quoted snapshot has no usable text.
 */
export function buildQuote(context, { maxChars = DEFAULT_MAX_QUOTE_CHARS } = {}) {
  if (!isRecord(context) || !isRecord(context.quotedMessage)) return ''
  const quoted = unwrapMessage(context.quotedMessage)
  const raw = extractText(quoted)
  if (!raw) return ''
  const text = truncate(raw.replace(/\r\n?/g, '\n'), maxChars)
  const lines = text.split('\n')
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  if (lines.length === 0) return ''
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

function normalizeSenderJids(values) {
  return [...new Set(values.map((value) => normalizeJid(value)).filter(Boolean))]
}

/**
 * Normalize one raw Baileys message into the single text that may enter core.
 * Returns null for filtered messages.
 */
export function normalizeInbound(rawMessage, {
  account,
  accessMode = 'self-only',
  allowedUsers = [],
} = {}) {
  if (!isRecord(rawMessage) || !isRecord(rawMessage.key)) return null
  if (!isRecord(account) || !Array.isArray(account.jids) || !Array.isArray(account.userParts)) {
    return null
  }

  const key = rawMessage.key
  const remoteJid = normalizeRemoteJid(key.remoteJid)
  if (!remoteJid) return null
  const messageId = nonEmptyString(key.id)
  if (!messageId) return null
  if (isSystemStub(rawMessage)) return null

  const group = remoteJid.endsWith('@g.us')
  const fromMe = key.fromMe === true
  const alternateRemote = normalizeJid(key.remoteJidAlt)
  const accountJids = new Set(account.jids)
  const selfChat = fromMe && !group
    && (accountJids.has(remoteJid) || (alternateRemote !== null && accountJids.has(alternateRemote)))
  if (fromMe && !selfChat) return null

  const content = unwrapMessage(rawMessage.message)
  if (!isRecord(content)) return null
  const context = messageContext(content)
  const rawBody = extractText(content)
  if (!rawBody) return null

  let senderJids
  if (group) {
    senderJids = normalizeSenderJids([key.participant, key.participantAlt])
    if (senderJids.length === 0) return null
  } else if (!fromMe) {
    senderJids = normalizeSenderJids([remoteJid, alternateRemote])
  } else {
    senderJids = [...account.jids]
  }

  if (!selfChat) {
    if (accessMode === 'self-only') return null
    if (accessMode === 'allowlist') {
      const allowed = new Set(allowedUsers)
      if (!senderJids.some((jid) => allowed.has(jid))) return null
    } else if (accessMode !== 'open') {
      return null
    }
  }

  if (group) {
    const mentioned = Array.isArray(context?.mentionedJid)
      && context.mentionedJid.some((jid) => {
        const normalized = normalizeJid(jid)
        return normalized !== null && accountJids.has(normalized)
      })
    if (!mentioned) return null
  }

  let body = rawBody
  if (group) body = stripAccountMentions(body, account.userParts)
  body = body.trim()
  if (!body) return null

  return {
    remoteJid,
    messageId,
    kind: selfChat ? 'self' : group ? 'group' : 'direct',
    senderJids,
    body,
    text: `${buildQuote(context)}${body}`,
  }
}
