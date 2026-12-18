import assert from 'node:assert/strict'
import test from 'node:test'
import { applyKey, type Chat, type ViewState } from '../app/chat-tui/src/keys.js'

const GROUP: Chat = { kind: 'group', id: 'g1', name: '研发' }
const PEER = { id: 'u2', username: 'bob', displayName: '鲍勃' }

function state(overrides: Partial<ViewState> = {}): ViewState {
  return {
    me: { id: 'u1', username: 'alice', displayName: '爱丽丝' },
    server: '127.0.0.1:7474',
    chats: [GROUP, { kind: 'dm', id: 'dm_u1_u2', peer: PEER }],
    chatIndex: 0,
    current: GROUP,
    messages: [{ id: 'm1', senderId: 'u2', senderUsername: 'bob', senderName: '爱丽丝', text: '在吗', replyTo: null }],
    messageIndex: 0,
    replyTo: null,
    focus: 'messages',
    input: '',
    status: '',
    statusLevel: 'info',
    ...overrides,
  }
}

test('reply key selects the message and moves focus to the input, so the next typed r is not swallowed', () => {
  const view = state()
  assert.equal(applyKey(view, 'r'), 'render')
  assert.deepEqual(view.replyTo?.id, 'm1')
  assert.equal(view.focus, 'input')
  for (const char of 'reply from pty') assert.equal(applyKey(view, char), 'render')
  assert.equal(view.input, 'reply from pty')
  assert.equal(view.replyTo?.id, 'm1') // typing does not cancel the reply
})

test('Tab cycles the focus; arrows move the selection of the focused pane', () => {
  const view = state({ focus: 'input', input: 'abc' })
  assert.equal(applyKey(view, 'tab'), 'render')
  assert.equal(view.focus, 'chats')
  assert.equal(applyKey(view, 'down'), 'render')
  assert.equal(view.chatIndex, 1)
  assert.equal(applyKey(view, 'down'), 'render')
  assert.equal(view.chatIndex, 1) // clamped at the end
  assert.equal(applyKey(view, 'up'), 'render')
  assert.equal(view.chatIndex, 0)

  view.focus = 'messages'
  view.messages = [
    { id: 'a', senderId: 'x', senderUsername: 'x', senderName: 'x', text: '', replyTo: null },
    { id: 'b', senderId: 'x', senderUsername: 'x', senderName: 'x', text: '', replyTo: null },
  ]
  assert.equal(applyKey(view, 'down'), 'render')
  assert.equal(view.messageIndex, 1)
  assert.equal(applyKey(view, 'up'), 'render')
  assert.equal(view.messageIndex, 0)
  assert.equal(applyKey(view, 'up'), 'render')
  assert.equal(view.messageIndex, 0) // clamped at the start
})

test('Enter opens from the chat list, does nothing on messages and submits from the input', () => {
  const view = state({ focus: 'input', input: 'abc' })
  assert.equal(applyKey(view, 'enter'), 'submit')
  view.focus = 'chats'
  assert.equal(applyKey(view, 'enter'), 'open')
  view.focus = 'messages'
  assert.equal(applyKey(view, 'enter'), null)
})

test('Backspace and Ctrl+U edit the input; typing moves the focus to the input', () => {
  const view = state({ focus: 'input', input: 'ab😀' })
  assert.equal(applyKey(view, 'backspace'), 'render')
  assert.equal(view.input, 'ab') // a surrogate pair is one character
  assert.equal(applyKey(view, 'ctrl-u'), 'render')
  assert.equal(view.input, '')
  view.focus = 'chats'
  assert.equal(applyKey(view, '中'), 'render')
  assert.equal(view.focus, 'input')
  assert.equal(view.input, '中')
})

test('Escape cancels a reply; Ctrl+C quits; unknown keys do nothing', () => {
  const view = state({ replyTo: state().messages[0] ?? null, focus: 'input' })
  assert.equal(applyKey(view, 'escape'), 'render')
  assert.equal(view.replyTo, null)
  assert.equal(applyKey(view, 'ctrl-c'), 'quit')
  assert.equal(applyKey(view, 'unknown-key'), null)
  assert.equal(applyKey(state(), 'f1'), null)
})
