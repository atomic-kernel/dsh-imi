import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatServer } from '../apps/chat-server/src/server.mjs';
import { apply } from '../packages/dsh-im-tui/src/index.mjs';
import { createLineDecoder, encode, req } from '../packages/protocol/index.mjs';

const quiet = { info() {}, warn() {}, error() {} };

class ChatClient {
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
      if (frame.ok) resolve(frame.data ?? {});
      else reject(Object.assign(new Error(frame.err?.message ?? 'request failed'), frame.err ?? {}));
      return;
    }
    if (frame.t !== 'evt') return;
    const index = this.waiters.findIndex((waiter) => waiter.event === frame.e && waiter.predicate(frame.data));
    if (index !== -1) {
      const [waiter] = this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(frame.data);
      return;
    }
    this.events.push(frame);
  }

  request(type, data, timeoutMs = 5000) {
    const rid = `w${++this.rid}`;
    return new Promise((resolve, reject) => {
      this.pending.set(rid, { resolve, reject });
      this.socket.write(encode(req(rid, type, data)));
      const timer = setTimeout(() => {
        if (!this.pending.has(rid)) return;
        this.pending.delete(rid);
        reject(new Error(`timeout: ${type}`));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  waitForEvent(event, predicate = () => true, timeoutMs = 5000) {
    const index = this.events.findIndex((frame) => frame.e === event && predicate(frame.data));
    if (index !== -1) {
      const [frame] = this.events.splice(index, 1);
      return Promise.resolve(frame.data);
    }
    return new Promise((resolve, reject) => {
      const waiter = { event, predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const at = this.waiters.indexOf(waiter);
        if (at !== -1) this.waiters.splice(at, 1);
        reject(new Error(`timeout waiting event: ${event}`));
      }, timeoutMs);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  clearEvents() {
    this.events.length = 0;
  }

  close() {
    this.socket?.destroy();
  }
}

class FakeAgent {
  constructor(id, cwd) {
    this.id = id;
    this.session = { id, meta: { cwd } };
    this.status = 'idle';
    this.disposed = false;
    this.followups = [];
    this.cancels = [];
    this.interactionHandlers = new Map();
    this.modelSelection = { provider: 'fake', model: 'fake', reasoningEffort: 'high' };
    this.model = {
      current: () => this.modelSelection,
      select: (selection) => {
        this.modelSelection = selection;
      },
    };
    this.cancel = (cause) => {
      this.cancels.push(cause);
      this.status = 'idle';
    };
  }

  async followup(message) {
    this.followups.push(message);
    this.status = 'idle';
  }

  handlers(event) {
    return this.interactionHandlers.get(event) ?? [];
  }
}

class FakeHost {
  constructor() {
    this.agentsById = new Map();
    this.created = [];
    this.resumed = [];
    this.sessionRecords = new Map();
    this.sessionOrder = [];
    this.eventHandlers = new Map();
    this.effects = [];
    this.commands = [];
    this.permission = new Map();
    this.workingDirs = new Map();
    this.logger = () => quiet;

    this.agents = {
      get: (id) => this.agentsById.get(id)?.agent,
      create: (options) => this.#create(options),
      resume: (options) => this.#resume(options),
    };
    this.sessionQuery = {
      listSessions: async () => this.sessionOrder.map((id) => ({
        header: this.sessionRecords.get(id).header,
        live: this.agentsById.has(id),
      })),
      readTitleSnapshots: async () => [],
    };
    this.commands = {
      execute: async (agent, line) => {
        this.commands.push({ agent, line });
        return { result: { kind: 'success', text: `host:${line}` } };
      },
    };
    this.workingDirectory = {
      get: (session) => this.workingDirs.get(session.id) ?? session.meta?.cwd ?? '/tmp',
      set: (agent, path) => {
        this.workingDirs.set(agent.session.id, path);
        return path;
      },
    };
    this.permissionPresets = {
      current: (session) => this.permission.get(session.id) ?? 'default',
      set: (session, preset) => {
        this.permission.set(session.id, preset);
      },
    };
  }

  on(event, handler) {
    const list = this.eventHandlers.get(event) ?? [];
    list.push(handler);
    this.eventHandlers.set(event, list);
    return () => {
      const index = list.indexOf(handler);
      if (index !== -1) list.splice(index, 1);
    };
  }

  effect(factory) {
    const dispose = factory();
    this.effects.push(dispose);
    return dispose;
  }

  emitSession(sessionId, event) {
    for (const handler of this.eventHandlers.get('session/event') ?? []) {
      handler({ id: sessionId }, event);
    }
  }

  async trigger(agent, event, payload) {
    const handler = agent.handlers(event)[0];
    if (!handler) throw new Error(`no handler for ${event}`);
    return handler(payload, () => {});
  }

  async #create(options) {
    const cwd = options.meta?.cwd ?? '/tmp';
    this.sessionRecords.set(options.sessionId, { header: { id: options.sessionId, cwd } });
    this.sessionOrder.unshift(options.sessionId);
    const handle = this.#mount(options.sessionId, cwd, options.setup);
    this.created.push({ ...options, agent: handle.agent });
    return handle;
  }

  async #resume(options) {
    const record = this.sessionRecords.get(options.resumeSessionId);
    if (!record) throw new Error(`session not found: ${options.resumeSessionId}`);
    if (this.agentsById.has(options.resumeSessionId)) {
      const error = new Error('session already owned');
      error.name = 'SessionAlreadyOwnedError';
      throw error;
    }
    this.resumed.push(options);
    return this.#mount(options.resumeSessionId, record.header.cwd, options.setup);
  }

  #mount(sessionId, cwd, setup) {
    const agent = new FakeAgent(sessionId, cwd);
    const agentCtx = {
      on: (event, handler) => {
        const list = agent.interactionHandlers.get(event) ?? [];
        list.push(handler);
        agent.interactionHandlers.set(event, list);
      },
    };
    setup?.(agentCtx, agent);
    const handle = {
      agent,
      dispose: async () => {
        agent.disposed = true;
        this.agentsById.delete(sessionId);
      },
    };
    this.agentsById.set(sessionId, { agent, handle });
    return handle;
  }

  async dispose() {
    for (const dispose of this.effects.splice(0).reverse()) {
      await dispose?.();
    }
  }
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('waitUntil timeout');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startStack(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'im-window-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'im-window-state-'));
  const server = await createChatServer({ port: 0, dataDir, logger: quiet });
  t.after(async () => {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  });

  const alice = await new ChatClient(server.port).connect();
  const bob = await new ChatClient(server.port).connect();
  t.after(() => { alice.close(); bob.close(); });
  await alice.request('auth.register', { username: 'alice', displayName: '爱丽丝', password: 'pass1234' });
  await bob.request('auth.register', { username: 'bob', displayName: '鲍勃', password: 'pass5678' });
  const { group } = await alice.request('groups.create', { name: '研发' });

  const bots = options.bots ?? ['dshbot'];
  const botClients = [];
  for (const bot of bots) {
    const registration = await new ChatClient(server.port).connect();
    await registration.request('auth.register', {
      username: bot,
      displayName: bot,
      password: 'botpass1234',
    }).catch(async (error) => {
      if (error.code !== 'USERNAME_TAKEN') throw error;
      await registration.request('auth.login', { username: bot, password: 'botpass1234' });
    });
    registration.close();
  }

  const host = new FakeHost();
  const windows = [];
  for (const bot of bots) {
    await apply(host, {
      server: `127.0.0.1:${server.port}`,
      username: bot,
      password: 'botpass1234',
      stateDir,
      cwd: dataDir,
      requireMention: true,
      autoJoinGroups: true,
    });
    windows.push(bot);
  }
  t.after(async () => {
    await host.dispose();
  });

  await waitUntil(async () => {
    const data = await alice.request('groups.list');
    const current = data.groups.find((item) => item.id === group.id);
    return current?.memberCount >= bots.length + 1;
  });

  return { dataDir, stateDir, server, alice, bob, group, host, bots };
}

test('window merges group and DM input but outputs to the last addressed source', async (t) => {
  const { alice, bob, group, host } = await startStack(t);
  alice.clearEvents();

  await alice.request('messages.send', { groupId: group.id, text: '@dshbot /new' });
  const newReply = await alice.waitForEvent('message.new', (data) => data.message.senderUsername === 'dshbot');
  assert.match(newReply.message.text, /已新建会话/);
  await waitUntil(() => host.created.length === 1);
  const firstAgent = host.created[0].agent;

  alice.clearEvents();
  await alice.request('messages.send', { groupId: group.id, text: '@dshbot hello group' });
  await waitUntil(() => firstAgent.followups.length === 1);
  assert.equal(firstAgent.followups[0].content[0].text, 'hello group');

  host.emitSession(firstAgent.id, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'group reply one' }] } },
  });
  const groupReply = await alice.waitForEvent('message.new', (data) => data.message.text === 'group reply one');
  assert.equal(groupReply.message.senderUsername, 'dshbot');

  const dm = await bob.request('dm.open', { username: 'dshbot' });
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: 'hello dm' });
  await waitUntil(() => firstAgent.followups.length === 2);
  assert.equal(firstAgent.followups[1].content[0].text, 'hello dm');

  alice.clearEvents();
  host.emitSession(firstAgent.id, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'dm reply one' }] } },
  });
  const dmReply = await bob.waitForEvent('dm.message', (data) => data.message.text === 'dm reply one');
  assert.equal(dmReply.conversation.peer.username, 'dshbot');
  await sleep(100);
  assert.equal(alice.events.some((frame) => frame.e === 'message.new' && frame.data.message.text === 'dm reply one'), false);

  // A group reply to the bot is input AND moves the output point to that group.
  const botGroupMessageId = groupReply.message.id;
  await alice.request('messages.send', {
    groupId: group.id,
    text: 'reply as input',
    replyTo: botGroupMessageId,
  });
  await waitUntil(() => firstAgent.followups.length === 3);
  assert.equal(firstAgent.followups[2].content[0].text, 'reply as input');

  bob.clearEvents();
  host.emitSession(firstAgent.id, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'group reply after reply' }] } },
  });
  const afterReply = await alice.waitForEvent('message.new', (data) => data.message.text === 'group reply after reply');
  assert.equal(afterReply.message.senderUsername, 'dshbot');
  await sleep(100);
  assert.equal(bob.events.some((frame) => frame.e === 'dm.message' && frame.data.message.text === 'group reply after reply'), false);

  // A DM moves it back to the DM.
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: 'back to dm' });
  await waitUntil(() => firstAgent.followups.length === 4);
  host.emitSession(firstAgent.id, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'dm again' }] } },
  });
  await bob.waitForEvent('dm.message', (data) => data.message.text === 'dm again');

  // A new @ moves the output point back to the group.
  alice.clearEvents();
  await alice.request('messages.send', { groupId: group.id, text: '@dshbot back to group' });
  await waitUntil(() => firstAgent.followups.length === 5);
  host.emitSession(firstAgent.id, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'group reply again' }] } },
  });
  const again = await alice.waitForEvent('message.new', (data) => data.message.text === 'group reply again');
  assert.equal(again.message.senderUsername, 'dshbot');

  // Bare group commands are not addressed; mentioned commands are.
  alice.clearEvents();
  await alice.request('messages.send', { groupId: group.id, text: '/help' });
  await sleep(150);
  assert.equal(alice.events.some((frame) => frame.e === 'message.new' && frame.data.message.senderUsername === 'dshbot'), false);
  await alice.request('messages.send', { groupId: group.id, text: '@dshbot /help' });
  const help = await alice.waitForEvent('message.new', (data) => data.message.text.includes('单窗口会话命令'));
  assert.equal(help.message.senderUsername, 'dshbot');
  assert.equal(await alice.request('groups.list').then((data) => data.groups.length), 1);
});

test('window uses /new, /resume and /exit for its single session', async (t) => {
  const { alice, bob, group, host } = await startStack(t);
  alice.clearEvents();

  await alice.request('messages.send', { groupId: group.id, text: '@dshbot /new' });
  await alice.waitForEvent('message.new', (data) => data.message.text.includes('已新建会话'));
  await waitUntil(() => host.created.length === 1);
  const first = host.created[0].agent;
  const firstId = first.id;

  await alice.request('messages.send', { groupId: group.id, text: '@dshbot /new' });
  await alice.waitForEvent('message.new', (data) => data.message.text.includes('已新建会话'));
  await waitUntil(() => host.created.length === 2);
  const second = host.created[1].agent;
  assert.notEqual(firstId, second.id);
  await waitUntil(() => first.disposed);
  assert.equal(host.agentsById.has(firstId), false);

  await alice.request('messages.send', { groupId: group.id, text: '@dshbot in second' });
  await waitUntil(() => second.followups.length === 1);
  assert.equal(second.followups[0].content[0].text, 'in second');

  const dm = await bob.request('dm.open', { username: 'dshbot' });
  bob.clearEvents();
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: `/resume ${firstId}` });
  await bob.waitForEvent('dm.message', (data) => data.message.senderUsername === 'dshbot' && data.message.text.includes('已切换到会话'));
  await waitUntil(() => second.disposed);
  const resumed = host.agentsById.get(firstId)?.agent;
  assert.ok(resumed);
  assert.equal(resumed.disposed, false);

  host.emitSession(firstId, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'resumed output' }] } },
  });
  await bob.waitForEvent('dm.message', (data) => data.message.text === 'resumed output');

  bob.clearEvents();
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: '/exit' });
  await bob.waitForEvent('dm.message', (data) => data.message.text.includes('已退出会话'));
  await waitUntil(() => !host.agentsById.has(firstId));

  const followupsBefore = resumed.followups.length;
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: 'after exit' });
  await bob.waitForEvent('dm.message', (data) => data.message.text.includes('没有活动会话'));
  assert.equal(resumed.followups.length, followupsBefore);

  bob.clearEvents();
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: '/new' });
  await bob.waitForEvent('dm.message', (data) => data.message.text.includes('已新建会话'));
  await waitUntil(() => host.created.length === 3);
  assert.ok(host.created[2].agent);
});

test('approval and questions stay on the current output point, with no source routing', async (t) => {
  const { alice, bob, group, host } = await startStack(t);
  alice.clearEvents();
  await alice.request('messages.send', { groupId: group.id, text: '@dshbot /new' });
  await alice.waitForEvent('message.new', (data) => data.message.text.includes('已新建会话'));
  await waitUntil(() => host.created.length === 1);
  const agent = host.created[0].agent;

  const approval = host.trigger(agent, 'approval/request', {
    toolName: 'write',
    reason: 'outside workspace',
    signal: new AbortController().signal,
  });
  const approvalPrompt = await alice.waitForEvent('message.new', (data) => data.message.text.includes('[审批]'));
  assert.match(approvalPrompt.message.text, /write/);
  await alice.request('messages.send', { groupId: group.id, text: '@dshbot 允许' });
  assert.equal(await approval, 'allowed-once');

  const question = host.trigger(agent, 'user-questions/request', {
    questions: [{
      id: 'q1',
      header: '选择',
      question: '选一个',
      options: [{ label: 'A' }, { label: 'B' }],
    }],
  });
  await alice.waitForEvent('message.new', (data) => data.message.text.includes('[提问]'));
  await alice.request('messages.send', { groupId: group.id, text: '@dshbot 2' });
  assert.deepEqual(await question, { answers: [{ id: 'q1', selected: ['B'] }] });

  await alice.request('messages.send', { groupId: group.id, text: '@dshbot /permission' });
  await alice.waitForEvent('message.new', (data) => data.message.text.includes('当前权限：default'));
  await alice.request('messages.send', { groupId: group.id, text: '@dshbot /permission workspace-write' });
  await alice.waitForEvent('message.new', (data) => data.message.text.includes('权限已切换：workspace-write'));
  assert.equal(host.permission.get(agent.id), 'workspace-write');

  // A DM moves the output point; the next approval prompt goes there.
  const dm = await bob.request('dm.open', { username: 'dshbot' });
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: 'dm before approval' });
  await waitUntil(() => agent.followups.length === 1);
  bob.clearEvents();
  const dmApproval = host.trigger(agent, 'approval/request', {
    toolName: 'bash',
    reason: 'dm approval',
    signal: new AbortController().signal,
  });
  const dmPrompt = await bob.waitForEvent('dm.message', (data) => data.message.text.includes('[审批]'));
  assert.match(dmPrompt.message.text, /bash/);
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: '拒绝' });
  assert.equal(await dmApproval, 'rejected');
});

test('a session cannot be resumed by another window in the same process', async (t) => {
  const { alice, host } = await startStack(t, { bots: ['bota', 'botb'] });
  const dmA = await alice.request('dm.open', { username: 'bota' });
  alice.clearEvents();
  await alice.request('dm.send', { conversationId: dmA.conversation.id, text: '/new' });
  await alice.waitForEvent('dm.message', (data) => data.message.senderUsername === 'bota' && data.message.text.includes('已新建会话'));
  await waitUntil(() => host.created.length === 1);
  const sessionA = host.created[0].sessionId;

  const dmB = await alice.request('dm.open', { username: 'botb' });
  alice.clearEvents();
  await alice.request('dm.send', { conversationId: dmB.conversation.id, text: `/resume ${sessionA}` });
  const failure = await alice.waitForEvent('dm.message', (data) => data.message.senderUsername === 'botb' && data.message.text.includes('[错误]'));
  assert.match(failure.message.text, /正被窗口 bota 使用/);

  alice.clearEvents();
  await alice.request('dm.send', { conversationId: dmB.conversation.id, text: '/new' });
  await alice.waitForEvent('dm.message', (data) => data.message.senderUsername === 'botb' && data.message.text.includes('已新建会话'));
  await waitUntil(() => host.created.length === 2);
  assert.notEqual(host.created[0].sessionId, host.created[1].sessionId);
});

test('window state survives a restart and resumes its session', async (t) => {
  const { dataDir, stateDir, server, bob, host } = await startStack(t);
  const dm = await bob.request('dm.open', { username: 'dshbot' });
  await bob.request('dm.send', { conversationId: dm.conversation.id, text: '/new' });
  await bob.waitForEvent('dm.message', (data) => data.message.senderUsername === 'dshbot' && data.message.text.includes('已新建会话'));
  await waitUntil(() => host.created.length === 1);
  const sessionId = host.created[0].sessionId;

  // Simulate a process shutdown: the chat client closes and the window state
  // file remains on disk.
  await host.dispose();

  const restarted = new FakeHost();
  restarted.sessionRecords.set(sessionId, { header: { id: sessionId, cwd: dataDir } });
  restarted.sessionOrder.push(sessionId);
  t.after(async () => {
    await restarted.dispose();
  });
  await apply(restarted, {
    server: `127.0.0.1:${server.port}`,
    username: 'dshbot',
    password: 'botpass1234',
    stateDir,
    cwd: dataDir,
    requireMention: true,
    autoJoinGroups: true,
  });
  await waitUntil(() => restarted.resumed.length === 1);
  const resumed = restarted.agentsById.get(sessionId)?.agent;
  assert.ok(resumed);

  bob.clearEvents();
  restarted.emitSession(sessionId, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'after restart' }] } },
  });
  const message = await bob.waitForEvent('dm.message', (data) => data.message.text === 'after restart');
  assert.equal(message.conversation.peer.username, 'dshbot');
  assert.equal(restarted.created.length, 0);
  assert.equal(restarted.resumed.length, 1);
});
