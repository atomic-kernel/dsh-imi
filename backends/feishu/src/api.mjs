// Thin typed wrappers over the Feishu SDK calls used by the backend.
//
// Nothing here logs or persists data. API errors are coded and only carry the
// platform code/message; request bodies and credentials are never included.

const BOT_INFO_URL = '/open-apis/bot/v3/info/'
const MAX_ERROR_MESSAGE_CHARS = 160

export const RATE_LIMIT_CODES = Object.freeze(new Set([230020, 230006]))

export class FeishuApiError extends Error {
  constructor(code, message, { providerCode, cause } = {}) {
    super(message, { cause })
    this.name = 'FeishuApiError'
    this.code = code
    if (providerCode !== undefined) this.providerCode = providerCode
  }
}

export function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function safeMessage(value) {
  const text = nonEmptyString(value)
  if (!text) return ''
  return text.length > MAX_ERROR_MESSAGE_CHARS ? `${text.slice(0, MAX_ERROR_MESSAGE_CHARS)}…` : text
}

function normalizeCode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value)
  return value
}

function rejected(operation, response) {
  const code = normalizeCode(response?.code)
  const message = safeMessage(response?.msg ?? response?.message)
  const providerCode = typeof code === 'number' ? code : undefined
  return new FeishuApiError(
    'REJECTED',
    `${operation} failed (code ${code === undefined || code === '' ? 'unknown' : code}`
      + `${message ? `: ${message}` : ''})`,
    { providerCode },
  )
}

function assertOk(operation, response) {
  if (!response || typeof response !== 'object') {
    throw new FeishuApiError('INVALID_RESPONSE', `${operation} returned no response`)
  }
  if (normalizeCode(response.code) !== 0) throw rejected(operation, response)
  return response
}

/**
 * Run a promise with a hard timeout. The timer is unref'd so an abandoned SDK
 * call cannot keep the process alive after the deadline.
 */
export function withTimeout(promise, timeoutMs, { code = 'TIMEOUT', message = 'operation timed out' } = {}) {
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) return Promise.resolve(promise)
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new FeishuApiError(code, message))
    }, timeoutMs)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * Read the bot identity through the generic client request API. The bot
 * `open_id` is required for the group mention check.
 */
export async function fetchBotInfo(client, { timeoutMs } = {}) {
  if (!client || typeof client.request !== 'function') {
    throw new FeishuApiError('INVALID_CLIENT', 'feishu client.request is unavailable')
  }
  const response = await withTimeout(
    Promise.resolve().then(() => client.request({ method: 'GET', url: BOT_INFO_URL })),
    timeoutMs,
    { code: 'BOT_INFO_TIMEOUT', message: 'bot info request timed out' },
  )
  const body = assertOk('bot info', response)
  const bot = body.bot ?? body.data?.bot ?? {}
  const openId = nonEmptyString(bot.open_id)
  if (!openId) {
    throw new FeishuApiError('BOT_INFO_INCOMPLETE', 'bot info is missing open_id')
  }
  return Object.freeze({
    openId,
    name: nonEmptyString(bot.app_name) ?? nonEmptyString(bot.bot_name) ?? '',
  })
}

/** Fetch one message for inbound quote assembly. Returns `items[0]` or null. */
export async function fetchMessageItem(client, messageId, { timeoutMs } = {}) {
  const id = nonEmptyString(messageId)
  if (!id) throw new TypeError('fetchMessageItem: messageId is required')
  const messageApi = client?.im?.v1?.message
  if (!messageApi || typeof messageApi.get !== 'function') {
    throw new FeishuApiError('INVALID_CLIENT', 'feishu message.get is unavailable')
  }
  const response = await withTimeout(
    Promise.resolve().then(() => messageApi.get({ path: { message_id: id } })),
    timeoutMs,
    { code: 'QUOTE_TIMEOUT', message: 'quoted message request timed out' },
  )
  const body = assertOk('message.get', response)
  const items = body.data?.items ?? body.items
  if (!Array.isArray(items) || items.length === 0) return null
  return items[0] ?? null
}

/** Create a text message in a chat. */
export async function sendCreate(client, chatId, text) {
  const response = await client.im.v1.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: chatId,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    },
  })
  return sendResult(response)
}

/** Reply to a message; `inThread` keeps topic messages inside their topic. */
export async function sendReply(client, messageId, text, { inThread = false } = {}) {
  const data = {
    msg_type: 'text',
    content: JSON.stringify({ text }),
    ...(inThread ? { reply_in_thread: true } : {}),
  }
  const response = await client.im.v1.message.reply({
    path: { message_id: messageId },
    data,
  })
  return sendResult(response)
}

/** Normalize a create/reply response. Only `code === 0` counts as delivered. */
export function sendResult(response) {
  const code = normalizeCode(response?.code)
  if (code === 0) return { ok: true, code: 0, message: '' }
  return {
    ok: false,
    code: typeof code === 'number' ? code : null,
    message: safeMessage(response?.msg ?? response?.message),
  }
}

export function isRateLimited(code) {
  return RATE_LIMIT_CODES.has(Number(code))
}
