#!/usr/bin/env node
import net from 'node:net';
import { createLineDecoder, encode, req } from '../packages/protocol/index.mjs';

const [host, portText] = (process.argv[2] ?? '127.0.0.1:7476').split(':');
const user = process.argv[3] ?? 'alice';
const pass = process.argv[4] ?? 'pass1234';
const text = process.argv[5] ?? '@dshbot /help';

const socket = net.connect({ host, port: Number(portText) });
socket.setEncoding('utf8');
let rid = 0;
let request = null;
let currentGroupId = null;
const pending = new Map();
const events = [];
const decoder = createLineDecoder((frame) => {
  if (frame.t === 'res' && pending.has(frame.rid)) {
    const { resolve, reject } = pending.get(frame.rid);
    pending.delete(frame.rid);
    frame.ok ? resolve(frame.data) : reject(Object.assign(new Error(frame.err.message), frame.err));
  } else if (frame.t === 'evt') {
    events.push(frame);
    if (frame.e === 'message.new') {
      const m = frame.data.message;
      console.log(`[evt] ${m.senderName}: ${m.text}`);
      if (process.env.AUTO_APPROVE && m.text.includes('[审批]') && m.senderName !== user) {
        setTimeout(() => {
          if (request && currentGroupId) {
            request('messages.send', { groupId: currentGroupId, text: process.env.AUTO_APPROVE }).catch(() => {});
          }
        }, 300);
      }
      if (process.env.AUTO_ANSWER && m.text.includes('[提问') && m.senderName !== user) {
        setTimeout(() => {
          if (request && currentGroupId) {
            request('messages.send', { groupId: currentGroupId, text: process.env.AUTO_ANSWER }).catch(() => {});
          }
        }, 300);
      }
    }
  }
});
socket.on('data', (chunk) => decoder.push(chunk));
await new Promise((resolve, reject) => {
  socket.once('connect', resolve);
  socket.once('error', reject);
});
request = (type, data) => new Promise((resolve, reject) => {
  const id = `p${++rid}`;
  pending.set(id, { resolve, reject });
  socket.write(encode(req(id, type, data)));
});
await request('auth.login', { username: user, password: pass });
const { groups } = await request('groups.list');
const group = groups.find((g) => g.name === '研发') ?? groups[0];
currentGroupId = group.id;
console.log('group:', group.name, group.id, 'joined=', group.joined);
await request('messages.send', { groupId: group.id, text });
await new Promise((resolve) => setTimeout(resolve, Number(process.env.WAIT_MS ?? 4000)));
console.log('total events:', events.length);
socket.destroy();
