// fake-tui chat server persistence and domain rules. Zero dependencies.

import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import {
  ERR,
  LIMITS,
  isValidUsername,
  previewText,
} from '../../../src/protocol/index.mjs'

const ACCOUNTS_FILE = 'accounts.json'
const GROUPS_FILE = 'groups.json'
const DIRECTS_FILE = 'directs.json'
const MESSAGES_DIR = 'messages'

export class StoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'StoreError'
    this.code = code
  }
}

function hashPassword(password, salt) {
  return scryptSync(password, salt, 64).toString('hex')
}

function publicAccount(account) {
  if (!account) return null
  return {
    id: account.id,
    username: account.username,
    displayName: account.displayName,
    createdAt: account.createdAt,
  }
}

function clampLimit(value) {
  const number = Number(value)
  if (!Number.isInteger(number)) return LIMITS.historyDefault
  return Math.min(LIMITS.historyMax, Math.max(1, number))
}

async function readJson(file, fallback) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(`chat server: corrupt ${file}`)
  }
}

async function writeJsonAtomic(file, data) {
  const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', 'utf8')
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

export class ChatStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.accounts = []
    this.groups = []
    this.directs = []
    this.byId = new Map()
    this.byUsername = new Map()
    this.groupById = new Map()
    this.directById = new Map()
    this.lastMessage = new Map()
  }

  async init() {
    await mkdir(join(this.dataDir, MESSAGES_DIR), { recursive: true })
    this.accounts = await readJson(join(this.dataDir, ACCOUNTS_FILE), [])
    this.groups = await readJson(join(this.dataDir, GROUPS_FILE), [])
    this.directs = await readJson(join(this.dataDir, DIRECTS_FILE), [])
    for (const account of this.accounts) {
      this.byId.set(account.id, account)
      this.byUsername.set(account.username, account)
    }
    for (const group of this.groups) this.groupById.set(group.id, group)
    for (const direct of this.directs) this.directById.set(direct.id, direct)
    await this.#loadLastMessages()
  }

  async #loadLastMessages() {
    let entries = []
    try {
      entries = await readdir(join(this.dataDir, MESSAGES_DIR), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      const chatId = entry.name.slice(0, -'.jsonl'.length)
      try {
        const text = await readFile(join(this.dataDir, MESSAGES_DIR, entry.name), 'utf8')
        const lines = text.split('\n').filter(Boolean)
        if (lines.length === 0) continue
        const message = JSON.parse(lines[lines.length - 1])
        this.lastMessage.set(chatId, message)
      } catch {
        // A corrupt tail only loses the preview, not the service.
      }
    }
  }

  accountById(id) {
    return publicAccount(this.byId.get(id))
  }

  accountByUsername(username) {
    return publicAccount(this.byUsername.get(username))
  }

  async register({ username, displayName, password }) {
    if (!isValidUsername(username)) {
      throw new StoreError(ERR.USERNAME_INVALID, '用户名需为 3-20 位小写字母开头，可含数字、_、-')
    }
    if (typeof password !== 'string' || password.length < LIMITS.passwordMin || password.length > LIMITS.passwordMax) {
      throw new StoreError(ERR.BAD_REQUEST, `密码长度需在 ${LIMITS.passwordMin}-${LIMITS.passwordMax} 之间`)
    }
    const name = String(displayName ?? '').trim()
    if (name.length < LIMITS.displayNameMin || name.length > LIMITS.displayNameMax) {
      throw new StoreError(ERR.BAD_REQUEST, `显示名长度需在 ${LIMITS.displayNameMin}-${LIMITS.displayNameMax} 之间`)
    }
    if (this.byUsername.has(username)) {
      throw new StoreError(ERR.USERNAME_TAKEN, '用户名已被占用')
    }
    const salt = randomBytes(16).toString('hex')
    const account = {
      id: randomUUID(),
      username,
      displayName: name,
      salt,
      hash: hashPassword(password, salt),
      createdAt: new Date().toISOString(),
    }
    this.accounts.push(account)
    this.byId.set(account.id, account)
    this.byUsername.set(account.username, account)
    await writeJsonAtomic(join(this.dataDir, ACCOUNTS_FILE), this.accounts)
    return publicAccount(account)
  }

  verifyPassword(username, password) {
    const account = this.byUsername.get(username)
    if (!account) return null
    const expected = Buffer.from(account.hash, 'hex')
    const actual = Buffer.from(hashPassword(String(password ?? ''), account.salt), 'hex')
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null
    return publicAccount(account)
  }

  publicGroup(group) {
    if (!group) return null
    const last = this.lastMessage.get(group.id)
    return {
      id: group.id,
      name: group.name,
      ownerId: group.ownerId,
      memberCount: group.memberIds.length,
      memberIds: [...group.memberIds],
      createdAt: group.createdAt,
      lastMessage: last
        ? {
            id: last.id,
            senderId: last.senderId,
            senderName: this.byId.get(last.senderId)?.displayName ?? '未知',
            text: previewText(last.text),
            createdAt: last.createdAt,
          }
        : null,
    }
  }

  groupByIdSafe(id) {
    return this.publicGroup(this.groupById.get(String(id ?? '')))
  }

  async createGroup({ name, ownerId }) {
    const title = String(name ?? '').trim()
    if (title.length < LIMITS.groupNameMin || title.length > LIMITS.groupNameMax) {
      throw new StoreError(ERR.GROUP_NAME_INVALID, `群名长度需在 ${LIMITS.groupNameMin}-${LIMITS.groupNameMax} 之间`)
    }
    const group = {
      id: randomUUID(),
      name: title,
      ownerId,
      memberIds: [ownerId],
      createdAt: new Date().toISOString(),
    }
    this.groups.push(group)
    this.groupById.set(group.id, group)
    await writeJsonAtomic(join(this.dataDir, GROUPS_FILE), this.groups)
    return this.publicGroup(group)
  }

  async joinGroup({ groupId, accountId }) {
    const group = this.groupById.get(groupId)
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在')
    let added = false
    if (!group.memberIds.includes(accountId)) {
      group.memberIds.push(accountId)
      added = true
      await writeJsonAtomic(join(this.dataDir, GROUPS_FILE), this.groups)
    }
    return { group: this.publicGroup(group), added }
  }

  isMember(groupId, accountId) {
    return this.groupById.get(groupId)?.memberIds.includes(accountId) ?? false
  }

  listGroups(viewerId) {
    return this.groups
      .map((group) => ({
        ...this.publicGroup(group),
        joined: group.memberIds.includes(viewerId),
      }))
      .sort((a, b) => {
        if (a.joined !== b.joined) return a.joined ? -1 : 1
        const at = a.lastMessage?.createdAt ?? a.createdAt
        const bt = b.lastMessage?.createdAt ?? b.createdAt
        return bt.localeCompare(at)
      })
  }

  members(groupId) {
    const group = this.groupById.get(groupId)
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在')
    return group.memberIds
      .map((id) => publicAccount(this.byId.get(id)))
      .filter(Boolean)
      .sort((a, b) => a.username.localeCompare(b.username))
  }

  async ensureDirect(accountA, accountB) {
    if (accountA === accountB) throw new StoreError(ERR.BAD_REQUEST, '不能和自己私聊')
    if (!this.byId.has(accountA) || !this.byId.has(accountB)) {
      throw new StoreError(ERR.NOT_FOUND, '用户不存在')
    }
    const id = `dm_${[accountA, accountB].sort().join('_')}`
    let direct = this.directById.get(id)
    if (!direct) {
      direct = {
        id,
        memberIds: [accountA, accountB].sort(),
        kind: 'dm',
        createdAt: new Date().toISOString(),
      }
      this.directs.push(direct)
      this.directById.set(id, direct)
      await writeJsonAtomic(join(this.dataDir, DIRECTS_FILE), this.directs)
    }
    return direct
  }

  getDirect(id) {
    return this.directById.get(String(id ?? '')) ?? null
  }

  directView(direct, viewerId) {
    if (!direct || !direct.memberIds.includes(viewerId)) return null
    const peerId = direct.memberIds.find((id) => id !== viewerId)
    const last = this.lastMessage.get(direct.id)
    return {
      id: direct.id,
      kind: 'dm',
      peer: publicAccount(this.byId.get(peerId)),
      createdAt: direct.createdAt,
      lastMessage: last
        ? {
            id: last.id,
            senderId: last.senderId,
            senderName: this.byId.get(last.senderId)?.displayName ?? '未知',
            text: previewText(last.text),
            createdAt: last.createdAt,
          }
        : null,
    }
  }

  listDirects(viewerId) {
    return this.directs
      .filter((direct) => direct.memberIds.includes(viewerId))
      .map((direct) => this.directView(direct, viewerId))
      .filter(Boolean)
      .sort((a, b) => {
        const at = a.lastMessage?.createdAt ?? a.createdAt
        const bt = b.lastMessage?.createdAt ?? b.createdAt
        return bt.localeCompare(at)
      })
  }

  #messageFile(chatId) {
    return join(this.dataDir, MESSAGES_DIR, `${chatId}.jsonl`)
  }

  async #readMessages(chatId) {
    let raw
    try {
      raw = await readFile(this.#messageFile(chatId), 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
    const messages = []
    for (const line of raw.split('\n')) {
      if (!line) continue
      try {
        messages.push(JSON.parse(line))
      } catch {
        // Skip a corrupt line; the rest of the conversation stays readable.
      }
    }
    return messages
  }

  async history(chatId, limit) {
    const messages = await this.#readMessages(chatId)
    return messages.slice(-clampLimit(limit))
  }

  /** Full-conversation existence check (not a recent-history window). */
  async findMessage(chatId, id) {
    if (typeof id !== 'string' || !id) return null
    const messages = await this.#readMessages(chatId)
    return messages.find((message) => message.id === id) ?? null
  }

  async #append(chatId, message) {
    await appendFile(this.#messageFile(chatId), JSON.stringify(message) + '\n', 'utf8')
    this.lastMessage.set(chatId, message)
    return message
  }

  #validateText(text) {
    const body = typeof text === 'string' ? text : ''
    if (!body.trim() || body.length > LIMITS.textMax) {
      throw new StoreError(ERR.TEXT_INVALID, `消息不能为空且不超过 ${LIMITS.textMax} 字`)
    }
    return body
  }

  async #replySummary(chatId, replyTo) {
    if (!replyTo) return null
    const reply = await this.findMessage(chatId, replyTo)
    if (!reply) throw new StoreError(ERR.REPLY_INVALID, '被回复的消息不存在')
    return { id: reply.id, senderId: reply.senderId, text: previewText(reply.text) }
  }

  async addMessage({ groupId, senderId, text, mentions = [], replyTo = null }) {
    const group = this.groupById.get(groupId)
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在')
    if (!group.memberIds.includes(senderId)) throw new StoreError(ERR.NOT_MEMBER, '你不在这个群里')
    const body = this.#validateText(text)
    const reply = await this.#replySummary(groupId, replyTo)
    const message = {
      id: randomUUID(),
      groupId,
      senderId,
      senderName: this.byId.get(senderId)?.displayName ?? '未知',
      senderUsername: this.byId.get(senderId)?.username ?? 'unknown',
      text: body,
      mentions: mentions.slice(0, LIMITS.mentionsMax),
      replyTo: reply,
      createdAt: new Date().toISOString(),
    }
    return this.#append(groupId, message)
  }

  async addDirectMessage({ direct, senderId, text, replyTo = null }) {
    if (!direct.memberIds.includes(senderId)) throw new StoreError(ERR.NOT_MEMBER, '你不在这个私聊里')
    const body = this.#validateText(text)
    const reply = await this.#replySummary(direct.id, replyTo)
    const recipientId = direct.memberIds.find((id) => id !== senderId)
    const message = {
      id: randomUUID(),
      kind: 'dm',
      conversationId: direct.id,
      senderId,
      senderName: this.byId.get(senderId)?.displayName ?? '未知',
      senderUsername: this.byId.get(senderId)?.username ?? 'unknown',
      recipientId,
      text: body,
      mentions: [],
      replyTo: reply,
      createdAt: new Date().toISOString(),
    }
    return this.#append(direct.id, message)
  }
}

export async function createStore(dataDir) {
  const store = new ChatStore(dataDir)
  await store.init()
  return store
}

export { publicAccount }
