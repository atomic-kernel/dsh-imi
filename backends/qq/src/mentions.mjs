// Pure QQ mention helpers.
//
// QQ group content uses `<@!openid>` tokens. Only platform mention metadata or
// a token whose openid is one of the bot ids counts as addressed; a literal
// "@bot" in the text never does. DM text is not mention-processed.

const MENTION_RE = /<@!?([^>\s]+)>/g

function idSet(botIds) {
  if (botIds instanceof Set) return botIds
  const set = new Set()
  if (Array.isArray(botIds)) {
    for (const id of botIds) {
      if (typeof id === 'string' && id) set.add(id)
      else if (typeof id === 'number') set.add(String(id))
    }
  }
  return set
}

function addId(set, value) {
  if (typeof value === 'string' && value) set.add(value)
  else if (typeof value === 'number') set.add(String(value))
}

function mentionsOf(msg) {
  const top = Array.isArray(msg?.mentions) ? msg.mentions : []
  const raw = Array.isArray(msg?.raw?.mentions) ? msg.raw.mentions : []
  return top.length > 0 ? top : raw
}

function textOf(msg) {
  const values = []
  if (typeof msg?.content === 'string') values.push(msg.content)
  if (typeof msg?.raw?.content === 'string' && msg.raw.content !== msg?.content) {
    values.push(msg.raw.content)
  }
  return values
}

function mentionIds(entry) {
  const values = [entry?.id, entry?.user_openid, entry?.member_openid, entry?.openid]
  const ids = []
  for (const value of values) {
    if (typeof value === 'string' && value) ids.push(value)
    else if (typeof value === 'number') ids.push(String(value))
  }
  return ids
}

/**
 * Self ids known from platform metadata: only `is_you` marks this bot. These
 * ids drive addressed detection and self-mention stripping; another bot's
 * `bot: true` mention must never make a message addressed to us.
 */
export function collectBotIds(msg) {
  const ids = []
  for (const entry of mentionsOf(msg)) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.is_you !== true) continue
    ids.push(...mentionIds(entry))
  }
  return ids
}

/** Other bots' mention ids: stripped from the visible body, never addressed. */
export function collectOtherBotIds(msg) {
  const ids = []
  for (const entry of mentionsOf(msg)) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.is_you === true || entry.bot !== true) continue
    ids.push(...mentionIds(entry))
  }
  return ids
}

/** Add all bot ids from ready/resumed payloads (`data.user.id`). */
export function collectReadyBotIds(data, target = new Set()) {
  const user = data?.user
  addId(target, user?.id)
  addId(target, user?.user_openid)
  addId(target, data?.user_id)
  return target
}

/** c2c = always addressed; group = real @bot only. */
export function isAddressed(msg, botIds) {
  if (!msg || typeof msg !== 'object') return false
  if (msg.kind === 'c2c') return true
  if (msg.kind !== 'group') return false

  if (msg.rawEventType === 'GROUP_AT_MESSAGE_CREATE') return true

  for (const entry of mentionsOf(msg)) {
    if (entry && entry.is_you === true) return true
  }

  const ids = idSet(botIds)
  if (ids.size === 0) return false
  for (const text of textOf(msg)) {
    MENTION_RE.lastIndex = 0
    for (const match of text.matchAll(MENTION_RE)) {
      if (ids.has(match[1])) return true
    }
  }
  return false
}

/**
 * Remove every `<@!id>` token belonging to one of `botIds`; other users'
 * mention tokens and literal "@name" text are left untouched.
 */
export function stripBotMentions(content, botIds) {
  if (typeof content !== 'string' || content === '') return ''
  const ids = idSet(botIds)
  if (ids.size === 0) return content
  MENTION_RE.lastIndex = 0
  return content.replace(MENTION_RE, (token, id) => (ids.has(id) ? '' : token))
}
