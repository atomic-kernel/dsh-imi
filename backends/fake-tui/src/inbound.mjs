// Pure inbound helpers: bot-mention stripping, quote assembly, allowlist checks.

import { MENTION_RE } from './protocol/index.mjs'

/**
 * Remove every valid mention token of `username` from `text`.
 * Token boundaries follow the shared MENTION_RE so `@bot2`, `foo@bot` and
 * other users' mentions are left alone.
 */
export function stripBotMention(text, username) {
  if (typeof text !== 'string') return ''
  if (!username) return text
  const re = new RegExp(MENTION_RE.source, 'g')
  let out = ''
  let last = 0
  for (const match of text.matchAll(re)) {
    if (match[2] !== username) continue
    const at = match.index + match[1].length
    out += text.slice(last, at)
    last = at + 1 + username.length
  }
  out += text.slice(last)
  return out
}

/** '' when there is no usable preview; otherwise one "> line" per line. */
export function buildQuote(replyTo) {
  if (!replyTo || typeof replyTo.text !== 'string') return ''
  const text = replyTo.text
  if (text.trim() === '') return ''
  const lines = text.split('\n').map((line) => `> ${line}`)
  return `${lines.join('\n')}\n`
}

/** Quote block (optional) followed directly by the body. */
export function assembleInbound(body, replyTo) {
  return `${buildQuote(replyTo)}${body}`
}

export function isAllowedSender(allowedUsers, username) {
  if (!Array.isArray(allowedUsers) || allowedUsers.length === 0) return true
  return typeof username === 'string' && allowedUsers.includes(username)
}

export function isBotMention(mentions, botId) {
  return Array.isArray(mentions) && mentions.includes(botId)
}
