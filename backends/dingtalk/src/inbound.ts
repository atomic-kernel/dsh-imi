// dingtalk backend 的入站加工（设计 §4.2～§4.4）：把一条机器人回调的 data 对象按平台规则
// 过滤，解析成唯一可能进入核心的一条输入。纯函数，不做 I/O。

import { isRecord, nonEmpty, numOf, prop } from './util.js'

/** 一条通过全部平台规则过滤的入站消息。 */
export interface Inbound {
  /** 会话 id：窗口的身份（私聊与群聊都是它）。 */
  readonly conversationId: string
  /** 发送者 id：senderStaffId，缺失时为 senderId；两者都没有时为 null。白名单检查在 runtime 里做。 */
  readonly senderId: string | null
  /** 去掉首尾空白后的正文；设置了机器人显示名时，群聊正文里命中的 @名字 已被剔除。 */
  readonly body: string
  /** 引用块：每行以 "> " 开头，末尾带换行；没有引用时为空串。 */
  readonly quote: string
  /** 回调里的 sessionWebhook 原值；缺失时为空串，由 normalizeWebhook 校验。 */
  readonly webhook: string
  /** sessionWebhook 的过期时刻（毫秒时间戳）；回调没有给出或无法识别时为 null。 */
  readonly expiresAt: number | null
}

/** 引用块最多保留的 UTF-16 单元数。 */
export const QUOTE_MAX = 2000

/**
 * 按平台规则过滤并解析一条回调 data；任何一条不满足都返回 null（设计 §4.2）。
 * @param message - 回调 data 解析出来的对象。
 * @param botName - 机器人的显示名；非 null 时从群聊正文里剔除 @名字。默认 null，即不剔除。
 * @returns 入站消息，或 null。
 */
export function parseInbound(message: unknown, botName: string | null = null): Inbound | null {
  if (!isRecord(message)) return null

  const conversationType = String(prop(message, 'conversationType'))
  if (conversationType !== '1' && conversationType !== '2') return null
  const group = conversationType === '2'
  // 群聊只认平台的「是否在 @ 列表中」字段（设计 §4.3）。
  if (group && prop(message, 'isInAtList') !== true) return null

  const msgtype = prop(message, 'msgtype')
  if (typeof msgtype !== 'string' || msgtype.toLowerCase() !== 'text') return null
  const content = prop(prop(message, 'text'), 'content')
  if (typeof content !== 'string') return null

  const rawSenderId = nonEmpty(prop(message, 'senderId'))
  const botId = nonEmpty(prop(message, 'chatbotUserId'))
  if (botId !== null && rawSenderId === botId) return null // 机器人自己发的
  const senderId = nonEmpty(prop(message, 'senderStaffId')) ?? rawSenderId

  // 只在群聊里剔除 @名字；之后统一去掉首尾空白。
  const body = (group ? stripBotMention(content, botName) : content).trim()
  if (body === '') return null // 只 @ 不说话、只发表情
  const conversationId = nonEmpty(prop(message, 'conversationId'))
  if (conversationId === null) return null

  const rawWebhook = prop(message, 'sessionWebhook')
  return {
    conversationId,
    senderId,
    body,
    quote: quoteBlock(message),
    webhook: typeof rawWebhook === 'string' ? rawWebhook.trim() : '',
    expiresAt: expiryOf(prop(message, 'sessionWebhookExpiredTime')),
  }
}

/**
 * 从群聊正文里删除所有 `@botName`，其他人的 @ 保留。按字面匹配、大小写敏感；`@botName` 的前面不能
 * 紧跟字母、数字、汉字或下划线，后面必须是文本结尾或空白字符（`\s`，与核心解析斜杠命令时的分隔符相同）。
 * 所以 `foo@bot`、`a@bot.com`、`@bot2`、`@bot，你好` 里的 `@bot` 都不会被删掉。
 * botName 为 null 时原样返回。只做删除，不去掉首尾空白。
 */
export function stripBotMention(text: string, botName: string | null): string {
  if (botName === null) return text
  const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])@${escaped}(?=$|\\s)`, 'gu'), '')
}

/** 过期时刻：数字或数字字符串转成数字，其它情况为 null（未知）。 */
function expiryOf(value: unknown): number | null {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : numOf(value)
  return typeof number === 'number' && Number.isFinite(number) ? number : null
}

/**
 * 引用块（设计 §4.4）：`text.isReplyMsg === true` 且 `text.repliedMsg` 里能取到文字时，
 * 把被引用的文字变成 "> " 行；否则返回空串。字段是钉钉未公开的运行时字段，不存在就当没有引用。
 */
export function quoteBlock(message: unknown): string {
  const text = prop(message, 'text')
  if (!isRecord(text) || text.isReplyMsg !== true) return ''
  const raw = prop(prop(text, 'repliedMsg'), 'content')
  const content = normalizeRepliedContent(raw)
  if (content === null) return ''
  const extracted = nonEmpty(prop(content, 'text')) ?? richTextOf(prop(content, 'richText'))
  if (extracted === null) return ''
  const lines = truncate(extracted.replace(/\r\n?/g, '\n'), QUOTE_MAX).split('\n')
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  if (lines.length === 0) return ''
  return `${lines.map((line) => `> ${line}`).join('\n')}\n`
}

/**
 * `repliedMsg.content` 可能是对象、JSON 字符串或普通字符串（参考实现的夹具显示私聊是对象、
 * 群聊是 JSON 字符串）。归一化成对象；不是合法 JSON 对象时按普通字符串处理。
 */
function normalizeRepliedContent(content: unknown): Record<string, unknown> | null {
  if (isRecord(content)) return content
  if (typeof content !== 'string') return null
  const candidate = content.trim()
  if (candidate.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (isRecord(parsed)) return parsed
    } catch {
      // 不是合法 JSON：按普通字符串处理。
    }
  }
  return { text: content }
}

/** richText 数组里的文字条目，用换行连接；没有文字时为 null。不处理图片等条目。 */
function richTextOf(value: unknown): string | null {
  if (!Array.isArray(value)) return null
  const parts: string[] = []
  for (const entry of value) {
    let item: string | null = null
    if (typeof entry === 'string') item = nonEmpty(entry)
    else if (isRecord(entry)) {
      const inner = prop(entry, 'text')
      item = nonEmpty(inner) ?? nonEmpty(prop(inner, 'content'))
        ?? (String(prop(entry, 'type')).toLowerCase() === 'text' ? nonEmpty(prop(entry, 'content')) : null)
    }
    if (item !== null) parts.push(item)
  }
  return parts.length === 0 ? null : parts.join('\n')
}

/** 截断到 `max` 个 UTF-16 单元，不拆开代理对，末尾加省略号。 */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = max - 1
  const last = text.charCodeAt(cut - 1)
  const next = text.charCodeAt(cut)
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1
  return `${text.slice(0, cut)}…`
}
