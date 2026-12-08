// Pure inbound event analysis for Feishu `im.message.receive_v1`.
//
// Filters only textual user messages: direct chats are always addressed,
// group chats only when the platform mention list contains this bot. No
// network or core calls happen here.

import { quoteSourceId } from './quote.mjs'

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseContent(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Replace Feishu mention placeholders (`@_user_1`).
 *
 * The bot's own mention is removed; other users' mentions must stay visible
 * (backend contract §3), so they become `@name` when the event carries a name
 * and otherwise keep their placeholder key.
 */
export function stripMentionKeys(text, mentions, botOpenId) {
  if (typeof text !== 'string' || text === '') return ''
  const bot = nonEmptyString(botOpenId)
  const replacements = []
  for (const mention of Array.isArray(mentions) ? mentions : []) {
    const key = nonEmptyString(mention?.key)
    if (!key) continue
    const openId = nonEmptyString(mention?.id?.open_id) ?? nonEmptyString(mention?.open_id)
    // Without a known bot id there is no way to distinguish mentions; remove
    // the placeholders rather than leaking them into the model input.
    const isBot = bot === null ? true : openId === bot
    const name = nonEmptyString(mention?.name) ?? nonEmptyString(mention?.display_name)
    replacements.push({
      key,
      value: isBot ? '' : (name ? (name.startsWith('@') ? name : `@${name}`) : key),
    })
  }
  // Longest first so `@_user_10` is not partially eaten by `@_user_1`.
  replacements.sort((a, b) => b.key.length - a.key.length)
  let result = text
  for (const { key, value } of replacements) {
    result = result.split(key).join(value)
  }
  return result
}

/** True when the platform mention list contains the bot's open_id. */
export function mentionsBot(message, botOpenId) {
  const bot = nonEmptyString(botOpenId)
  if (!bot) return false
  for (const mention of Array.isArray(message?.mentions) ? message.mentions : []) {
    const openId = nonEmptyString(mention?.id?.open_id) ?? nonEmptyString(mention?.open_id)
    if (openId === bot) return true
  }
  return false
}

export function messageText(message, botOpenId) {
  const content = parseContent(message?.content)
  if (!content || typeof content.text !== 'string') return ''
  return stripMentionKeys(content.text, message.mentions, botOpenId).trim()
}

/**
 * Analyze one receive event.
 * @returns {{accepted: false, reason: string} | {
 *   accepted: true, chatType: string, chatId: string, threadId: string|null,
 *   lastMessageId: string, senderId: string, text: string, quoteSourceId: string,
 * }}
 */
export function analyzeInbound(event, { botOpenId, allowedUsers = [] } = {}) {
  const message = event?.message
  const sender = event?.sender
  if (!message || typeof message !== 'object') return { accepted: false, reason: 'malformed' }
  if (message.message_type !== 'text') return { accepted: false, reason: 'not-text' }
  if (sender?.sender_type !== 'user') return { accepted: false, reason: 'not-user' }

  const senderId = nonEmptyString(sender?.sender_id?.open_id)
  if (!senderId) return { accepted: false, reason: 'missing-sender' }
  if (botOpenId && senderId === botOpenId) return { accepted: false, reason: 'self' }

  const chatType = message.chat_type
  if (chatType !== 'p2p' && chatType !== 'group') {
    return { accepted: false, reason: 'unsupported-chat' }
  }
  const chatId = nonEmptyString(message.chat_id)
  const messageId = nonEmptyString(message.message_id)
  if (!chatId || !messageId) return { accepted: false, reason: 'missing-ids' }

  if (chatType === 'group' && !mentionsBot(message, botOpenId)) {
    return { accepted: false, reason: 'not-addressed' }
  }

  const allowlist = Array.isArray(allowedUsers) ? allowedUsers : []
  if (allowlist.length > 0 && !allowlist.includes(senderId)) {
    return { accepted: false, reason: 'not-allowed' }
  }

  const text = messageText(message, botOpenId)
  if (!text) return { accepted: false, reason: 'empty-text' }

  return {
    accepted: true,
    chatType,
    chatId,
    threadId: nonEmptyString(message.thread_id),
    lastMessageId: messageId,
    senderId,
    text,
    quoteSourceId: quoteSourceId(message),
  }
}
