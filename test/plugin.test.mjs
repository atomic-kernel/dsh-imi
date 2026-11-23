import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatServer } from '../apps/chat-server/src/server.mjs';
import { WindowStore } from '../packages/dsh-im-tui/src/windows.mjs';
import { ChatBotClient } from '../packages/dsh-im-tui/src/chat-client.mjs';
import {
  assistantText,
  chunkText,
  formatModel,
  parseQuestionAnswer,
  shortId,
} from '../packages/dsh-im-tui/src/format.mjs';
import { createLineDecoder, encode, req } from '../packages/protocol/index.mjs';

class PlainClient {
  constructor(port) {
    this.port = port;
    this.pending = new Map();
    this.rid = 0;
  }

  async connect() {
    this.socket = net.connect({ host: '127.0.0.1', port: this.port });
    this.socket.setEncoding('utf8');
    this.decoder = createLineDecoder((frame) => {
      if (frame.t === 'res' && this.pending.has(frame.rid)) {
        const { resolve, reject } = this.pending.get(frame.rid);
        this.pending.delete(frame.rid);
        frame.ok ? resolve(frame.data) : reject(Object.assign(new Error(frame.err.message), frame.err));
      }
      if (frame.t === 'evt') this.events?.push(frame);
    });
    this.socket.on('data', (chunk) => this.decoder.push(chunk));
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve);
      this.socket.once('error', reject);
    });
    this.events = [];
    return this;
  }

  request(type, data) {
    const rid = `t${++this.rid}`;
    return new Promise((resolve, reject) => {
      this.pending.set(rid, { resolve, reject });
      this.socket.write(encode(req(rid, type, data)));
    });
  }

  close() {
    this.socket?.destroy();
  }
}

function waitFor(emitter, event, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${event}`)), timeout);
    timer.unref?.();
    emitter.once(event, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

test('format helpers', () => {
  assert.equal(shortId('abcdefghijkl'), 'abcdefgh');
  assert.equal(
    assistantText({ content: [{ type: 'text', text: 'a' }, { type: 'tool_use' }, { type: 'text', text: 'b' }] }),
    'a\nb',
  );
  const chunks = chunkText('x'.repeat(100), 40);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((chunk) => chunk.length <= 40));
  assert.equal(formatModel({ provider: 'p', model: 'm', reasoningEffort: 'high' }), 'p/m · effort=high');

  const single = { id: 'q1', question: '选一个', options: [{ label: 'A' }, { label: 'B' }] };
  assert.deepEqual(parseQuestionAnswer('2', single), { id: 'q1', selected: ['B'] });
  assert.deepEqual(parseQuestionAnswer('B', single), { id: 'q1', selected: ['B'] });
  assert.deepEqual(parseQuestionAnswer('自定义', single), { id: 'q1', selected: [], custom: '自定义' });

  const multi = { id: 'q2', question: '多选', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] };
  assert.deepEqual(parseQuestionAnswer('1,3', multi), { id: 'q2', selected: ['A', 'C'] });

  const approval = {
    id: 'q3',
    question: '批准？',
    options: [{ label: '拒绝' }, { label: '允许' }],
    intent: { kind: 'approval', approve: '允许', reject: '拒绝' },
  };
  assert.deepEqual(parseQuestionAnswer('允许', approval), { id: 'q3', selected: ['允许'] });
  assert.equal(parseQuestionAnswer('随便', approval), null);
});

test('window store persists and reloads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'im-window-'));
  try {
    const file = join(dir, 'windows', 'dshbot.json');
    const store = new WindowStore(file);
    await store.load();
    await store.set({
      sessionId: 's1',
      cwd: '/tmp',
      provider: 'p',
      model: 'm',
      source: { kind: 'group', groupId: 'g1', name: '研发' },
    });
    const reloaded = new WindowStore(file);
    await reloaded.load();
    assert.equal(reloaded.get().sessionId, 's1');
    assert.equal(reloaded.get().cwd, '/tmp');
    assert.equal(reloaded.get().source.groupId, 'g1');
    await reloaded.set({ sessionId: null, source: null });
    assert.equal(reloaded.get().sessionId, null);
    assert.equal(reloaded.get().source, null);
    const raw = await readFile(file, 'utf8');
    assert.match(raw, /"version": 2/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bot chat client logs in, joins, receives and sends', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'im-bot-'));
  const server = await createChatServer({ port: 0, dataDir, logger: { error() {}, warn() {} } });
  t.after(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const human = await new PlainClient(server.port).connect();
  const auth = await human.request('auth.register', { username: 'alice', displayName: '爱丽丝', password: 'pass1234' });
  const { group } = await human.request('groups.create', { name: '研发' });

  const bot = new ChatBotClient({
    host: '127.0.0.1',
    port: server.port,
    username: 'dshbot',
    password: 'botpass1234',
    logger: { info() {}, warn() {}, error() {} },
  });
  // The bot account must exist before login. Registering it on the human
  // connection also switches that connection to the bot, so log back in.
  await human.request('auth.register', { username: 'dshbot', displayName: '机器人', password: 'botpass1234' }).catch(() => {});
  await human.request('auth.login', { username: 'alice', password: 'pass1234' });
  bot.start();
  const account = await waitFor(bot, 'ready');
  assert.equal(account.username, 'dshbot');
  await bot.joinGroup(group.id);
  t.after(() => { bot.stop(); human.close(); });

  const received = waitFor(bot, 'message');
  await human.request('messages.send', { groupId: group.id, text: 'hello bot' });
  const message = await received;
  assert.equal(message.text, 'hello bot');

  const sent = await bot.sendMessage(group.id, 'hello human');
  assert.equal(sent.senderName, '机器人');
  const humanEvents = human.events.filter((event) => event.e === 'message.new');
  assert.ok(humanEvents.some((event) => event.data.message.text === 'hello human'));
  assert.equal(auth.account.username, 'alice');

  const dm = await human.request('dm.open', { username: 'dshbot' });
  const dmReceived = waitFor(bot, 'dm-message');
  await human.request('dm.send', { conversationId: dm.conversation.id, text: 'hello dm' });
  const dmEvent = await dmReceived;
  assert.equal(dmEvent.message.text, 'hello dm');
  assert.equal(dmEvent.conversation.peer.username, 'alice');

  const dmSent = await bot.sendDirect(dm.conversation.id, 'hello dm back');
  assert.equal(dmSent.senderName, '机器人');
  const humanDm = human.events.filter((event) => event.e === 'dm.message');
  assert.ok(humanDm.some((event) => event.data.message.text === 'hello dm back'));
});
