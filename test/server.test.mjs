import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatServer } from '../apps/chat-server/src/server.mjs';
import { createLineDecoder, encode, req } from '../packages/protocol/index.mjs';

class TestClient {
  constructor(port) {
    this.port = port;
    this.pending = new Map();
    this.waiters = [];
    this.events = [];
    this.rid = 0;
  }

  async connect() {
    this.socket = net.connect({ host: '127.0.0.1', port: this.port });
    this.socket.setEncoding('utf8');
    const decoder = createLineDecoder((frame) => this.#onFrame(frame));
    this.socket.on('data', (chunk) => decoder.push(chunk));
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve);
      this.socket.once('error', reject);
    });
    return this;
  }

  #onFrame(frame) {
    if (frame.t === 'res' && frame.rid != null && this.pending.has(frame.rid)) {
      const { resolve, reject } = this.pending.get(frame.rid);
      this.pending.delete(frame.rid);
      frame.ok ? resolve(frame.data ?? {}) : reject(Object.assign(new Error(frame.err?.message ?? 'error'), frame.err));
      return;
    }
    if (frame.t === 'evt') {
      this.events.push(frame);
      for (const waiter of [...this.waiters]) {
        if (waiter.event !== frame.e || waiter.taken) continue;
        waiter.taken = true;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(frame.data);
      }
    }
  }

  request(type, data) {
    const rid = `r${++this.rid}`;
    return new Promise((resolve, reject) => {
      this.pending.set(rid, { resolve, reject });
      this.socket.write(encode(req(rid, type, data)));
      setTimeout(() => {
        if (!this.pending.has(rid)) return;
        this.pending.delete(rid);
        reject(new Error(`timeout: ${type}`));
      }, 4000).unref();
    });
  }

  nextEvent(event, timeout = 3000) {
    const existing = this.events.find((e) => e.e === event);
    if (existing) {
      this.events.splice(this.events.indexOf(existing), 1);
      return Promise.resolve(existing.data);
    }
    return new Promise((resolve, reject) => {
      const waiter = { event, resolve, reject };
      this.waiters.push(waiter);
      setTimeout(() => {
        if (waiter.taken) return;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timeout waiting event: ${event}`));
      }, timeout).unref();
    });
  }

  drain() {
    this.events.length = 0;
  }

  close() {
    this.socket?.destroy();
  }
}

test('two clients can register, group, mention and reply', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tui-chat-test-'));
  const server = await createChatServer({ port: 0, dataDir, logger: { error() {}, warn() {} } });
  t.after(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const alice = await new TestClient(server.port).connect();
  const bob = await new TestClient(server.port).connect();
  t.after(() => { alice.close(); bob.close(); });

  const aliceAuth = await alice.request('auth.register', {
    username: 'alice',
    displayName: '爱丽丝',
    password: 'pass1234',
  });
  assert.equal(aliceAuth.account.username, 'alice');
  assert.ok(aliceAuth.token);

  const bobAuth = await bob.request('auth.register', {
    username: 'bob',
    displayName: '鲍勃',
    password: 'pass5678',
  });

  const { group } = await alice.request('groups.create', { name: '研发' });
  assert.equal(group.name, '研发');
  assert.deepEqual(group.memberIds, [aliceAuth.account.id]);

  const joined = await bob.request('groups.join', { groupId: group.id });
  assert.equal(joined.group.memberCount, 2);

  const list = await bob.request('groups.list');
  const found = list.groups.find((g) => g.id === group.id);
  assert.equal(found.joined, true);

  const first = await alice.request('messages.send', { groupId: group.id, text: '鲍勃你好' });
  const event = await bob.nextEvent('message.new');
  alice.drain(); // drop alice's own echo before waiting for bob's reply
  assert.equal(event.message.id, first.message.id);
  assert.equal(event.message.text, '鲍勃你好');

  const second = await bob.request('messages.send', {
    groupId: group.id,
    text: '@alice 收到，稍后看',
    replyTo: first.message.id,
  });
  assert.deepEqual(second.message.mentions, [aliceAuth.account.id]);
  assert.equal(second.message.replyTo.id, first.message.id);
  assert.match(second.message.replyTo.text, /鲍勃你好/);

  const aliceEvent = await alice.nextEvent('message.new');
  assert.deepEqual(aliceEvent.message.mentions, [aliceAuth.account.id]);

  const history = await alice.request('groups.open', { groupId: group.id, limit: 50 });
  assert.equal(history.messages.length, 2);
  assert.equal(history.members.length, 2);
  assert.equal(history.messages[1].senderId, bobAuth.account.id);
});

test('rejects bad credentials, non-members and duplicate names', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tui-chat-test-'));
  const server = await createChatServer({ port: 0, dataDir, logger: { error() {}, warn() {} } });
  t.after(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const client = await new TestClient(server.port).connect();
  const other = await new TestClient(server.port).connect();
  t.after(() => { client.close(); other.close(); });

  await client.request('auth.register', { username: 'carol', displayName: '卡罗', password: 'pass1234' });
  await other.request('auth.register', { username: 'dave', displayName: '戴夫', password: 'pass1234' });

  await assert.rejects(client.request('auth.register', {
    username: 'carol', displayName: '卡罗', password: 'pass1234',
  }), (error) => error.code === 'USERNAME_TAKEN');

  await assert.rejects(client.request('auth.login', { username: 'carol', password: 'wrong' }),
    (error) => error.code === 'CREDENTIALS');

  const { group } = await client.request('groups.create', { name: '私密' });
  await assert.rejects(other.request('messages.send', { groupId: group.id, text: '闯入' }),
    (error) => error.code === 'NOT_MEMBER');
  await assert.rejects(other.request('groups.open', { groupId: group.id }),
    (error) => error.code === 'NOT_MEMBER');

  const login = await other.request('auth.login', { username: 'dave', password: 'pass1234' });
  assert.equal(login.account.username, 'dave');
});
