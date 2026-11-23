import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile, appendFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { LIMITS, ERR, isValidUsername, previewText } from '../../../packages/protocol/index.mjs';

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

const ACCOUNTS_FILE = 'accounts.json';
const GROUPS_FILE = 'groups.json';
const DIRECTS_FILE = 'directs.json';
const MESSAGES_DIR = 'messages';

/** Deterministic id for the one-to-one conversation between two accounts. */
function directIdFor(accountA, accountB) {
  return `dm_${[accountA, accountB].sort().join('_')}`;
}

async function readJson(file, fallback) {
  try {
    const text = await readFile(file, 'utf8');
    return JSON.parse(text);
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await rename(tmp, file);
}

function publicAccount(account) {
  if (!account) return null;
  return {
    id: account.id,
    username: account.username,
    displayName: account.displayName,
    createdAt: account.createdAt,
  };
}

function hashPassword(password, salt) {
  return scryptSync(String(password), salt, 32).toString('hex');
}

/**
 * Durable store for the mock chat.
 *
 * Layout under `dataDir`:
 *   accounts.json          registered accounts (password hashed with scrypt)
 *   groups.json            groups and membership
 *   directs.json           one-to-one conversations
 *   messages/<id>.jsonl    append-only messages per group or direct conversation
 */
export class ChatStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.accounts = [];
    this.groups = [];
    this.directs = [];
    this.byUsername = new Map();
    this.byId = new Map();
    this.groupById = new Map();
    this.directById = new Map();
    this.lastMessage = new Map();
    this.offlineCount = 0;
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(join(this.dataDir, MESSAGES_DIR), { recursive: true });
    this.accounts = await readJson(join(this.dataDir, ACCOUNTS_FILE), []);
    this.groups = await readJson(join(this.dataDir, GROUPS_FILE), []);
    this.directs = await readJson(join(this.dataDir, DIRECTS_FILE), []);
    for (const account of this.accounts) {
      this.byUsername.set(account.username, account);
      this.byId.set(account.id, account);
    }
    for (const group of this.groups) this.groupById.set(group.id, group);
    for (const direct of this.directs) this.directById.set(direct.id, direct);
    await this.#loadLastMessages();
  }

  async #loadLastMessages() {
    let entries = [];
    try {
      entries = await readdir(join(this.dataDir, MESSAGES_DIR), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const conversationId = entry.name.slice(0, -'.jsonl'.length);
      const file = join(this.dataDir, MESSAGES_DIR, entry.name);
      try {
        const info = await stat(file);
        if (info.size === 0) continue;
        const text = await readFile(file, 'utf8');
        const lines = text.trimEnd().split('\n');
        const last = lines[lines.length - 1];
        if (!last) continue;
        const message = JSON.parse(last);
        this.lastMessage.set(conversationId, message);
      } catch {
        // A corrupt tail only loses the preview, not the service.
      }
    }
  }

  accountById(id) {
    return publicAccount(this.byId.get(id));
  }

  accountByUsername(username) {
    return publicAccount(this.byUsername.get(username));
  }

  groupByIdSafe(id) {
    const group = this.groupById.get(id);
    return group ? this.#publicGroup(group) : null;
  }

  #publicGroup(group) {
    const last = this.lastMessage.get(group.id);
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
    };
  }

  async register({ username, displayName, password }) {
    if (!isValidUsername(username)) {
      throw new StoreError(ERR.USERNAME_INVALID, '用户名需为 3-20 位小写字母开头，可含数字、_、-');
    }
    if (typeof password !== 'string' || password.length < LIMITS.passwordMin || password.length > LIMITS.passwordMax) {
      throw new StoreError(ERR.BAD_REQUEST, `密码长度需在 ${LIMITS.passwordMin}-${LIMITS.passwordMax} 之间`);
    }
    const name = String(displayName ?? '').trim();
    if (name.length < LIMITS.displayNameMin || name.length > LIMITS.displayNameMax) {
      throw new StoreError(ERR.BAD_REQUEST, `显示名长度需在 ${LIMITS.displayNameMin}-${LIMITS.displayNameMax} 之间`);
    }
    if (this.byUsername.has(username)) {
      throw new StoreError(ERR.USERNAME_TAKEN, '用户名已被占用');
    }
    const salt = randomBytes(16).toString('hex');
    const account = {
      id: randomUUID(),
      username,
      displayName: name,
      salt,
      hash: hashPassword(password, salt),
      createdAt: new Date().toISOString(),
    };
    this.accounts.push(account);
    this.byUsername.set(account.username, account);
    this.byId.set(account.id, account);
    await writeJsonAtomic(join(this.dataDir, ACCOUNTS_FILE), this.accounts);
    return publicAccount(account);
  }

  verifyPassword(username, password) {
    const account = this.byUsername.get(username);
    if (!account) return null;
    const expected = Buffer.from(account.hash, 'hex');
    const actual = Buffer.from(hashPassword(password, account.salt), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    return publicAccount(account);
  }

  async createGroup({ name, ownerId }) {
    const title = String(name ?? '').trim();
    if (title.length < LIMITS.groupNameMin || title.length > LIMITS.groupNameMax) {
      throw new StoreError(ERR.GROUP_NAME_INVALID, `群名长度需在 ${LIMITS.groupNameMin}-${LIMITS.groupNameMax} 之间`);
    }
    const group = {
      id: randomUUID(),
      name: title,
      ownerId,
      memberIds: [ownerId],
      createdAt: new Date().toISOString(),
    };
    this.groups.push(group);
    this.groupById.set(group.id, group);
    await writeJsonAtomic(join(this.dataDir, GROUPS_FILE), this.groups);
    return this.#publicGroup(group);
  }

  async joinGroup({ groupId, accountId }) {
    const group = this.groupById.get(groupId);
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在');
    if (!group.memberIds.includes(accountId)) {
      group.memberIds.push(accountId);
      await writeJsonAtomic(join(this.dataDir, GROUPS_FILE), this.groups);
    }
    return this.#publicGroup(group);
  }

  isMember(groupId, accountId) {
    return this.groupById.get(groupId)?.memberIds.includes(accountId) ?? false;
  }

  listGroups(accountId) {
    return this.groups
      .map((group) => {
        const view = this.#publicGroup(group);
        return { ...view, joined: group.memberIds.includes(accountId) };
      })
      .sort((a, b) => {
        if (a.joined !== b.joined) return a.joined ? -1 : 1;
        const at = a.lastMessage?.createdAt ?? a.createdAt;
        const bt = b.lastMessage?.createdAt ?? b.createdAt;
        return bt.localeCompare(at);
      });
  }

  members(groupId) {
    const group = this.groupById.get(groupId);
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在');
    return group.memberIds
      .map((id) => publicAccount(this.byId.get(id)))
      .filter(Boolean)
      .map(({ id, username, displayName }) => ({ id, username, displayName }))
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  async history(groupId, limit = LIMITS.historyDefault) {
    const group = this.groupById.get(groupId);
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在');
    return this.#readMessages(groupId, limit);
  }

  getDirect(id) {
    return this.directById.get(String(id ?? '')) ?? null;
  }

  directView(direct, viewerId) {
    if (!direct.memberIds.includes(viewerId)) return null;
    const peerId = direct.memberIds.find((id) => id !== viewerId);
    const peer = this.byId.get(peerId);
    const last = this.lastMessage.get(direct.id);
    return {
      id: direct.id,
      kind: 'dm',
      peer: publicAccount(peer),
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
    };
  }

  listDirects(accountId) {
    return this.directs
      .filter((direct) => direct.memberIds.includes(accountId))
      .map((direct) => this.directView(direct, accountId))
      .filter(Boolean)
      .sort((a, b) => {
        const at = a.lastMessage?.createdAt ?? a.createdAt;
        const bt = b.lastMessage?.createdAt ?? b.createdAt;
        return bt.localeCompare(at);
      });
  }

  /** Find or create the pair conversation; opening a DM is idempotent. */
  async ensureDirect(accountId, peerId) {
    if (accountId === peerId) throw new StoreError(ERR.BAD_REQUEST, '不能和自己私聊');
    if (!this.byId.has(peerId)) throw new StoreError(ERR.NOT_FOUND, '用户不存在');
    const id = directIdFor(accountId, peerId);
    let direct = this.directById.get(id);
    if (!direct) {
      direct = {
        id,
        memberIds: [accountId, peerId].sort(),
        createdAt: new Date().toISOString(),
      };
      this.directs.push(direct);
      this.directById.set(id, direct);
      await writeJsonAtomic(join(this.dataDir, DIRECTS_FILE), this.directs);
    }
    return direct;
  }

  async directHistory(directId, limit = LIMITS.historyDefault) {
    const direct = this.getDirect(directId);
    if (!direct) throw new StoreError(ERR.NOT_FOUND, '私聊不存在');
    return this.#readMessages(direct.id, limit);
  }

  async #readMessages(conversationId, limit = LIMITS.historyDefault) {
    const count = Math.max(1, Math.min(Number(limit) || LIMITS.historyDefault, LIMITS.historyMax));
    const file = join(this.dataDir, MESSAGES_DIR, `${conversationId}.jsonl`);
    let text = '';
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [];
    }
    const lines = text.trimEnd().split('\n').filter(Boolean);
    return lines
      .slice(-count)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  async addDirectMessage({ direct, senderId, text, replyTo = null }) {
    if (!direct.memberIds.includes(senderId)) {
      throw new StoreError(ERR.NOT_MEMBER, '你不在这个私聊里');
    }
    const body = String(text ?? '');
    if (!body.trim() || body.length > LIMITS.textMax) {
      throw new StoreError(ERR.TEXT_INVALID, `消息不能为空且不超过 ${LIMITS.textMax} 字`);
    }
    let reply = null;
    if (replyTo) {
      const messages = await this.directHistory(direct.id, LIMITS.historyMax);
      reply = messages.find((m) => m.id === replyTo) ?? null;
      if (!reply) throw new StoreError(ERR.REPLY_INVALID, '被回复的消息不存在');
    }
    const recipientId = direct.memberIds.find((id) => id !== senderId);
    const message = {
      id: randomUUID(),
      kind: 'dm',
      conversationId: direct.id,
      senderId,
      senderName: this.byId.get(senderId)?.displayName ?? '未知',
      senderUsername: this.byId.get(senderId)?.username ?? 'unknown',
      recipientId,
      text: body,
      // A one-to-one message is always addressed to the peer: no @ resolution.
      mentions: [],
      replyTo: reply ? { id: reply.id, senderId: reply.senderId, text: previewText(reply.text) } : null,
      createdAt: new Date().toISOString(),
    };
    const file = join(this.dataDir, MESSAGES_DIR, `${direct.id}.jsonl`);
    await appendFile(file, JSON.stringify(message) + '\n', 'utf8');
    this.lastMessage.set(direct.id, message);
    return message;
  }

  async addMessage({ groupId, senderId, text, mentions = [], replyTo = null }) {
    const group = this.groupById.get(groupId);
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在');
    if (!group.memberIds.includes(senderId)) {
      throw new StoreError(ERR.NOT_MEMBER, '你不在这个群里');
    }
    const body = String(text ?? '');
    if (!body.trim() || body.length > LIMITS.textMax) {
      throw new StoreError(ERR.TEXT_INVALID, `消息不能为空且不超过 ${LIMITS.textMax} 字`);
    }
    let reply = null;
    if (replyTo) {
      const messages = await this.history(groupId, LIMITS.historyMax);
      reply = messages.find((m) => m.id === replyTo) ?? null;
      if (!reply) throw new StoreError(ERR.REPLY_INVALID, '被回复的消息不存在');
    }
    const message = {
      id: randomUUID(),
      groupId,
      senderId,
      senderName: this.byId.get(senderId)?.displayName ?? '未知',
      senderUsername: this.byId.get(senderId)?.username ?? 'unknown',
      text: body,
      mentions: mentions.slice(0, LIMITS.mentionsMax),
      replyTo: reply ? { id: reply.id, senderId: reply.senderId, text: previewText(reply.text) } : null,
      createdAt: new Date().toISOString(),
    };
    const file = join(this.dataDir, MESSAGES_DIR, `${groupId}.jsonl`);
    await appendFile(file, JSON.stringify(message) + '\n', 'utf8');
    this.lastMessage.set(groupId, message);
    return message;
  }
}
