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

test('group chat needs two members and supports invite, mention and reply', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tui-chat-test-'));
  const server = await createChatServer({ port: 0, dataDir, logger: { error() {}, warn() {} } });
  t.after(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const alice = await new TestClient(server.port).connect();
  const bob = await new TestClient(server.port).connect();
  const carol = await new TestClient(server.port).connect();
  t.after(() => { alice.close(); bob.close(); carol.close(); });

  const aliceAuth = await alice.request('auth.register', {
    username: 'alice2', displayName: '爱丽丝', password: 'pass1234',
  });
  const bobAuth = await bob.request('auth.register', {
    username: 'bob2', displayName: '鲍勃', password: 'pass5678',
  });
  await carol.request('auth.register', { username: 'carol2', displayName: '卡罗', password: 'pass9012' });

  const { group } = await alice.request('groups.create', { name: '两人项目组' });
  assert.equal(group.memberCount, 1);
  await assert.rejects(alice.request('messages.send', { groupId: group.id, text: '有人吗' }),
    (error) => error.code === 'GROUP_MIN_MEMBERS');

  await assert.rejects(carol.request('groups.invite', { groupId: group.id, username: 'bob2' }),
    (error) => error.code === 'NOT_MEMBER');
  await assert.rejects(alice.request('groups.invite', { groupId: group.id, username: 'nobody' }),
    (error) => error.code === 'NOT_FOUND');

  const invited = await alice.request('groups.invite', { groupId: group.id, username: 'bob2' });
  assert.equal(invited.group.memberCount, 2);
  assert.ok(invited.group.memberIds.includes(bobAuth.account.id));
  const joinEvent = await bob.nextEvent('group.joined');
  assert.equal(joinEvent.group.id, group.id);

  const first = await alice.request('messages.send', {
    groupId: group.id,
    text: '@bob2 看下这个 bug',
  });
  const event = await bob.nextEvent('message.new');
  assert.equal(event.message.id, first.message.id);
  assert.deepEqual(event.message.mentions, [bobAuth.account.id]);

  alice.drain(); // sender also receives its own message.new
  const reply = await bob.request('messages.send', {
    groupId: group.id,
    text: '收到',
    replyTo: first.message.id,
  });
  assert.equal(reply.message.replyTo.id, first.message.id);
  const aliceEvent = await alice.nextEvent('message.new');
  assert.equal(aliceEvent.message.text, '收到');
  assert.equal(aliceEvent.message.senderId, bobAuth.account.id);
  assert.deepEqual(aliceEvent.message.mentions, []);
});

test('one-to-one chat is private, quote-only and never resolves mentions', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tui-chat-dm-'));
  const server = await createChatServer({ port: 0, dataDir, logger: { error() {}, warn() {} } });
  t.after(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const alice = await new TestClient(server.port).connect();
  const bob = await new TestClient(server.port).connect();
  const carol = await new TestClient(server.port).connect();
  t.after(() => { alice.close(); bob.close(); carol.close(); });

  const aliceAuth = await alice.request('auth.register', {
    username: 'alice3', displayName: '爱丽丝', password: 'pass1234',
  });
  const bobAuth = await bob.request('auth.register', {
    username: 'bob3', displayName: '鲍勃', password: 'pass5678',
  });
  await carol.request('auth.register', { username: 'carol3', displayName: '卡罗', password: 'pass9012' });

  const empty = await alice.request('dm.list', {});
  assert.deepEqual(empty.conversations, []);

  const opened = await alice.request('dm.open', { username: 'bob3' });
  assert.equal(opened.conversation.peer.username, 'bob3');
  assert.equal(opened.conversation.peer.id, bobAuth.account.id);
  assert.deepEqual(opened.messages, []);

  const sent = await alice.request('dm.send', {
    conversationId: opened.conversation.id,
    text: '@bob3 这句只发给你',
  });
  assert.equal(sent.message.kind, 'dm');
  assert.equal(sent.message.recipientId, bobAuth.account.id);
  assert.equal(sent.message.senderId, aliceAuth.account.id);
  assert.deepEqual(sent.message.mentions, []);

  const dmEvent = await bob.nextEvent('dm.message');
  assert.equal(dmEvent.conversation.peer.username, 'alice3');
  assert.equal(dmEvent.message.id, sent.message.id);
  assert.deepEqual(dmEvent.message.mentions, []);

  alice.drain(); // the sender also receives its own dm.message
  const reply = await bob.request('dm.send', {
    conversationId: opened.conversation.id,
    text: '收到，这也只回给你',
    replyTo: sent.message.id,
  });
  assert.equal(reply.message.replyTo.id, sent.message.id);
  assert.match(reply.message.replyTo.text, /只发给你/);

  const aliceEvent = await alice.nextEvent('dm.message');
  assert.equal(aliceEvent.message.text, '收到，这也只回给你');
  assert.equal(aliceEvent.conversation.peer.id, bobAuth.account.id);

  const history = await bob.request('dm.open', { conversationId: opened.conversation.id });
  assert.equal(history.messages.length, 2);
  assert.equal(history.messages[0].senderId, aliceAuth.account.id);
  assert.equal(history.messages[1].senderId, bobAuth.account.id);

  const aliceList = await alice.request('dm.list');
  assert.equal(aliceList.conversations.length, 1);
  assert.equal(aliceList.conversations[0].peer.username, 'bob3');
  const bobList = await bob.request('dm.list');
  assert.equal(bobList.conversations.length, 1);
  assert.equal(bobList.conversations[0].peer.username, 'alice3');
  const carolList = await carol.request('dm.list');
  assert.deepEqual(carolList.conversations, []);

  // A third account cannot read or write the alice-bob conversation.
  await assert.rejects(carol.request('dm.open', { conversationId: opened.conversation.id }),
    (error) => error.code === 'NOT_MEMBER');
  await assert.rejects(carol.request('dm.send', { conversationId: opened.conversation.id, text: '偷看' }),
    (error) => error.code === 'NOT_MEMBER');
  // Mention syntax in a one-to-one message is just text: no notifications.
  bob.drain();
  await alice.request('dm.send', { conversationId: opened.conversation.id, text: '@carol3 你好' });
  const bobSecond = await bob.nextEvent('dm.message');
  assert.deepEqual(bobSecond.message.mentions, []);
  assert.equal(bobSecond.message.recipientId, bobAuth.account.id);
  await carol.request('dm.list'); // round-trip barrier before checking events
  assert.equal(carol.events.filter((event) => event.e === 'dm.message').length, 0);

  await assert.rejects(alice.request('dm.open', { username: 'alice3' }),
    (error) => error.code === 'BAD_REQUEST');
  await assert.rejects(alice.request('dm.open', { username: 'nobody' }),
    (error) => error.code === 'NOT_FOUND');
  await assert.rejects(alice.request('dm.send', { conversationId: opened.conversation.id, text: '', }),
    (error) => error.code === 'TEXT_INVALID');
  await assert.rejects(alice.request('dm.send', {
    conversationId: opened.conversation.id,
    text: '引用坏消息',
    replyTo: 'not-a-message',
  }), (error) => error.code === 'REPLY_INVALID');
});

test('direct conversations survive a server restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tui-chat-dm-restart-'));
  let server = null;
  t.after(async () => {
    if (server) await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  server = await createChatServer({ port: 0, dataDir, logger: { error() {}, warn() {} } });
  let alice = await new TestClient(server.port).connect();
  let bob = await new TestClient(server.port).connect();
  await alice.request('auth.register', { username: 'alice4', displayName: '爱丽丝', password: 'pass1234' });
  await bob.request('auth.register', { username: 'bob4', displayName: '鲍勃', password: 'pass5678' });
  const opened = await alice.request('dm.open', { username: 'bob4' });
  const sent = await alice.request('dm.send', {
    conversationId: opened.conversation.id,
    text: '重启后还能看到吗',
  });
  alice.close();
  bob.close();
  await server.stop();

  server = await createChatServer({ port: 0, dataDir, logger: { error() {}, warn() {} } });
  alice = await new TestClient(server.port).connect();
  await alice.request('auth.login', { username: 'alice4', password: 'pass1234' });
  const list = await alice.request('dm.list');
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].peer.username, 'bob4');
  assert.equal(list.conversations[0].lastMessage.id, sent.message.id);
  const reopened = await alice.request('dm.open', { conversationId: opened.conversation.id });
  assert.equal(reopened.messages.length, 1);
  assert.equal(reopened.messages[0].text, '重启后还能看到吗');
  alice.close();
});
