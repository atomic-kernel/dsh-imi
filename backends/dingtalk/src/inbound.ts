// dingtalk backend 的入站加工（设计 §4.2～§4.4、§13.3、§13.5）：把一条机器人回调的 data 对象按平台规则
// 过滤，解析成唯一可能进入核心的一条输入（正文 + 媒体引用 + 引用快照）。纯函数，不做 I/O；下载在 runtime 里。

import { isRecord, nonEmpty, numOf, prop } from './util.js'

/**
 * 一条消息里的一个媒体项。`downloadCode === null`：回调没给下载码，由下载阶段按失败占位。
 * `name` 只有文件有（回调 `content.fileName`）。
 */
export interface MediaRef {
  readonly kind: 'image' | 'file'
  readonly downloadCode: string | null
  readonly name?: string
}

/** 被引用消息的快照：text 已归一 / 截断（§4.4），media 是它的图片 / 文件（语音 / 视频 / 卡片不算）。 */
export interface Quote {
  readonly text: string
  readonly media: readonly MediaRef[]
}

/** 一条通过全部平台规则过滤的入站消息。 */
export interface Inbound {
  /** 会话 id：窗口的身份（私聊与群聊都是它）；群聊出站媒体的 openConversationId。 */
  readonly conversationId: string
  /** 发送者 id：senderStaffId，缺失时为 senderId；两者都没有时为 null。白名单检查在 runtime 里做。 */
  readonly senderId: string | null
  /** 去掉首尾空白后的正文；设置了机器人显示名时，群聊正文里命中的 @名字 已被剔除。纯媒体消息为空串。 */
  readonly body: string
  /** 正文媒体，顺序见设计 §13.3；下载前只是引用。 */
  readonly media: readonly MediaRef[]
  /** 被引用消息；没有可用引用时 null。 */
  readonly quote: Quote | null
  /** 回调里的 sessionWebhook 原值；缺失时为空串，由 normalizeWebhook 校验。 */
  readonly webhook: string
  /** sessionWebhook 的过期时刻（毫秒时间戳）；回调没有给出或无法识别时为 null。 */
  readonly expiresAt: number | null
  /** 是否群聊。 */
  readonly group: boolean
  /** 回调的 senderStaffId 原值（不回退 senderId）；单聊出站媒体的目标。 */
  readonly userId: string | null
  /** 回调的 robotCode；下载 / 上传后的发送都要它。 */
  readonly robotCode: string | null
}

/** 引用文字最多保留的 UTF-16 单元数。 */
export const QUOTE_MAX = 2000

/** 进入输入的消息类型；video 与其它类型忽略（设计 §13.3）。 */
const INPUT_MSGTYPES = new Set(['text', 'picture', 'richtext', 'file', 'audio'])

/** 被引用消息里不下载媒体的类型（设计 §13.5）。 */
const NO_DOWNLOAD_MSGTYPES = new Set(['voice', 'audio', 'video', 'interactivecard', 'chatrecord'])

/** 语音转写正文的前缀：让模型知道这段文字来自钉钉的语音识别。 */
export const VOICE_TRANSCRIPT_PREFIX = '[语音转写] '

/**
 * 按平台规则过滤并解析一条回调 data；任何一条不满足都返回 null（设计 §4.2、§13.3）。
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

  const rawMsgtype = prop(message, 'msgtype')
  if (typeof rawMsgtype !== 'string') return null
  const msgtype = rawMsgtype.toLowerCase()
  if (!INPUT_MSGTYPES.has(msgtype)) return null
  const content = parseContent(prop(message, 'content'))
  const media = mediaOf(msgtype, content)

  let rawBody: string
  switch (msgtype) {
    case 'text': {
      const text = prop(prop(message, 'text'), 'content')
      rawBody = typeof text === 'string' ? text : ''
      break
    }
    case 'richtext':
      rawBody = richTextOf(prop(content, 'richText')) ?? ''
      break
    case 'audio': {
      const recognition = nonEmpty(prop(content, 'recognition'))
      rawBody = recognition === null ? '' : `${VOICE_TRANSCRIPT_PREFIX}${recognition}`
      break
    }
    default:
      rawBody = '' // picture / file：没有正文
  }

  const rawSenderId = nonEmpty(prop(message, 'senderId'))
  const botId = nonEmpty(prop(message, 'chatbotUserId'))
  if (botId !== null && rawSenderId === botId) return null // 机器人自己发的
  const senderId = nonEmpty(prop(message, 'senderStaffId')) ?? rawSenderId

  // 只在群聊里剔除 @名字；之后统一去掉首尾空白。
  const body = (group ? stripBotMention(rawBody, botName) : rawBody).trim()
  const quote = quoteOf(message)
  if (body === '' && media.length === 0 && quote === null) return null // 只 @ 不说话、只发表情、无转写的语音（引用也没内容）
  const conversationId = nonEmpty(prop(message, 'conversationId'))
  if (conversationId === null) return null

  const rawWebhook = prop(message, 'sessionWebhook')
  return {
    conversationId,
    senderId,
    body,
    media,
    quote,
    webhook: typeof rawWebhook === 'string' ? rawWebhook.trim() : '',
    expiresAt: expiryOf(prop(message, 'sessionWebhookExpiredTime')),
    group,
    userId: nonEmpty(prop(message, 'senderStaffId')),
    robotCode: nonEmpty(prop(message, 'robotCode')),
  }
}

/**
 * 消息的 `content`：官方示例是对象，原生 file 夹具是 JSON 字符串（研究 §9.2）。归一化成对象；
 * 缺失、或字符串不是合法 JSON 对象时为 null。
 */
export function parseContent(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 媒体的下载码：`downloadCode` 优先，其次 richText 图片条目的 `pictureDownloadCode`（研究 §9.2）。 */
export function downloadCodeOf(value: unknown): string | null {
  return nonEmpty(prop(value, 'downloadCode')) ?? nonEmpty(prop(value, 'pictureDownloadCode'))
}

/**
 * msgtype + content → 媒体引用；对正文与引用快照都适用（设计 §13.3 / §13.5）。缺下载码仍产出
 * （`downloadCode: null`），留给下载阶段占位。
 */
export function mediaOf(msgtype: string, content: Record<string, unknown> | null): MediaRef[] {
  if (msgtype === 'picture') return [{ kind: 'image', downloadCode: downloadCodeOf(content) }]
  if (msgtype === 'file') {
    const name = nonEmpty(prop(content, 'fileName'))
    return [{ kind: 'file', downloadCode: downloadCodeOf(content), ...(name === null ? {} : { name }) }]
  }
  if (msgtype !== 'richtext' || content === null) return []
  const richText = prop(content, 'richText')
  if (!Array.isArray(richText)) return []
  const refs: MediaRef[] = []
  for (const entry of richText) {
    if (!isRecord(entry)) continue
    const type = String(prop(entry, 'type') ?? prop(entry, 'msgType')).toLowerCase()
    if (type === 'picture') refs.push({ kind: 'image', downloadCode: downloadCodeOf(entry) })
  }
  return refs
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
 * 被引用消息（设计 §4.4、§13.5；合同 §6）：`text.isReplyMsg === true` 且 `text.repliedMsg` 里能取到
 * 文字或图片 / 文件时返回快照，否则 null。文字不加 `> `——核心给 quote 气泡加前缀。
 * 字段是钉钉未公开的运行时字段，不存在就当没有引用。
 */
export function quoteOf(message: unknown): Quote | null {
  const text = prop(message, 'text')
  if (!isRecord(text) || text.isReplyMsg !== true) return null
  const replied = prop(text, 'repliedMsg')
  if (!isRecord(replied)) return null
  const msgtype = (nonEmpty(prop(replied, 'msgType')) ?? nonEmpty(prop(replied, 'msgtype')) ?? '').toLowerCase()
  const content = normalizeRepliedContent(prop(replied, 'content'))
  if (content === null) return null
  const media = NO_DOWNLOAD_MSGTYPES.has(msgtype) ? [] : mediaOf(msgtype, content)
  const extracted = nonEmpty(prop(content, 'text')) ?? richTextOf(prop(content, 'richText'))
  let quoted = ''
  if (extracted !== null) {
    const lines = truncate(extracted.replace(/\r\n?/g, '\n'), QUOTE_MAX).split('\n')
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
    quoted = lines.join('\n')
  }
  return quoted === '' && media.length === 0 ? null : { text: quoted, media }
}

/**
 * `repliedMsg.content` 可能是对象、JSON 字符串或普通字符串（参考实现的夹具显示私聊是对象、
 * 群聊是 JSON 字符串）。归一化成对象；不是合法 JSON 对象的字符串按普通字符串（被引用的文字）处理。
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
      const type = String(prop(entry, 'type') ?? prop(entry, 'msgType')).toLowerCase()
      item = nonEmpty(inner) ?? nonEmpty(prop(inner, 'content'))
        ?? (type === 'text' ? nonEmpty(prop(entry, 'content')) : null)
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
