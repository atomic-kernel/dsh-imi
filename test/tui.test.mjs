import test from 'node:test';
import assert from 'node:assert/strict';
import { renderScreen } from '../apps/chat-tui/src/render.mjs';
import { displayWidth } from '../apps/chat-tui/src/term.mjs';

const account = { id: 'u-alice', username: 'alice', displayName: '爱丽丝' };
const peer = { id: 'u-bob', username: 'bob', displayName: '鲍勃' };
const createdAt = new Date('2026-11-23T03:00:00.000Z').toISOString();

const group = { id: 'g-1', name: '研发', memberCount: 2, joined: true };

function baseState(overrides = {}) {
  return {
    account,
    address: '127.0.0.1:7474',
    groups: [group],
    groupIndex: 0,
    currentGroup: group,
    directs: [{ id: 'dm_alice_bob', kind: 'dm', peer, createdAt, lastMessage: null }],
    directIndex: 0,
    currentDirect: null,
    kind: 'group',
    members: [account, peer],
    messages: [],
    selectedIndex: 0,
    follow: true,
    unread: {},
    unreadDirects: {},
    input: '',
    replyTarget: null,
    focus: 'input',
    status: '已连接',
    statusLevel: 'info',
    ...overrides,
  };
}

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

function assertFrame(lines, columns, rows) {
  assert.equal(lines.length, rows);
  for (const line of lines) {
    assert.equal(displayWidth(stripAnsi(line)), columns);
  }
}

test('TUI renders groups and direct chats side by side', () => {
  const lines = renderScreen(baseState(), { columns: 80, rows: 24 });
  assertFrame(lines, 80, 24);
  const text = lines.map(stripAnsi).join('\n');
  assert.match(text, /群聊/);
  assert.match(text, /私聊/);
  assert.match(text, /@bob/);
  assert.match(text, /# 研发 · 2 人/);
});

test('TUI direct view says who the message is going to and forbids @', () => {
  const messages = [
    {
      id: 'm-1',
      kind: 'dm',
      conversationId: 'dm_alice_bob',
      senderId: peer.id,
      senderName: peer.displayName,
      text: '在吗',
      mentions: [],
      replyTo: null,
      createdAt,
    },
    {
      id: 'm-2',
      kind: 'dm',
      conversationId: 'dm_alice_bob',
      senderId: account.id,
      senderName: account.displayName,
      text: '在，直接说',
      mentions: [],
      replyTo: { id: 'm-1', senderId: peer.id, text: '在吗' },
      createdAt,
    },
  ];
  const state = baseState({
    currentGroup: null,
    currentDirect: { id: 'dm_alice_bob', kind: 'dm', peer, createdAt, lastMessage: null },
    kind: 'dm',
    members: [peer, account],
    messages,
    selectedIndex: 1,
    focus: 'messages',
    input: 'hi',
  });
  const lines = renderScreen(state, { columns: 80, rows: 24 });
  assertFrame(lines, 80, 24);
  const text = lines.map(stripAnsi).join('\n');
  assert.match(text, /私聊 · 对 鲍勃 \(@bob\) 说/);
  assert.match(text, /私聊不支持 @/);
  assert.match(text, /↳ 鲍勃: 在吗/);
  assert.match(text, /@bob/);
});

test('TUI empty state points at both group and direct commands', () => {
  const state = baseState({
    groups: [],
    groupIndex: 0,
    currentGroup: null,
    directs: [],
    directIndex: 0,
    currentDirect: null,
    kind: null,
    members: [],
    messages: [],
    focus: 'groups',
  });
  const lines = renderScreen(state, { columns: 40, rows: 12 });
  assertFrame(lines, 40, 12);
  const text = lines.map(stripAnsi).join('\n');
  assert.match(text, /还没有打开会话/);
  assert.match(text, /\/dm <用户名>/);
});
