// fake chat server: NDJSON over TCP with the request / event surface of
// docs/design/fake-tui.md §3. One session per connection; a session is
// authenticated by auth.register or auth.login and loses that when it closes.

import net from 'node:net'
import {
  ChatError,
  createLineDecoder,
  DEFAULT_HOST,
  DEFAULT_PORT,
  encode,
  ERR,
  isRecord,
  type Account,
  type EvtFrame,
  type ReqFrame,
  type ResFrame,
} from '../../../src/protocol/index.js'
import { ChatStore, type ServerLogger } from './store.js'

export interface ChatServerOptions {
  host?: string
  /** 0 picks a free port. */
  port?: number
  dataDir: string
  logger?: ServerLogger
}

export interface ChatServer {
  host: string
  port: number
  store: ChatStore
  /** Closes every connection and the listener, then waits for queued disk writes. Idempotent. */
  stop(): Promise<void>
}

interface Session {
  socket: net.Socket
  account: Account | null
}

const consoleLogger: ServerLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
}

export async function createChatServer(options: ChatServerOptions): Promise<ChatServer> {
  const host = options.host ?? DEFAULT_HOST
  const port = options.port ?? DEFAULT_PORT
  const logger = options.logger ?? consoleLogger
  const store = await ChatStore.open(options.dataDir, logger)
  const sessions = new Set<Session>()
  const online = new Map<string, Set<Session>>() // accountId -> its authenticated connections

  function send(session: Session, frame: ResFrame | EvtFrame): void {
    if (session.socket.destroyed) return
    try {
      session.socket.write(encode(frame))
    } catch {
      // The client may be gone already; that is not a server fault.
    }
  }

  function broadcast(accountIds: Iterable<string>, frame: EvtFrame): void {
    const seen = new Set<string>()
    for (const id of accountIds) {
      if (seen.has(id)) continue
      seen.add(id)
      for (const session of online.get(id) ?? []) send(session, frame)
    }
  }

  function setPresence(account: Account, state: 'online' | 'offline'): void {
    const frame: EvtFrame = { t: 'evt', e: 'presence.changed', data: { username: account.username, state } }
    for (const session of sessions) {
      if (session.account !== null) send(session, frame)
    }
  }

  function detach(session: Session): void {
    const account = session.account
    if (account === null) return
    session.account = null
    const connections = online.get(account.id)
    connections?.delete(session)
    if (connections !== undefined && connections.size === 0) {
      online.delete(account.id)
      setPresence(account, 'offline')
      logger.info?.(`[chat-server] @${account.username} 已断开`)
    }
  }

  /** Registers the session under `account`, leaving any account it was logged in as before. */
  function authenticate(session: Session, account: Account): void {
    if (session.account?.id === account.id) return // already logged in as this account
    detach(session)
    session.account = account
    let connections = online.get(account.id)
    if (connections === undefined) online.set(account.id, (connections = new Set()))
    connections.add(session)
    if (connections.size === 1) setPresence(account, 'online')
    logger.info?.(`[chat-server] @${account.username} 已登录`)
  }

  function requireAuth(session: Session): Account {
    if (session.account === null) throw new ChatError(ERR.UNAUTHORIZED, '请先登录')
    return session.account
  }

  function needString(data: Record<string, unknown>, key: string): string {
    const value = data[key]
    if (typeof value !== 'string' || value === '') throw new ChatError(ERR.BAD_REQUEST, `缺少 ${key}`)
    return value
  }

  /** The group's members, once the caller is known to be one of them. */
  function memberIdsOf(groupId: string, accountId: string): string[] {
    const memberIds = store.groupMemberIds(groupId)
    if (memberIds === null) throw new ChatError(ERR.NOT_FOUND, '群不存在')
    if (!memberIds.includes(accountId)) throw new ChatError(ERR.NOT_MEMBER, '你不在这个群里')
    return memberIds
  }

  function handle(session: Session, frame: ReqFrame): void {
    const rid = frame.rid
    const reply = (data?: unknown): void => send(session, { t: 'res', rid, ok: true, data })
    try {
      const data = isRecord(frame.data) ? frame.data : {}
      switch (frame.type) {
        case 'auth.register': {
          const account = store.register({ username: data.username, displayName: data.displayName, password: data.password })
          authenticate(session, account)
          return reply({ account })
        }
        case 'auth.login': {
          const account = store.verifyPassword(needString(data, 'username'), typeof data.password === 'string' ? data.password : '')
          if (account === null) throw new ChatError(ERR.CREDENTIALS, '用户名或密码错误')
          authenticate(session, account)
          return reply({ account })
        }
        case 'groups.list':
          return reply({ groups: store.groupsOf(requireAuth(session).id) })
        case 'groups.create': {
          const me = requireAuth(session)
          const group = store.createGroup(data.name, me.id)
          broadcast(store.groupMemberIds(group.id) ?? [], { t: 'evt', e: 'group.created', data: { group } })
          return reply({ group })
        }
        case 'groups.invite': {
          const me = requireAuth(session)
          const group = store.invite(needString(data, 'groupId'), me.id, needString(data, 'username').trim())
          broadcast(store.groupMemberIds(group.id) ?? [], { t: 'evt', e: 'group.joined', data: { group } })
          return reply()
        }
        case 'groups.open': {
          const me = requireAuth(session)
          const groupId = needString(data, 'groupId')
          memberIdsOf(groupId, me.id)
          return reply({ group: store.group(groupId), messages: store.history(groupId, data.limit) })
        }
        case 'messages.send': {
          const me = requireAuth(session)
          const groupId = needString(data, 'groupId')
          const memberIds = memberIdsOf(groupId, me.id)
          const message = store.appendGroupMessage({ groupId, senderId: me.id, text: data.text, replyTo: data.replyTo })
          broadcast(memberIds, { t: 'evt', e: 'message.new', data: { message } })
          return reply()
        }
        case 'dm.list':
          return reply({ conversations: store.conversationsOf(requireAuth(session).id) })
        case 'dm.open': {
          const me = requireAuth(session)
          let direct
          if (data.conversationId !== undefined) {
            direct = store.direct(needString(data, 'conversationId'))
            if (direct === null) throw new ChatError(ERR.NOT_FOUND, '私聊不存在')
          } else {
            const peer = store.accountByUsername(needString(data, 'username').trim())
            if (peer === null) throw new ChatError(ERR.NOT_FOUND, '用户不存在')
            direct = store.ensureDirect(me.id, peer.id)
          }
          if (!direct.memberIds.includes(me.id)) throw new ChatError(ERR.NOT_MEMBER, '你不在这个私聊里')
          return reply({ conversation: store.conversation(direct, me.id), messages: store.history(direct.id, data.limit) })
        }
        case 'dm.send': {
          const me = requireAuth(session)
          const direct = store.direct(needString(data, 'conversationId'))
          if (direct === null) throw new ChatError(ERR.NOT_FOUND, '私聊不存在')
          const message = store.appendDirectMessage({ conversationId: direct.id, senderId: me.id, text: data.text, replyTo: data.replyTo })
          for (const memberId of direct.memberIds) {
            broadcast([memberId], {
              t: 'evt',
              e: 'dm.message',
              data: { conversation: store.conversation(direct, memberId), message },
            })
          }
          return reply()
        }
        default:
          throw new ChatError(ERR.BAD_REQUEST, `未知请求：${frame.type}`)
      }
    } catch (error) {
      if (error instanceof ChatError) {
        send(session, { t: 'res', rid, ok: false, err: { code: error.code, message: error.message } })
        return
      }
      logger.error?.(`[chat-server] 请求处理失败：${error instanceof Error ? error.message : String(error)}`)
      send(session, { t: 'res', rid, ok: false, err: { code: ERR.INTERNAL, message: '服务器内部错误' } })
    }
  }

  const server = net.createServer((socket) => {
    socket.setNoDelay(true)
    socket.setEncoding('utf8')
    const session: Session = { socket, account: null }
    sessions.add(session)
    const rejectFrame = (message: string): void => {
      send(session, { t: 'res', rid: null, ok: false, err: { code: ERR.BAD_FRAME, message } })
      socket.destroy()
    }
    const decoder = createLineDecoder((frame) => {
      if (!isRecord(frame) || frame.t !== 'req' || typeof frame.type !== 'string') {
        rejectFrame('客户端帧必须是 req')
        return
      }
      handle(session, { t: 'req', rid: typeof frame.rid === 'string' ? frame.rid : null, type: frame.type, data: frame.data })
    })
    socket.on('data', (chunk: string) => {
      try {
        decoder.push(chunk)
      } catch (error) {
        rejectFrame(error instanceof Error ? error.message : '坏帧')
      }
    })
    socket.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ECONNRESET' && code !== 'EPIPE') logger.warn?.(`[chat-server] 连接错误：${error.message}`)
    })
    socket.on('close', () => {
      detach(session)
      sessions.delete(session)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const boundPort = typeof address === 'object' && address !== null ? address.port : port

  let stopped = false
  return {
    host,
    port: boundPort,
    store,
    async stop() {
      if (stopped) return
      stopped = true
      for (const session of sessions) session.socket.destroy()
      sessions.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await store.flush()
    },
  }
}
