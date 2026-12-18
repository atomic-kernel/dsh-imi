// 入站消息的纯函数（设计 §3.2–§3.5）：JID 归一、账号别名、拆包装、取正文、
// 判定 @、剔除 @、拼引用块、识别命令，以及把它们串起来的入站过滤。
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
const CONTEXT_KEYS = ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage'] as const
const PHONE_DIGITS = /^\d{5,32}$/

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
    /** 以换行结尾的引用块；没有引用时为空字符串。 */
    readonly quote: string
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
 * 被引用消息的文字拼成引用块：每行以 `> ` 开头，以一个换行结尾。
 * 被引用的是纯图片或文件、取不到文字时返回空字符串（省略引用块）。
 */
export function quoteBlock(contextInfo: Record<string, unknown> | null, maxChars: number = QUOTE_MAX): string {
  const quoted = subRecord(contextInfo, 'quotedMessage')
  if (quoted === null) return ''
  const raw = extractText(unwrapContent(quoted)).replace(/\r\n?/g, '\n')
  if (raw === '') return ''
  const lines = truncate(raw, maxChars).split('\n')
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
  return lines.length === 0 ? '' : `${lines.map((line) => `> ${line}`).join('\n')}\n`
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
  if (rawBody === '') return IGNORE
  const contextInfo = contextInfoOf(content)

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
  if (body === '') return IGNORE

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
    quote: quoteBlock(contextInfo),
  }
}
