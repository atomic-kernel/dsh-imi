// Discord inbound normalization (docs/design/discord.md §3.3–§3.5).
//
// Pure functions: shape/type/sender filtering, DM vs guild handling, the
// `@bot` decision from the `mentions` array, bot mention stripping and quote
// assembly. Deduplication, allowedUsers, window pinning and core delivery
// belong to runtime.ts.

/** The subset of the Gateway message object this backend reads (all optional). */
export interface DiscordMessage {
  id?: unknown
  channel_id?: unknown
  guild_id?: unknown
  type?: unknown
  author?: unknown
  webhook_id?: unknown
  content?: unknown
  mentions?: unknown
  message_reference?: unknown
  referenced_message?: unknown
  [key: string]: unknown
}

export interface Inbound {
  messageId: string
  /** Window identity and send target. */
  channelId: string
  senderId: string
  /** True for a DM. */
  direct: boolean
  /** Body with the bot mention removed (guild only), trimmed; used for command matching. */
  body: string
  /** Quote block ending in a newline; '' when there is no quote. */
  quote: string
}

/** Message types that carry user text: default, reply, thread starter message. */
const ACCEPTED_TYPES: ReadonlySet<unknown> = new Set([0, 19, 21])

/** Maximum quote length in UTF-16 code units (docs/design/discord.md §5.3). */
export const MAX_QUOTE_LENGTH = 1000

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A snowflake as a string; Discord sends them as strings, integers are tolerated. */
export function idString(value: unknown): string | null {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return null
}

function mentionsBot(mentions: unknown, botId: string): boolean {
  if (!Array.isArray(mentions)) return false
  return mentions.some((entry) => isRecord(entry) && idString(entry.id) === botId)
}

/** Remove every `<@botId>` / `<@!botId>` mention from a guild message body. */
export function stripBotMention(text: string, botId: string): string {
  return text.split(`<@${botId}>`).join('').split(`<@!${botId}>`).join('')
}

/** Truncate to `max` UTF-16 code units without splitting a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = max - 1
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1
  return `${text.slice(0, cut)}…`
}

/**
 * Build the `> ` quote block from a referenced message snapshot.
 * Returns '' when the snapshot has no usable text.
 */
export function buildQuote(referencedMessage: unknown): string {
  const content = isRecord(referencedMessage) ? referencedMessage.content : undefined
  if (typeof content !== 'string' || content.trim() === '') return ''
  const text = truncate(content.replace(/\r\n?/g, '\n'), MAX_QUOTE_LENGTH)
  const lines = text.split('\n')
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
  return lines.length === 0 ? '' : `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

/**
 * Normalize one MESSAGE_CREATE payload into the single text bubble that may
 * enter the core. Returns null for every filtered message.
 */
export function normalizeInbound(message: unknown, botId: string): Inbound | null {
  if (!isRecord(message)) return null
  const messageId = idString(message.id)
  const channelId = idString(message.channel_id)
  const author = message.author
  const senderId = isRecord(author) ? idString(author.id) : null
  if (messageId === null || channelId === null || senderId === null) return null

  if (!ACCEPTED_TYPES.has(message.type)) return null
  // Bots (including this bot and ephemeral interaction responses) and webhooks
  // are not user input.
  if ((isRecord(author) && author.bot === true) || senderId === botId) return null
  if (message.webhook_id !== undefined && message.webhook_id !== null) return null

  const direct = message.guild_id === undefined || message.guild_id === null
  if (!direct && !mentionsBot(message.mentions, botId)) return null

  if (typeof message.content !== 'string') return null
  const body = (direct ? message.content : stripBotMention(message.content, botId)).trim()
  if (body === '') return null

  return {
    messageId,
    channelId,
    senderId,
    direct,
    body,
    quote: buildQuote(message.referenced_message),
  }
}
