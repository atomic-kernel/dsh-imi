// fake chat server store: accounts, groups, direct conversations and messages
// held in memory; files only carry the state across restarts. Every mutation
// is synchronous; disk writes are queued on one chain and never block replies.

import { randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ChatError,
  ERR,
  isValidUsername,
  LIMITS,
  mentionNames,
  type Account,
  type DirectConversation,
  type DirectMessage,
  type Group,
  type GroupMessage,
  type Message,
  type ReplyRef,
} from '../../../src/protocol/index.js'

export interface ServerLogger {
  info?(message: string): void
  warn?(message: string): void
  error?(message: string): void
}

/** An account as stored: the public view plus the password hash. */
interface AccountRecord extends Account {
  salt: string
  hash: string
}

interface GroupRecord {
  id: string
  name: string
  memberIds: string[]
}

/** A direct conversation between exactly two accounts; the id is derived from their sorted ids. */
interface DirectRecord {
  id: string
  memberIds: string[]
}

const ACCOUNTS_FILE = 'accounts.json'
const GROUPS_FILE = 'groups.json'
const DIRECTS_FILE = 'directs.json'
const MESSAGES_DIR = 'messages'

const FLUSH_TIMEOUT_MS = 5000

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 64).toString('hex')
}

/** String equality that does not return early on the first difference. */
function sameSecret(a: string, b: string): boolean {
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0)
  return diff === 0
}

async function readJson(file: string): Promise<unknown> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(`chat server: 数据文件损坏：${file}`)
  }
}

export class ChatStore {
  // Maps keep insertion order, so lists come out in creation order.
  private readonly accounts = new Map<string, AccountRecord>()
  private readonly accountsByName = new Map<string, AccountRecord>()
  private readonly groups = new Map<string, GroupRecord>()
  private readonly directs = new Map<string, DirectRecord>()
  private readonly messages = new Map<string, Message[]>()
  private writes: Promise<void> = Promise.resolve()

  private constructor(
    private readonly dataDir: string,
    private readonly logger: ServerLogger,
  ) {}

  static async open(dataDir: string, logger: ServerLogger = {}): Promise<ChatStore> {
    const store = new ChatStore(dataDir, logger)
    const messagesDir = join(dataDir, MESSAGES_DIR)
    await mkdir(messagesDir, { recursive: true })

    const accounts = await readJson(join(dataDir, ACCOUNTS_FILE))
    for (const account of Array.isArray(accounts) ? (accounts as AccountRecord[]) : []) {
      store.accounts.set(account.id, account)
      store.accountsByName.set(account.username, account)
    }
    const groups = await readJson(join(dataDir, GROUPS_FILE))
    for (const group of Array.isArray(groups) ? (groups as GroupRecord[]) : []) store.groups.set(group.id, group)
    const directs = await readJson(join(dataDir, DIRECTS_FILE))
    for (const direct of Array.isArray(directs) ? (directs as DirectRecord[]) : []) store.directs.set(direct.id, direct)

    for (const file of await readdir(messagesDir)) {
      if (!file.endsWith('.jsonl')) continue
      const messages: Message[] = []
      for (const line of (await readFile(join(messagesDir, file), 'utf8')).split('\n')) {
        if (line === '') continue
        try {
          const message: unknown = JSON.parse(line)
          if (typeof message === 'object' && message !== null) messages.push(message as Message)
        } catch {
          // A corrupt line costs one message, not the conversation.
        }
      }
      store.messages.set(file.slice(0, -'.jsonl'.length), messages)
    }
    return store
  }

  /** Wait for every queued disk write to finish (bounded, so shutdown cannot hang). */
  async flush(timeoutMs = FLUSH_TIMEOUT_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
      timer.unref?.()
    })
    const settled = await Promise.race([this.writes.then(() => 'done' as const), timeout])
    clearTimeout(timer)
    if (settled === 'timeout') this.logger.error?.('[chat-server] 等待磁盘写入超时，可能有数据没有保存')
  }

  // ---- persistence -------------------------------------------------------

  private enqueue(job: () => Promise<void>): void {
    this.writes = this.writes.then(job).catch((error) => {
      this.logger.error?.(`[chat-server] 写入数据失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  private saveAccounts(): void {
    this.enqueue(() => writeJsonAtomic(join(this.dataDir, ACCOUNTS_FILE), [...this.accounts.values()]))
  }

  private saveGroups(): void {
    this.enqueue(() => writeJsonAtomic(join(this.dataDir, GROUPS_FILE), [...this.groups.values()]))
  }

  private saveDirects(): void {
    this.enqueue(() => writeJsonAtomic(join(this.dataDir, DIRECTS_FILE), [...this.directs.values()]))
  }

  private appendToDisk(chatId: string, message: Message): void {
    this.enqueue(() => appendFile(join(this.dataDir, MESSAGES_DIR, `${chatId}.jsonl`), JSON.stringify(message) + '\n', 'utf8'))
  }

  // ---- accounts ----------------------------------------------------------

  register({ username, displayName, password }: { username: unknown; displayName: unknown; password: unknown }): Account {
    if (!isValidUsername(username)) {
      throw new ChatError(ERR.USERNAME_INVALID, '用户名需为 3-20 位小写字母开头，可含数字、_、-')
    }
    if (typeof password !== 'string' || password.length < LIMITS.passwordMin || password.length > LIMITS.passwordMax) {
      throw new ChatError(ERR.BAD_REQUEST, `密码长度需在 ${LIMITS.passwordMin}-${LIMITS.passwordMax} 之间`)
    }
    const name = typeof displayName === 'string' ? displayName.trim() : ''
    if (name.length < LIMITS.displayNameMin || name.length > LIMITS.displayNameMax) {
      throw new ChatError(ERR.BAD_REQUEST, `显示名长度需在 ${LIMITS.displayNameMin}-${LIMITS.displayNameMax} 之间`)
    }
    if (this.accountsByName.has(username)) throw new ChatError(ERR.USERNAME_TAKEN, '用户名已被占用')
    const salt = randomBytes(16).toString('hex')
    const account: AccountRecord = {
      id: randomUUID(),
      username,
      displayName: name,
      salt,
      hash: hashPassword(password, salt),
    }
    this.accounts.set(account.id, account)
    this.accountsByName.set(account.username, account)
    this.saveAccounts()
    return this.publicAccount(account)
  }

  verifyPassword(username: string, password: string): Account | null {
    const account = this.accountsByName.get(username)
    if (account === undefined) return null
    if (!sameSecret(hashPassword(password, account.salt), account.hash)) return null
    return this.publicAccount(account)
  }

  account(id: string): Account | null {
    const account = this.accounts.get(id)
    return account === undefined ? null : this.publicAccount(account)
  }

  accountByUsername(username: string): Account | null {
    const account = this.accountsByName.get(username)
    return account === undefined ? null : this.publicAccount(account)
  }

  hasAccounts(): boolean {
    return this.accounts.size > 0
  }

  private publicAccount(account: AccountRecord): Account {
    return { id: account.id, username: account.username, displayName: account.displayName }
  }

  // ---- groups ------------------------------------------------------------

  createGroup(name: unknown, ownerId: string): Group {
    const title = typeof name === 'string' ? name.trim() : ''
    if (title.length < LIMITS.groupNameMin || title.length > LIMITS.groupNameMax) {
      throw new ChatError(ERR.GROUP_NAME_INVALID, `群名长度需在 ${LIMITS.groupNameMin}-${LIMITS.groupNameMax} 之间`)
    }
    const group: GroupRecord = { id: randomUUID(), name: title, memberIds: [ownerId] }
    this.groups.set(group.id, group)
    this.saveGroups()
    return { id: group.id, name: group.name }
  }

  /** Groups the account belongs to, in creation order. */
  groupsOf(accountId: string): Group[] {
    const groups: Group[] = []
    for (const group of this.groups.values()) {
      if (group.memberIds.includes(accountId)) groups.push({ id: group.id, name: group.name })
    }
    return groups
  }

  group(id: string): Group | null {
    const group = this.groups.get(id)
    return group === undefined ? null : { id: group.id, name: group.name }
  }

  /** Adds `username` to the group on the inviter's behalf; an invite is a join. */
  invite(groupId: string, inviterId: string, username: string): Group {
    const group = this.groups.get(groupId)
    if (group === undefined) throw new ChatError(ERR.NOT_FOUND, '群不存在')
    if (!group.memberIds.includes(inviterId)) throw new ChatError(ERR.NOT_MEMBER, '你不在这个群里')
    const target = this.accountsByName.get(username)
    if (target === undefined) throw new ChatError(ERR.NOT_FOUND, '用户不存在')
    if (group.memberIds.includes(target.id)) throw new ChatError(ERR.BAD_REQUEST, '对方已经在群里')
    group.memberIds.push(target.id)
    this.saveGroups()
    return { id: group.id, name: group.name }
  }

  isGroupMember(groupId: string, accountId: string): boolean {
    return this.groups.get(groupId)?.memberIds.includes(accountId) ?? false
  }

  /** Member ids of the group (who should receive its events), or null when there is no such group. */
  groupMemberIds(groupId: string): string[] | null {
    const group = this.groups.get(groupId)
    return group === undefined ? null : [...group.memberIds]
  }

  // ---- direct conversations ----------------------------------------------

  /** Opens (idempotently) the direct conversation between two accounts. */
  ensureDirect(accountId: string, peerId: string): DirectRecord {
    if (accountId === peerId) throw new ChatError(ERR.BAD_REQUEST, '不能和自己私聊')
    if (!this.accounts.has(peerId)) throw new ChatError(ERR.NOT_FOUND, '用户不存在')
    const id = `dm_${[accountId, peerId].sort().join('_')}`
    let direct = this.directs.get(id)
    if (direct === undefined) {
      direct = { id, memberIds: [accountId, peerId].sort() }
      this.directs.set(id, direct)
      this.saveDirects()
    }
    return direct
  }

  direct(id: string): DirectRecord | null {
    return this.directs.get(id) ?? null
  }

  /** The conversation as `viewerId` sees it: the peer is the other member. */
  conversation(direct: DirectRecord, viewerId: string): DirectConversation {
    const peer = this.accounts.get(direct.memberIds.find((id) => id !== viewerId) ?? '')
    if (peer === undefined) throw new ChatError(ERR.INTERNAL, '私聊成员不存在')
    return { id: direct.id, peer: this.publicAccount(peer) }
  }

  conversationsOf(accountId: string): DirectConversation[] {
    const conversations: DirectConversation[] = []
    for (const direct of this.directs.values()) {
      if (direct.memberIds.includes(accountId)) conversations.push(this.conversation(direct, accountId))
    }
    return conversations
  }

  // ---- messages ----------------------------------------------------------

  history(chatId: string, limit: unknown): Message[] {
    const messages = this.messages.get(chatId) ?? []
    const count = Number(limit)
    const size = Number.isInteger(count) ? Math.min(LIMITS.historyMax, Math.max(1, count)) : LIMITS.historyDefault
    return messages.slice(-size)
  }

  private validateText(text: unknown): string {
    if (typeof text !== 'string' || text.trim() === '' || text.length > LIMITS.textMax) {
      throw new ChatError(ERR.TEXT_INVALID, `消息不能为空且不超过 ${LIMITS.textMax} 字`)
    }
    return text
  }

  /** The reply reference: the replied message's own text, never its reply chain. */
  private replyRef(chatId: string, replyTo: unknown): ReplyRef | null {
    if (replyTo === undefined || replyTo === null) return null
    const target = (this.messages.get(chatId) ?? []).find((message) => message.id === replyTo)
    if (target === undefined) throw new ChatError(ERR.REPLY_INVALID, '被回复的消息不存在')
    return { id: target.id, text: target.text }
  }

  private baseMessage(chatId: string, senderId: string, text: unknown, replyTo: unknown): Message {
    const sender = this.accounts.get(senderId)
    if (sender === undefined) throw new ChatError(ERR.UNAUTHORIZED, '请先登录')
    const message: Message = {
      id: randomUUID(),
      senderId: sender.id,
      senderUsername: sender.username,
      senderName: sender.displayName,
      text: this.validateText(text),
      replyTo: this.replyRef(chatId, replyTo),
    }
    const list = this.messages.get(chatId) ?? []
    list.push(message)
    this.messages.set(chatId, list)
    this.appendToDisk(chatId, message)
    return message
  }

  appendGroupMessage({ groupId, senderId, text, replyTo }: { groupId: string; senderId: string; text: unknown; replyTo?: unknown }): GroupMessage {
    if (!this.isGroupMember(groupId, senderId)) throw new ChatError(ERR.NOT_MEMBER, '你不在这个群里')
    const message = this.baseMessage(groupId, senderId, text, replyTo)
    // Mentions are resolved here, against the group's members; unknown names are ignored.
    const mentions = mentionNames(message.text)
      .map((name) => this.accountsByName.get(name)?.id)
      .filter((id): id is string => id !== undefined && this.isGroupMember(groupId, id))
    return { ...message, groupId, mentions }
  }

  appendDirectMessage({ conversationId, senderId, text, replyTo }: { conversationId: string; senderId: string; text: unknown; replyTo?: unknown }): DirectMessage {
    const direct = this.directs.get(conversationId)
    if (direct === undefined) throw new ChatError(ERR.NOT_FOUND, '私聊不存在')
    if (!direct.memberIds.includes(senderId)) throw new ChatError(ERR.NOT_MEMBER, '你不在这个私聊里')
    return { ...this.baseMessage(conversationId, senderId, text, replyTo), conversationId }
  }
}

async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  const temp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', 'utf8')
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}
