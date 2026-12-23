// 入站消息的纯函数（设计 §3.2–§3.5、§14.3、§14.5）：JID 归一、账号别名、拆包装、取正文、
// 识别媒体、判定 @、剔除 @、取引用、识别命令，以及把它们串起来的入站过滤。
//
// Baileys 的消息在这里一律按 unknown 处理，逐层读取；不依赖 Baileys 的类型。
// 有状态的部分（去重集合、窗口、日志）在 runtime.ts。

export const QUOTE_MAX = 1000
const SET_WINDOW_HERE = '/set-window-here'
const WRAPPER_KEYS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
] as const
const CONTEXT_KEYS = ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage', 'audioMessage', 'stickerMessage', 'ptvMessage'] as const
const PHONE_DIGITS = /^\d{5,32}$/
/** 不下载、只留一行占位的消息类型（设计 §14.3）。 */
const NOTICE_TEXT: Readonly<Record<string, string>> = {
  videoMessage: '[视频]',
  ptvMessage: '[视频]',
  audioMessage: '[语音]',
  stickerMessage: '[贴纸]',
  locationMessage: '[位置]',
  liveLocationMessage: '[位置]',
  contactMessage: '[联系人]',
  contactsArrayMessage: '[联系人]',
}

import { isRecord } from './util.js'

export interface Account {
  /** 登录账号的 JID 别名（归一后）。 */
  readonly jids: ReadonlySet<string>
  /** 这些 JID 的数字部分；群里正文里的 `@<数字>` 与之相同的要剔除。 */
  readonly userParts: ReadonlySet<string>
}

export type InboundResult =
  | { readonly action: 'ignore' }
  /** 发送者不在名单里，也不是所有者；由 runtime 记日志。 */
  | { readonly action: 'reject'; readonly chat: string; readonly senderJids: readonly string[] }
  | {
    readonly action: 'accept'
    /** 归一后的聊天 JID：群是 `<id>@g.us`，私聊是对方的用户 JID。 */
    readonly chat: string
    readonly id: string
    readonly kind: 'self' | 'direct' | 'group'
    /** 剔除 @ 并去掉首尾空白后的正文。 */
    readonly body: string
    /** 正文的媒体，按它们在消息里的位置；WhatsApp 一条消息最多一个媒体。 */
    readonly media: readonly MediaRef[]
    /** 被引用的消息；没有可取的内容时为 null（合同 §6：引用缺失时省略）。 */
    readonly quote: Quote | null
  }

/**
 * 一条消息里的一个媒体（设计 §14.2）。下载由 runtime 做：image 整读成字节，file 以流交给 stage，
 * notice 不下载、在气泡里留一行文字。
 */
export type MediaRef =
  | { readonly kind: 'image'; readonly mediaType: string; readonly name?: string } // imageMessage，或 documentMessage 且 mimetype 以 image/ 开头
  | { readonly kind: 'file'; readonly mediaType: string | undefined; readonly name: string } // 其它 documentMessage
  | { readonly kind: 'notice'; readonly text: string } // 视频 / 语音 / 贴纸 / 位置 / 联系人：不下载

/** 被引用的消息（设计 §14.5）：文字已按 §3.5 归一 / 截断（可为空串），media 是它的媒体，两者皆空时 quoteOf 返回 null。 */
export interface Quote {
  readonly text: string
  readonly media: readonly MediaRef[]
  /** 被引用消息的 id 与作者（`contextInfo.stanzaId` / `participant`）：runtime 用它们拼下载用的 key。 */
  readonly stanzaId: string | undefined
  readonly participant: string | undefined
  /** 被引用消息的内容快照（`contextInfo.quotedMessage` 原样，含包装）：下载时作为 message。 */
  readonly content: unknown
}

export interface InboundOptions {
  account: Account
  /** 归一成 JID 的名单（parseBackendConfig 的结果）。 */
  allowedUsers: readonly string[]
  /** 已经处理过或由本 backend 发出的消息 id。 */
  recentIds: ReadonlySet<string>
}

const IGNORE: InboundResult = Object.freeze({ action: 'ignore' }) as InboundResult

function subRecord(value: unknown, key: string): Record<string, unknown> | null {
  const child = isRecord(value) ? value[key] : undefined
  return isRecord(child) ? child : null
}

/**
 * 归一一个用户 JID：去掉设备后缀（`:2`）、转成小写，`@c.us` 当作 `@s.whatsapp.net`。
 * 只接受 `<数字>@s.whatsapp.net`、`<数字>@c.us`、`<数字>@lid`，其它返回 null。
 */
export function normalizeJid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const at = value.lastIndexOf('@')
  if (at <= 0) return null
  const user = value.slice(0, at).split(':')[0]!
  const server = value.slice(at + 1).toLowerCase()
  if (!/^\d{1,32}$/.test(user)) return null
  if (server === 's.whatsapp.net' || server === 'c.us') return `${user}@s.whatsapp.net`
  if (server === 'lid') return `${user}@lid`
  return null
}

/** 归一聊天 JID：群（`<id>@g.us`）或用户 JID；状态、频道等返回 null。 */
export function normalizeChatJid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (text.endsWith('@g.us')) {
    const id = text.slice(0, -'@g.us'.length)
    return id !== '' && !/[\s@]/.test(id) ? text : null
  }
  return normalizeJid(text)
}

/**
 * 登录账号的 JID 别名，取自 `socket.user` 的 `id`、`lid`、`phoneNumber`。
 * 一个有效 JID 都没有时返回 null。
 */
export function buildAccount(user: unknown): Account | null {
  if (!isRecord(user)) return null
  const jids = new Set<string>()
  for (const value of [user.id, user.lid, user.phoneNumber]) {
    const jid = normalizeJid(value) ?? (typeof value === 'string' && PHONE_DIGITS.test(value) ? `${value}@s.whatsapp.net` : null)
    if (jid !== null) jids.add(jid)
  }
  if (jids.size === 0) return null
  const userParts = new Set([...jids].map((jid) => jid.split('@')[0]!))
  return Object.freeze({ jids, userParts })
}

/** 拆掉临时消息、一次查看、带说明文字的文档等包装（最多 5 层），取出真正的消息内容。 */
export function unwrapContent(content: unknown): unknown {
  let current = content
  for (let depth = 0; depth < 5; depth += 1) {
    if (!isRecord(current)) break
    const key = WRAPPER_KEYS.find((candidate) => subRecord(current, candidate)?.message !== undefined)
    if (key === undefined) break
    current = subRecord(current, key)!.message
  }
  return current
}

/** 取消息内容上的 `contextInfo`（@ 名单、被引用的消息）。 */
export function contextInfoOf(content: unknown): Record<string, unknown> | null {
  for (const key of CONTEXT_KEYS) {
    const context = subRecord(content, key)?.contextInfo
    if (isRecord(context)) return context
  }
  return null
}

/** 取文字：普通文本、带格式或引用的文本、图片/视频/文档的说明文字；都没有时返回空字符串。 */
export function extractText(content: unknown): string {
  const candidates: unknown[] = [isRecord(content) ? content.conversation : undefined]
  candidates.push(subRecord(content, 'extendedTextMessage')?.text)
  for (const key of ['imageMessage', 'videoMessage', 'documentMessage']) {
    candidates.push(subRecord(content, key)?.caption)
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return ''
}

/** MIME 类型：小写、去掉 `;` 后的参数；缺失时为 undefined。 */
function normalizeMime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const mime = value.split(';')[0]!.trim().toLowerCase()
  return mime === '' ? undefined : mime
}

/**
 * 拆包装后的内容里的媒体（设计 §14.3）：一条消息最多一个媒体。图片（含 mimetype 以 image/ 开头的文档）
 * 是 image，其它文档是 file，视频 / 语音 / 贴纸 / 位置 / 联系人是 notice；投票、模板、按钮、相册预告等
 * 没有媒体，返回空数组。
 */
export function mediaKind(content: unknown): MediaRef[] {
  if (!isRecord(content)) return []
  const image = subRecord(content, 'imageMessage')
  if (image !== null) return [{ kind: 'image', mediaType: normalizeMime(image.mimetype) ?? 'image/jpeg' }]
  const document = subRecord(content, 'documentMessage')
  if (document !== null) {
    const mediaType = normalizeMime(document.mimetype)
    const name = typeof document.fileName === 'string' && document.fileName !== '' ? document.fileName : undefined
    if (mediaType?.startsWith('image/')) return [{ kind: 'image', mediaType, name }]
    return [{ kind: 'file', mediaType, name: name ?? 'file' }]
  }
  for (const [key, text] of Object.entries(NOTICE_TEXT)) {
    if (isRecord(content[key])) return [{ kind: 'notice', text }]
  }
  return []
}

/** 平台的 @ 名单里是否有登录账号。只看 `contextInfo.mentionedJid`，不看正文。 */
export function mentionsAccount(contextInfo: Record<string, unknown> | null, account: Account): boolean {
  const mentioned = contextInfo?.mentionedJid
  if (!Array.isArray(mentioned)) return false
  return mentioned.some((jid) => {
    const normalized = normalizeJid(jid)
    return normalized !== null && account.jids.has(normalized)
  })
}

/**
 * 删除正文中所有 `@<登录账号的数字>`，其它人的 `@` 保留。`@` 前面不能紧挨字母、数字、
 * 下划线或另一个 `@`，后面不能紧挨字母、数字、下划线，这样不会误删 `foo@1234567890.com`。
 */
export function stripAccountMentions(text: string, account: Account): string {
  return text.replace(/(^|[^A-Za-z0-9_@])@(\d+)(?![A-Za-z0-9_])/g, (match: string, before: string, digits: string) =>
    account.userParts.has(digits) ? before : match,
  )
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = max - 1
  if (cut > 0 && isHighSurrogate(text.charCodeAt(cut - 1)) && isLowSurrogate(text.charCodeAt(cut))) cut -= 1
  return `${text.slice(0, cut)}…`
}

/**
 * 被引用消息的文字：换行归一、去掉尾部空行、限长；原样返回（不加 `> `，核心给 quote 气泡加前缀，合同 §6）。
 * 被引用的是纯图片或文件、取不到文字时返回空字符串（省略引用）。
 */
export function quotedText(contextInfo: Record<string, unknown> | null, maxChars: number = QUOTE_MAX): string {
  const quoted = subRecord(contextInfo, 'quotedMessage')
  if (quoted === null) return ''
  const raw = extractText(unwrapContent(quoted)).replace(/\r\n?/g, '\n')
  if (raw === '') return ''
  const lines = truncate(raw, maxChars).split('\n')
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
  return lines.join('\n')
}

/**
 * 被引用的消息（设计 §14.5）：文字（§3.5）加媒体。没有 quotedMessage，或既没有文字也没有媒体时返回 null
 * （合同 §6：引用内容缺失时省略）。
 */
export function quoteOf(contextInfo: Record<string, unknown> | null): Quote | null {
  const quoted = subRecord(contextInfo, 'quotedMessage')
  if (quoted === null) return null
  const text = quotedText(contextInfo)
  const media = mediaKind(unwrapContent(quoted))
  if (text === '' && media.length === 0) return null
  return {
    text,
    media,
    stanzaId: nonEmptyString(contextInfo?.stanzaId),
    participant: nonEmptyString(contextInfo?.participant),
    content: quoted,
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 去掉首尾空白后恰好是 `/set-window-here`。带参数、多行、大小写不同都不算。 */
export function isWindowCommand(body: unknown): boolean {
  return typeof body === 'string' && body.trim() === SET_WINDOW_HERE
}

function uniqueJids(values: unknown[]): string[] {
  const jids: string[] = []
  for (const value of values) {
    const jid = normalizeJid(value)
    if (jid !== null && !jids.includes(jid)) jids.push(jid)
  }
  return jids
}

/**
 * 一条原始消息的入站过滤（设计 §3.2 的第 2–8 步和第 7 步的正文检查）。
 * 不满足条件的消息返回 ignore；发送者不允许时返回 reject（带发送者的 JID，供 runtime 记日志）。
 */
export function normalizeInbound(raw: unknown, { account, allowedUsers, recentIds }: InboundOptions): InboundResult {
  if (!isRecord(raw)) return IGNORE
  const key = subRecord(raw, 'key')
  if (key === null) return IGNORE
  const id = typeof key.id === 'string' ? key.id : ''
  if (id === '' || recentIds.has(id)) return IGNORE

  const chat = normalizeChatJid(key.remoteJid)
  if (chat === null) return IGNORE
  // 入群、撤回等系统事件没有正文；用 stub 类型直接排除。
  if (Number.isInteger(raw.messageStubType) && raw.messageStubType !== 0) return IGNORE

  const content = unwrapContent(raw.message)
  const rawBody = extractText(content)
  const media = mediaKind(content)
  const contextInfo = contextInfoOf(content)
  const quote = quoteOf(contextInfo)
  // 既没有正文也没有媒体也没有引用：协议消息、表情回应、投票、模板按钮等，不是输入。
  if (rawBody === '' && media.length === 0 && quote === null) return IGNORE

  const group = chat.endsWith('@g.us')
  const remoteAlt = normalizeJid(key.remoteJidAlt)
  const fromMe = key.fromMe === true
  // 自聊：不是群、由本账号发出，并且收件方是登录账号自己。
  const selfChat = !group && fromMe && (account.jids.has(chat) || (remoteAlt !== null && account.jids.has(remoteAlt)))

  let senderJids: readonly string[]
  let body = rawBody
  if (group) {
    senderJids = uniqueJids([key.participant, key.participantAlt])
    if (senderJids.length === 0) return IGNORE
    // 群里只响应平台 @ 名单里含登录账号的消息。
    if (!mentionsAccount(contextInfo, account)) return IGNORE
    body = stripAccountMentions(rawBody, account)
  } else if (selfChat) {
    senderJids = [...account.jids]
  } else if (fromMe) {
    // 所有者在手机上发给别人，或本 backend 发出的回显：不是给 bot 的输入。
    return IGNORE
  } else {
    senderJids = uniqueJids([chat, remoteAlt])
  }

  body = body.trim()
  // 剔除 @ 后正文为空且没有媒体、引用也没内容（只 @ 了一条）：不是输入。
  if (body === '' && media.length === 0 && quote === null) return IGNORE

  if (!selfChat) {
    const isOwner = senderJids.some((jid) => account.jids.has(jid))
    if (!isOwner && !senderJids.some((jid) => allowedUsers.includes(jid))) {
      return { action: 'reject', chat, senderJids }
    }
  }

  return {
    action: 'accept',
    chat,
    id,
    kind: selfChat ? 'self' : group ? 'group' : 'direct',
    body,
    media,
    quote,
  }
}
