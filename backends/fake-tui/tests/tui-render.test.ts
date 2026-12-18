import assert from 'node:assert/strict'
import test from 'node:test'
import type { Message } from '../src/protocol/index.js'
import type { Chat, ViewState } from '../app/chat-tui/src/keys.js'
import { renderScreen } from '../app/chat-tui/src/render.js'
import { displayWidth, fitLine, fitTail, parseKeys, stripAnsi, wrapText } from '../app/chat-tui/src/term.js'

const ME = { id: 'u-alice', username: 'alice', displayName: '爱丽丝' }
const PEER = { id: 'u-bob', username: 'bob', displayName: '鲍勃' }
const GROUP: Chat = { kind: 'group', id: 'g-1', name: '研发' }
const DM: Chat = { kind: 'dm', id: 'dm_alice_bob', peer: PEER }

function message(overrides: Partial<Message> = {}): Message {
  return { id: 'm1', senderId: PEER.id, senderUsername: PEER.username, senderName: PEER.displayName, text: '在吗', replyTo: null, ...overrides }
}

function state(overrides: Partial<ViewState> = {}): ViewState {
  return {
    me: ME,
    server: '127.0.0.1:7474',
    chats: [GROUP, DM],
    chatIndex: 0,
    current: GROUP,
    messages: [],
    messageIndex: 0,
    replyTo: null,
    focus: 'input',
    input: '',
    status: '已连接',
    statusLevel: 'info',
    ...overrides,
  }
}

function assertFrame(lines: string[], columns: number, rows: number): void {
  assert.equal(lines.length, rows)
  for (const line of lines) assert.equal(displayWidth(line), columns)
}

function screen(view: ViewState, columns: number, rows: number): string {
  return renderScreen(view, { columns, rows }).map(stripAnsi).join('\n')
}

test('render: groups, DMs and the current conversation, in a frame of exactly the terminal size', () => {
  const lines = renderScreen(state(), { columns: 80, rows: 24 })
  assertFrame(lines, 80, 24)
  const text = lines.map(stripAnsi).join('\n')
  assert.match(text, /群聊/)
  assert.match(text, /私聊/)
  assert.match(text, /# 研发/)
  assert.match(text, /@bob/)
  assert.match(text, /@alice · 127\.0\.0\.1:7474/)
})

test('render: the direct view names the peer, shows quotes and echoes the input', () => {
  const text = screen(
    state({
      current: DM,
      messages: [message({ replyTo: { id: 'm0', text: '早上好\n第二行' } })],
      focus: 'messages',
      input: 'hi',
    }),
    80,
    24,
  )
  assert.match(text, /私聊 · 对 鲍勃 \(@bob\) 说/)
  assert.match(text, /↳ 早上好 第二行/)
  assert.match(text, /鲍勃: 在吗/)
  assert.match(text, /> hi/)
})

test('render: the empty state points at the group and DM commands', () => {
  const text = screen(state({ chats: [], current: null, messages: [], focus: 'chats' }), 40, 12)
  assert.match(text, /还没有打开会话/)
  assert.match(text, /\/dm <用户名>/)
  assert.match(text, /\/create <群名>/)
})

test('render: narrow terminals do not overflow', () => {
  for (const columns of [20, 24, 26]) {
    assertFrame(renderScreen(state({ current: DM, messages: [message({ text: '窄屏消息' })] }), { columns, rows: 12 }), columns, 12)
  }
})

test('render: a long message wraps across rows, the newest rows are shown and the selection is not scrolled into view', () => {
  const long = 'x'.repeat(300)
  const lines = renderScreen(state({ messages: [message({ text: long })], focus: 'messages' }), { columns: 80, rows: 12 })
  assertFrame(lines, 80, 12)
  const text = lines.map(stripAnsi).join('\n')
  assert.equal(text.split('x').length - 1, 300) // nothing was truncated away
  // The message is selected: every row it occupies is highlighted.
  const highlighted = lines.filter((line) => line.includes('\x1b[7m'))
  assert.ok(highlighted.length >= 5)

  // An older selected message above the fold stays selected without scrolling.
  const older = message({ id: 'old', text: 'old message' })
  const newer = Array.from({ length: 8 }, (_, i) => message({ id: `n${i}`, text: `new ${i} ${'y'.repeat(200)}` }))
  const scrolled = renderScreen(state({ messages: [older, ...newer], messageIndex: 0, focus: 'messages' }), { columns: 80, rows: 12 })
  assert.equal(scrolled.map(stripAnsi).join('\n').includes('old message'), false)
  assert.equal(scrolled.some((line) => line.includes('\x1b[7m')), false)
})

test('render: the selected chat stays visible when the list is longer than the sidebar', () => {
  const chats: Chat[] = Array.from({ length: 40 }, (_, i) => ({ kind: 'group', id: `g${i}`, name: `群${i}` }))
  const text = screen(state({ chats, chatIndex: 39, focus: 'chats' }), 80, 12)
  assert.match(text, /> # 群39/)
  assert.doesNotMatch(text, /群0\n/)
})

test('render: the status line shows errors in red and the reply hint', () => {
  const lines = renderScreen(state({ status: '发送失败：x', statusLevel: 'error', replyTo: message() }), { columns: 80, rows: 24 })
  const status = lines.at(-2) ?? ''
  assert.ok(status.includes('\x1b[31m'))
  assert.match(stripAnsi(status), /发送失败：x · 引用中（Esc 取消）/)
})

test('term: parseKeys decodes arrows, controls and text', () => {
  assert.deepEqual(parseKeys('\x1b[A\x1b[B\t\r'), ['up', 'down', 'tab', 'enter'])
  assert.deepEqual(parseKeys('\x03\x15\x7f\x1b'), ['ctrl-c', 'ctrl-u', 'backspace', 'escape'])
  assert.deepEqual(parseKeys('ab'), ['a', 'b'])
  assert.deepEqual(parseKeys('中'), ['中'])
  // Sequences the client does not use are dropped whole; none of their bytes reach the input.
  assert.deepEqual(parseKeys('\x1b[D\x1b[C\x1b[H\x1b[F\x1b[3~\x1bOP'), [])
  assert.deepEqual(parseKeys('\x1b[1;5A'), ['up']) // a modified arrow is still that arrow
  assert.deepEqual(parseKeys('\x1b'), ['escape'])
  assert.deepEqual(parseKeys('\x1b[D\x03'), ['ctrl-c'])
})

test('term: width, wrapping and fitting', () => {
  assert.equal(displayWidth('abc'), 3)
  assert.equal(displayWidth('中文'), 4)
  assert.equal(displayWidth('😀'), 2)
  assert.equal(fitLine('ab', 5), 'ab   ')
  assert.equal(displayWidth(fitLine('中文中文', 5)), 5)
  assert.equal(fitTail('abcdef', 3), 'def')
  assert.equal(fitTail('中文中文', 4), '中文')
  assert.deepEqual(wrapText('abcd', 3), ['abc', 'd'])
  assert.deepEqual(wrapText('中文中文', 4), ['中文', '中文'])
  assert.deepEqual(wrapText('a\nb', 10), ['a', 'b'])
  assert.deepEqual(wrapText('', 10), [''])
})
