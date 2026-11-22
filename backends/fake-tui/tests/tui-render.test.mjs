import test from 'node:test'
import assert from 'node:assert/strict'
import { renderScreen } from '../app/chat-tui/src/render.mjs'
import { displayWidth, parseKeys, stripAnsi } from '../app/chat-tui/src/term.mjs'

const account = { id: 'u-alice', username: 'alice', displayName: '爱丽丝' }
const peer = { id: 'u-bob', username: 'bob', displayName: '鲍勃' }
const createdAt = new Date('2026-11-23T03:00:00.000Z').toISOString()
const group = { id: 'g-1', name: '研发', memberCount: 2, joined: true }

function baseState(overrides = {}) {
  return {
    account,
    address: '127.0.0.1:7474',
    groups: [group],
    dms: [{ id: 'dm_alice_bob', kind: 'dm', peer, createdAt, lastMessage: null }],
    focus: 'input',
    sidebarIndex: 0,
    current: { kind: 'group', group },
    messages: [],
    selectedIndex: 0,
    replyTarget: null,
    input: '',
    status: '已连接',
    statusLevel: 'info',
    ...overrides,
  }
}

function assertFrame(lines, columns, rows) {
  assert.equal(lines.length, rows)
  for (const line of lines) assert.equal(displayWidth(stripAnsi(line)), columns)
}

test('TUI render: groups, DMs and exact frame size', () => {
  const lines = renderScreen(baseState(), { columns: 80, rows: 24 })
  assertFrame(lines, 80, 24)
  const text = lines.map(stripAnsi).join('\n')
  assert.match(text, /群聊/)
  assert.match(text, /私聊/)
  assert.match(text, /@bob/)
  assert.match(text, /# 研发/)
})

test('TUI render: direct view names the peer and forbids @', () => {
  const lines = renderScreen(baseState({
    current: { kind: 'dm', direct: { id: 'dm_alice_bob', kind: 'dm', peer, createdAt, lastMessage: null } },
    messages: [{
      id: 'm1', senderId: peer.id, senderName: peer.displayName, text: '在吗',
      replyTo: { id: 'm0', senderId: peer.id, text: '早上好' },
    }],
    selectedIndex: 0,
    focus: 'messages',
    input: 'hi',
  }), { columns: 80, rows: 24 })
  assertFrame(lines, 80, 24)
  const text = lines.map(stripAnsi).join('\n')
  assert.match(text, /私聊 · 对 鲍勃 \(@bob\) 说/)
  assert.match(text, /私聊不支持 @/)
  assert.match(text, /↳ 早上好/)
  assert.match(text, /> hi/)
})

test('TUI render: empty state points at group and DM commands', () => {
  const lines = renderScreen(baseState({
    groups: [],
    dms: [],
    current: null,
    messages: [],
    focus: 'sidebar',
  }), { columns: 40, rows: 12 })
  assertFrame(lines, 40, 12)
  const text = lines.map(stripAnsi).join('\n')
  assert.match(text, /还没有打开会话/)
  assert.match(text, /\/dm <用户名>/)
  assert.match(text, /\/create <群名>/)
})

test('TUI render: narrow terminals do not overflow', () => {
  for (const columns of [20, 24, 26]) {
    const lines = renderScreen(baseState({
      current: { kind: 'dm', direct: { id: 'dm_alice_bob', kind: 'dm', peer, createdAt, lastMessage: null } },
      messages: [{ id: 'm1', senderId: peer.id, senderName: peer.displayName, text: '窄屏消息' }],
    }), { columns, rows: 12 })
    assertFrame(lines, columns, 12)
  }
})

test('TUI keys: arrows, tab, enter, controls and printable text', () => {
  assert.deepEqual(parseKeys('\x1b[A\x1b[B\t\r'), ['up', 'down', 'tab', 'enter'])
  assert.deepEqual(parseKeys('\x03\x15\x7f\x1b'), ['ctrl-c', 'ctrl-u', 'backspace', 'escape'])
  assert.deepEqual(parseKeys('ab'), ['a', 'b'])
  assert.deepEqual(parseKeys('中'), ['中'])
})
