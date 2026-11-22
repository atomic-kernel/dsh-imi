import net from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  ERR,
  PROTOCOL_VERSION,
  encode,
  ok,
  fail,
  evt,
  createLineDecoder,
  parseMentionNames,
  resolveMentions,
} from '../../../packages/protocol/index.mjs';
import { ChatStore, StoreError } from './store.mjs';

/**
 * Start the mock chat server.
 *
 * @param {{ host?: string, port?: number, dataDir: string, logger?: Console }} options
 */
export async function createChatServer(options) {
  const host = options.host ?? '127.0.0.1';
  const dataDir = options.dataDir;
  const logger = options.logger ?? console;
  const store = new ChatStore(dataDir);
  await store.init();

  const sessions = new Set();
  const tokens = new Map(); // token -> accountId
  const online = new Map(); // accountId -> Set<session>
  let mutationQueue = Promise.resolve();

  function serialize(task) {
    const run = mutationQueue.then(task, task);
    mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function send(session, frame) {
    if (session.socket.destroyed) return;
    session.socket.write(encode(frame));
  }

  function broadcastToAccounts(accountIds, frame) {
    const seen = new Set();
    for (const id of accountIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      for (const session of online.get(id) ?? []) send(session, frame);
    }
  }

  function broadcastPresence(account, state) {
    const frame = evt('presence.changed', {
      accountId: account.id,
      username: account.username,
      displayName: account.displayName,
      state,
      at: new Date().toISOString(),
    });
    for (const session of sessions) {
      if (session.account) send(session, frame);
    }
  }

  function authenticate(session, account, token) {
    session.account = account;
    session.token = token;
    tokens.set(token, account.id);
    let set = online.get(account.id);
    if (!set) {
      set = new Set();
      online.set(account.id, set);
    }
    set.add(session);
  }

  function detach(session) {
    const account = session.account;
    session.account = null;
    if (!account) return;
    const set = online.get(account.id);
    if (set) {
      set.delete(session);
      if (set.size === 0) {
        online.delete(account.id);
        broadcastPresence(account, 'offline');
      }
    }
  }

  function requireAuth(session) {
    if (!session.account) throw new StoreError(ERR.UNAUTHORIZED, '请先登录');
    return session.account;
  }

  function requireGroup(session, data) {
    requireAuth(session);
    const groupId = typeof data?.groupId === 'string' ? data.groupId : '';
    if (!groupId) throw new StoreError(ERR.BAD_REQUEST, '缺少 groupId');
    const group = store.groupByIdSafe(groupId);
    if (!group) throw new StoreError(ERR.NOT_FOUND, '群不存在');
    return group;
  }

  async function handle(session, frame) {
    const rid = frame.rid ?? null;
    const type = frame.type;
    const data = frame.data ?? {};
    if (typeof type !== 'string' || !type) {
      return send(session, fail(rid, ERR.BAD_REQUEST, '缺少请求类型'));
    }
    switch (type) {
      case 'ping':
        return send(session, ok(rid, { time: new Date().toISOString() }));
      case 'server.info':
        return send(session, ok(rid, {
          name: 'tui-office-chat',
          version: PROTOCOL_VERSION,
          time: new Date().toISOString(),
        }));
      case 'auth.register': {
        const account = await serialize(() => store.register({
          username: data.username,
          displayName: data.displayName,
          password: data.password,
        }));
        const token = randomBytes(24).toString('hex');
        authenticate(session, account, token);
        broadcastPresence(account, 'online');
        return send(session, ok(rid, { account, token }));
      }
      case 'auth.login': {
        const account = store.verifyPassword(data.username, data.password);
        if (!account) throw new StoreError(ERR.CREDENTIALS, '用户名或密码错误');
        const token = randomBytes(24).toString('hex');
        authenticate(session, account, token);
        broadcastPresence(account, 'online');
        return send(session, ok(rid, { account, token }));
      }
      case 'auth.resume': {
        const accountId = tokens.get(String(data.token ?? ''));
        const account = accountId ? store.accountById(accountId) : null;
        if (!account) throw new StoreError(ERR.UNAUTHORIZED, '登录已失效，请重新登录');
        authenticate(session, account, String(data.token));
        broadcastPresence(account, 'online');
        return send(session, ok(rid, { account, token: String(data.token) }));
      }
      case 'auth.me':
        return send(session, ok(rid, { account: requireAuth(session) }));
      case 'groups.list': {
        const account = requireAuth(session);
        return send(session, ok(rid, { groups: store.listGroups(account.id) }));
      }
      case 'groups.create': {
        const account = requireAuth(session);
        const group = await serialize(() => store.createGroup({ name: data.name, ownerId: account.id }));
        broadcastToAccounts(group.memberIds, evt('group.created', { group }));
        return send(session, ok(rid, { group }));
      }
      case 'groups.join': {
        const account = requireAuth(session);
        const group = await serialize(() => store.joinGroup({ groupId: data.groupId, accountId: account.id }));
        broadcastToAccounts(group.memberIds, evt('group.joined', {
          group,
          member: { id: account.id, username: account.username, displayName: account.displayName },
        }));
        return send(session, ok(rid, { group }));
      }
      case 'groups.open': {
        const account = requireAuth(session);
        const group = requireGroup(session, data);
        const messages = await store.history(group.id, data.limit);
        const members = store.members(group.id);
        if (!group.memberIds.includes(account.id)) {
          // Peeking is allowed only for joining; reading is for members.
          throw new StoreError(ERR.NOT_MEMBER, '你还没加入这个群');
        }
        return send(session, ok(rid, { group, messages, members }));
      }
      case 'members.list': {
        requireAuth(session);
        const group = requireGroup(session, data);
        return send(session, ok(rid, { members: store.members(group.id) }));
      }
      case 'messages.send': {
        const account = requireAuth(session);
        const group = requireGroup(session, data);
        const members = store.members(group.id);
        const mentions = resolveMentions(String(data.text ?? ''), members);
        const message = await store.addMessage({
          groupId: group.id,
          senderId: account.id,
          text: data.text,
          mentions,
          replyTo: typeof data.replyTo === 'string' ? data.replyTo : null,
        });
        broadcastToAccounts(group.memberIds, evt('message.new', { message }));
        return send(session, ok(rid, { message }));
      }
      case 'messages.mentionNames': {
        requireAuth(session);
        const group = requireGroup(session, data);
        return send(session, ok(rid, { names: parseMentionNames(String(data.text ?? '')) }));
      }
      default:
        return send(session, fail(rid, ERR.BAD_REQUEST, `未知请求：${type}`));
    }
  }

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    const session = { socket, account: null, token: null };
    sessions.add(session);
    const decoder = createLineDecoder((frame) => {
      if (!frame || frame.t !== 'req') {
        send(session, fail(null, ERR.BAD_FRAME, '客户端帧必须是 req'));
        return;
      }
      handle(session, frame).catch((error) => {
        if (error instanceof StoreError) {
          send(session, fail(frame.rid ?? null, error.code, error.message));
        } else {
          logger.error?.('[chat-server] request failed', error);
          send(session, fail(frame.rid ?? null, ERR.INTERNAL, '服务器内部错误'));
        }
      });
    });
    socket.on('data', (chunk) => {
      try {
        decoder.push(chunk);
      } catch (error) {
        send(session, fail(null, error.code ?? ERR.BAD_FRAME, error.message));
        socket.destroy();
      }
    });
    socket.on('error', (error) => {
      // Clients (and probes) often close mid-write; that is not a server fault.
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') return;
      logger.warn?.('[chat-server] socket error', error.message);
    });
    socket.on('close', () => {
      detach(session);
      sessions.delete(session);
    });
  });

  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 7474, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });

  return {
    store,
    host,
    port,
    address: `tcp://${host}:${port}`,
    async stop() {
      for (const session of sessions) session.socket.destroy();
      sessions.clear();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
