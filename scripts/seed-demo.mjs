#!/usr/bin/env node
/**
 * Seed a running chat server with demo accounts and messages.
 *
 * Usage: node scripts/seed-demo.mjs 127.0.0.1:7474
 */
import net from 'node:net';
import { createLineDecoder, encode, req } from '../packages/protocol/index.mjs';

const address = process.argv[2] ?? '127.0.0.1:7474';
const [host, portText] = address.split(':');
const port = Number(portText);

class Client {
  constructor() { this.pending = new Map(); this.rid = 0; }
  async connect() {
    this.socket = net.connect({ host, port });
    this.socket.setEncoding('utf8');
    const decoder = createLineDecoder((frame) => {
      if (frame.t === 'res' && this.pending.has(frame.rid)) {
        const { resolve, reject } = this.pending.get(frame.rid);
        this.pending.delete(frame.rid);
        frame.ok ? resolve(frame.data) : reject(Object.assign(new Error(frame.err.message), frame.err));
      }
    });
    this.socket.on('data', (chunk) => decoder.push(chunk));
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve);
      this.socket.once('error', reject);
    });
    return this;
  }
  request(type, data) {
    const rid = `s${++this.rid}`;
    return new Promise((resolve, reject) => {
      this.pending.set(rid, { resolve, reject });
      this.socket.write(encode(req(rid, type, data)));
    });
  }
  close() { this.socket.destroy(); }
}

const alice = await new Client().connect();
const bob = await new Client().connect();
const carol = await new Client().connect();
const bot = await new Client().connect();

async function ensure(client, username, displayName, password) {
  try {
    return await client.request('auth.register', { username, displayName, password });
  } catch (error) {
    if (error.code !== 'USERNAME_TAKEN') throw error;
    return client.request('auth.login', { username, password });
  }
}

const a = await ensure(alice, 'alice', '爱丽丝', 'pass1234');
const b = await ensure(bob, 'bob', '鲍勃', 'pass5678');
const c = await ensure(carol, 'carol', '卡罗', 'pass9012');
const botAuth = await ensure(bot, 'dshbot', '机器人', 'botpass1234');

const { groups } = await alice.request('groups.list');
let group = groups.find((g) => g.name === '研发');
if (!group) {
  group = (await alice.request('groups.create', { name: '研发' })).group;
} else if (!group.joined) {
  await alice.request('groups.join', { groupId: group.id });
}
for (const client of [bob, carol, bot]) {
  try {
    await client.request('groups.join', { groupId: group.id });
  } catch (error) {
    if (error.code !== 'NOT_MEMBER') throw error;
  }
}

const first = await alice.request('messages.send', {
  groupId: group.id,
  text: '大家好，我是爱丽丝。今天要把登录页的 bug 修掉。',
});
await bob.request('messages.send', {
  groupId: group.id,
  text: '@alice 收到，我先看一下日志。',
  replyTo: first.message.id,
});
await carol.request('messages.send', {
  groupId: group.id,
  text: '@bob 需要我帮忙写测试吗？',
});
await alice.request('messages.send', {
  groupId: group.id,
  text: '好，@carol 你负责补测试；@bob 修完发我 review。',
});

console.log(`seeded group=${group.id} (${group.name})`);
console.log('accounts: alice/pass1234, bob/pass5678, carol/pass9012, dshbot/botpass1234');
alice.close();
bob.close();
carol.close();
bot.close();
