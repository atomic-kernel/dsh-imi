// Pure inbound helpers: turn what arrives from the chat server into the text
// the core receives, and tell valid event payloads from malformed ones.

import { isRecord, MENTION_RE, type DirectConversation, type DirectMessage, type GroupMessage } from './protocol/index.js'

/**
 * Remove every `@username` token from `text`. Mentions are found with the same
 * boundary rule the server uses to resolve them, so `@bot2` or `foo@bot` stay.
 */
export function stripMention(text: string, username: string): string {
  let out = ''
  let last = 0
  for (const match of text.matchAll(MENTION_RE)) {
    if (match[2] !== username) continue
    const at = match.index + match[1].length
    out += text.slice(last, at)
    last = at + 1 + username.length
  }
  return out + text.slice(last)
}

/** Quote block for a reply: every line prefixed with `> `, closed by a newline. Empty when there is nothing to quote. */
export function quoteBlock(text: string | null | undefined): string {
  if (!text) return ''
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n') + '\n'
}

export function isAllowed(allowedUsers: readonly string[], username: unknown): boolean {
  return allowedUsers.length === 0 || (typeof username === 'string' && allowedUsers.includes(username))
}

function hasStrings(value: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((key) => typeof value[key] === 'string')
}

export function isGroupMessage(value: unknown): value is GroupMessage {
  return (
    isRecord(value) &&
    hasStrings(value, ['id', 'senderId', 'senderUsername', 'text', 'groupId']) &&
    Array.isArray(value.mentions) &&
    value.mentions.every((mention) => typeof mention === 'string')
  )
}

/** Direct messages carry no `mentions`: the server does not resolve them in DMs. */
export function isDirectMessage(value: unknown): value is DirectMessage {
  return isRecord(value) && hasStrings(value, ['id', 'senderId', 'senderUsername', 'text', 'conversationId'])
}

export function isConversation(value: unknown): value is DirectConversation {
  return isRecord(value) && typeof value.id === 'string'
}
