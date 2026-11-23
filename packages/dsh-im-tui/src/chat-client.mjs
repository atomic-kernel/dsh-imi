import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createLineDecoder, encode, req } from '../../protocol/index.mjs';

/**
 * TCP client for the mock chat server, used by the DSH host plugin.
 *
 * Emits:
 *   ready(account)         logged in
 *   message(message)       a new group message
 *   dm-message(data)       a new one-to-one message ({ conversation, message })
 *   group(event, data)     group.created / group.joined
 *   auth-error(error)      login rejected; the client keeps retrying
 *   close(reason)          socket closed (before a reconnect attempt)
 */
export class ChatBotClient extends EventEmitter {
  constructor(options) {
    super();
    this.host = options.host;
    this.port = options.port;
    this.username = options.username;
    this.password = options.password;
    this.logger = options.logger ?? console;
    this.pending = new Map();
    this.rid = 0;
    this.socket = null;
    this.account = null;
    this.stopped = false;
    this.retry = 0;
    this.retryTimer = null;
  }

  start() {
    this.stopped = false;
    this.#connect();
    return this;
  }

  #connect() {
    if (this.stopped) return;
    const socket = net.connect({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setEncoding('utf8');
    const decoder = createLineDecoder((frame) => this.#onFrame(frame));
    socket.on('data', (chunk) => {
      try {
        decoder.push(chunk);
      } catch (error) {
        this.logger.warn?.('[dsh-im-tui] bad frame:', error.message);
        socket.destroy();
      }
    });
    socket.on('error', (error) => {
      this.logger.warn?.(`[dsh-im-tui] chat socket error: ${error.message}`);
    });
    socket.on('close', () => this.#onClose());
    socket.once('connect', () => {
      this.logger.info?.(`[dsh-im-tui] connected to ${this.host}:${this.port}`);
      this.#login().catch((error) => {
        this.logger.warn?.(`[dsh-im-tui] login failed: ${error.message}`);
        this.emit('auth-error', error);
        socket.destroy();
      });
    });
  }

  async #login() {
    const data = await this.request('auth.login', {
      username: this.username,
      password: this.password,
    });
    this.account = data.account;
    this.retry = 0;
    this.logger.info?.(`[dsh-im-tui] logged in as @${this.account.username}`);
    this.emit('ready', this.account);
  }

  #onFrame(frame) {
    if (frame.t === 'res' && frame.rid != null && this.pending.has(frame.rid)) {
      const { resolve, reject } = this.pending.get(frame.rid);
      this.pending.delete(frame.rid);
      if (frame.ok) resolve(frame.data ?? {});
      else reject(Object.assign(new Error(frame.err?.message ?? 'request failed'), frame.err ?? {}));
      return;
    }
    if (frame.t !== 'evt') return;
    if (frame.e === 'message.new') this.emit('message', frame.data.message);
    else if (frame.e === 'dm.message') this.emit('dm-message', frame.data);
    else if (frame.e === 'group.created' || frame.e === 'group.joined') this.emit('group', frame.e, frame.data);
    else if (frame.e === 'presence.changed') this.emit('presence', frame.data);
  }

  #onClose() {
    this.socket = null;
    const error = new Error('chat connection closed');
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    this.emit('close');
    if (this.stopped) return;
    this.retry = Math.min(this.retry + 1, 6);
    const delay = Math.min(30_000, 500 * 2 ** this.retry);
    this.logger.info?.(`[dsh-im-tui] reconnecting in ${delay}ms`);
    this.retryTimer = setTimeout(() => this.#connect(), delay);
    this.retryTimer.unref?.();
  }

  request(type, data, timeoutMs = 10_000) {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('chat client is not connected'));
    }
    const rid = `p${++this.rid}`;
    return new Promise((resolve, reject) => {
      this.pending.set(rid, { resolve, reject });
      this.socket.write(encode(req(rid, type, data)));
      const timer = setTimeout(() => {
        if (!this.pending.has(rid)) return;
        this.pending.delete(rid);
        reject(new Error(`chat request timed out: ${type}`));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  listGroups() {
    return this.request('groups.list').then((data) => data.groups);
  }

  joinGroup(groupId) {
    return this.request('groups.join', { groupId }).then((data) => data.group);
  }

  sendMessage(groupId, text, replyTo) {
    return this.request('messages.send', {
      groupId,
      text,
      ...(replyTo ? { replyTo } : {}),
    }).then((data) => data.message);
  }

  listDirects() {
    return this.request('dm.list').then((data) => data.conversations);
  }

  openDirect(target) {
    return this.request('dm.open', target);
  }

  sendDirect(conversationId, text, replyTo) {
    return this.request('dm.send', {
      conversationId,
      text,
      ...(replyTo ? { replyTo } : {}),
    }).then((data) => data.message);
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.socket?.destroy();
    this.socket = null;
    for (const { reject } of this.pending.values()) reject(new Error('chat client stopped'));
    this.pending.clear();
  }
}
