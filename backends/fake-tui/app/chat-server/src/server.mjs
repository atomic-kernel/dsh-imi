// fake-tui chat server: NDJSON over TCP, protocol.md request/event surface.

import net from 'node:net'
import { randomBytes } from 'node:crypto'
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  ERR,
  createLineDecoder,
  encode,
  evt,
  fail,
  ok,
  parseMentionNames,
  resolveMentions,
} from '../../../src/protocol/index.mjs'
import { createStore, StoreError } from './store.mjs'

function randomToken() {
  return randomBytes(24).toString('hex')
}

export async function createChatServer(options = {}) {
  const host = options.host ?? DEFAULT_HOST
  const port = options.port ?? DEFAULT_PORT
  const logger = options.logger ?? console
  const store = await createStore(options.dataDir)

  const sessions = new Set()
  const tokens = new Map() // token -> accountId
  const online = new Map() // accountId -> Set<session>
  let mutationQueue = Promise.resolve()

  function serialize(task) {
    const run = mutationQueue.then(task, task)
    mutationQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function send(session, frame) {
    if (!session.socket || session.socket.destroyed) return
    try {
      session.socket.write(encode(frame))
    } catch {
      // The client may close mid-write; that is not a server fault.
    }
  }

  function broadcastToAccounts(accountIds, frame) {
    const seen = new Set()
    for (const id of accountIds) {
      if (seen.has(id)) continue
      seen.add(id)
      for (const session of online.get(id) ?? []) send(session, frame)
    }
  }

  function broadcastPresence(account, state) {
    const frame = evt('presence.changed', {
      accountId: account.id,
      username: account.username,
      displayName: account.displayName,
      state,
      at: new Date().toISOString(),
    })
    for (const session of sessions) {
      if (session.account) send(session, frame)
    }
  }

  function authenticate(session, account, token) {
    session.account = account
    session.token = token
    tokens.set(token, account.id)
    let set = online.get(account.id)
    if (!set) {
      set = new Set()
      online.set(account.id, set)
    }
    set.add(session)
  }

  function detach(session) {
    const account = session.account
    session.account = null
    if (!account) return
    const set = online.get(account.id)
    if (!set) return
    set.delete(session)
    if (set.size === 0) {
      online.delete(account.id)
      broadcastPresence(account, 'offline')
    }
  }

  function requireAuth(session) {
    if (!session.account) throw new StoreError(ERR.UNAUTHORIZED, '请先登录')
    return session.account
  }

  function requireGroup(session, data) {
    requireAuth(session)
    const groupId = typeof data?.groupId === 'string' ? data.groupId : ''
    if (!groupId) throw new StoreError(ERR.BAD_REQUEST, '缺少 groupId')
    const group = store.groupByIdSafe(groupId)
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在')
    return group
  }

  function peerAccount(data) {
    if (typeof data?.username === 'string' && data.username.trim()) {
      return store.accountByUsername(data.username.trim())
    }
    if (typeof data?.accountId === 'string' && data.accountId) {
      return store.accountById(data.accountId)
    }
    return null
  }

  function requireDirect(session, data) {
    requireAuth(session)
    const direct = store.getDirect(data?.conversationId)
    if (!direct) throw new StoreError(ERR.NOT_FOUND, '私聊不存在')
    if (!direct.memberIds.includes(session.account.id)) {
      throw new StoreError(ERR.NOT_MEMBER, '你不在这个私聊里')
    }
    return direct
  }

  async function openDirectFor(session, data) {
    if (data?.conversationId) return requireDirect(session, data)
    const peer = peerAccount(data)
    if (!peer) throw new StoreError(ERR.NOT_FOUND, '用户不存在')
    return serialize(() => store.ensureDirect(session.account.id, peer.id))
  }

  async function handle(session, frame) {
    const rid = frame.rid ?? null
    const type = frame.type
    const data = frame.data ?? {}
    if (typeof type !== 'string' || !type) {
      return send(session, fail(rid, ERR.BAD_REQUEST, '缺少请求类型'))
    }
    switch (type) {
      case 'auth.register': {
        const account = await serialize(() =>
          store.register({
            username: data.username,
            displayName: data.displayName,
            password: data.password,
          }),
        )
        const token = randomToken()
        authenticate(session, account, token)
        broadcastPresence(account, 'online')
        return send(session, ok(rid, { account, token }))
      }
      case 'auth.login': {
        const account = store.verifyPassword(data.username, data.password)
        if (!account) throw new StoreError(ERR.CREDENTIALS, '用户名或密码错误')
        const token = randomToken()
        authenticate(session, account, token)
        broadcastPresence(account, 'online')
        return send(session, ok(rid, { account, token }))
      }
      case 'auth.resume': {
        const accountId = tokens.get(String(data.token ?? ''))
        const account = accountId ? store.accountById(accountId) : null
        if (!account) throw new StoreError(ERR.UNAUTHORIZED, '登录已失效，请重新登录')
        authenticate(session, account, String(data.token))
        broadcastPresence(account, 'online')
        return send(session, ok(rid, { account, token: String(data.token) }))
      }
      case 'auth.me':
        return send(session, ok(rid, { account: requireAuth(session) }))
      case 'groups.list': {
        const account = requireAuth(session)
        return send(session, ok(rid, { groups: store.listGroups(account.id) }))
      }
      case 'groups.create': {
        const account = requireAuth(session)
        const group = await serialize(() => store.createGroup({ name: data.name, ownerId: account.id }))
        broadcastToAccounts(group.memberIds, evt('group.created', { group }))
        return send(session, ok(rid, { group }))
      }
      case 'groups.join': {
        const account = requireAuth(session)
        const result = await serialize(() => store.joinGroup({ groupId: data.groupId, accountId: account.id }))
        if (result.added) {
          broadcastToAccounts(result.group.memberIds, evt('group.joined', {
            group: result.group,
            member: account,
          }))
        }
        return send(session, ok(rid, { group: result.group }))
      }
      case 'groups.invite': {
        const account = requireAuth(session)
        const group = requireGroup(session, data)
        if (!group.memberIds.includes(account.id)) {
          throw new StoreError(ERR.NOT_MEMBER, '你不在这个群里')
        }
        const target = store.accountByUsername(String(data.username ?? '').trim())
        if (!target) throw new StoreError(ERR.NOT_FOUND, '用户不存在')
        if (group.memberIds.includes(target.id)) {
          throw new StoreError(ERR.BAD_REQUEST, '对方已经在群里')
        }
        const result = await serialize(() => store.joinGroup({ groupId: group.id, accountId: target.id }))
        broadcastToAccounts(result.group.memberIds, evt('group.joined', {
          group: result.group,
          member: target,
        }))
        return send(session, ok(rid, { group: result.group }))
      }
      case 'groups.open': {
        const account = requireAuth(session)
        const group = requireGroup(session, data)
        if (!group.memberIds.includes(account.id)) {
          throw new StoreError(ERR.NOT_MEMBER, '你还没加入这个群')
        }
        const messages = await store.history(group.id, data.limit)
        return send(session, ok(rid, { group, messages, members: store.members(group.id) }))
      }
      case 'members.list': {
        requireAuth(session)
        const group = requireGroup(session, data)
        return send(session, ok(rid, { members: store.members(group.id) }))
      }
      case 'messages.send': {
        const account = requireAuth(session)
        const group = requireGroup(session, data)
        if (!group.memberIds.includes(account.id)) {
          throw new StoreError(ERR.NOT_MEMBER, '你不在这个群里')
        }
        if (group.memberCount < 2) {
          throw new StoreError(ERR.GROUP_MIN_MEMBERS, '群聊至少需要 2 名成员，先用 /invite 邀请或让对方加入')
        }
        const mentions = resolveMentions(String(data.text ?? ''), store.members(group.id))
        const message = await serialize(() =>
          store.addMessage({
            groupId: group.id,
            senderId: account.id,
            text: data.text,
            mentions,
            replyTo: typeof data.replyTo === 'string' ? data.replyTo : null,
          }),
        )
        broadcastToAccounts(group.memberIds, evt('message.new', { message }))
        return send(session, ok(rid, { message }))
      }
      case 'messages.mentionNames': {
        requireAuth(session)
        const group = requireGroup(session, data)
        return send(session, ok(rid, { names: parseMentionNames(String(data.text ?? '')) }))
      }
      case 'dm.list': {
        const account = requireAuth(session)
        return send(session, ok(rid, { conversations: store.listDirects(account.id) }))
      }
      case 'dm.open': {
        const account = requireAuth(session)
        const direct = await openDirectFor(session, data)
        const messages = await store.history(direct.id, data.limit)
        return send(session, ok(rid, {
          conversation: store.directView(direct, account.id),
          messages,
        }))
      }
      case 'dm.send': {
        const account = requireAuth(session)
        const direct = await openDirectFor(session, data)
        const message = await serialize(() =>
          store.addDirectMessage({
            direct,
            senderId: account.id,
            text: data.text,
            replyTo: typeof data.replyTo === 'string' ? data.replyTo : null,
          }),
        )
        for (const memberId of direct.memberIds) {
          broadcastToAccounts([memberId], evt('dm.message', {
            conversation: store.directView(direct, memberId),
            message,
          }))
        }
        return send(session, ok(rid, { message }))
      }
      default:
        return send(session, fail(rid, ERR.BAD_REQUEST, `未知请求：${type}`))
    }
  }

  const server = net.createServer((socket) => {
    socket.setNoDelay(true)
    socket.setEncoding('utf8')
    const session = { socket, account: null, token: null }
    sessions.add(session)
    const decoder = createLineDecoder((frame) => {
      if (!frame || frame.t !== 'req') {
        send(session, fail(null, ERR.BAD_FRAME, '客户端帧必须是 req'))
        socket.destroy()
        return
      }
      handle(session, frame).catch((error) => {
        if (error instanceof StoreError) {
          send(session, fail(frame.rid ?? null, error.code, error.message))
        } else {
          logger.error?.('[chat-server] request failed', error)
          send(session, fail(frame.rid ?? null, ERR.INTERNAL, '服务器内部错误'))
        }
      })
    })
    socket.on('data', (chunk) => {
      try {
        decoder.push(chunk)
      } catch (error) {
        send(session, fail(null, error.code ?? ERR.BAD_FRAME, error.message))
        socket.destroy()
      }
    })
    socket.on('error', (error) => {
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') return
      logger.warn?.('[chat-server] socket error', error.message)
    })
    socket.on('close', () => {
      detach(session)
      sessions.delete(session)
    })
  })

  const boundPort = await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })

  let stopped = false
  return {
    store,
    host,
    port: boundPort,
    address: `tcp://${host}:${boundPort}`,
    async stop() {
      if (stopped) return
      stopped = true
      for (const session of sessions) session.socket.destroy()
      sessions.clear()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
