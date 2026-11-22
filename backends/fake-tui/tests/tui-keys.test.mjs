import test from 'node:test'
import assert from 'node:assert/strict'
import { applyKey } from '../app/chat-tui/src/keys.mjs'

function baseState(overrides = {}) {
  return {
    groups: [{ id: 'g1', name: '研发', joined: true }],
    dms: [],
    focus: 'messages',
    sidebarIndex: 0,
    messages: [{ id: 'm1', senderName: '爱丽丝', text: '在吗' }],
    selectedIndex: 0,
    replyTarget: null,
    input: '',
    status: '',
    statusLevel: 'info',
    ...overrides,
  }
}

test('reply key moves focus to input so the next typed r is not swallowed', () => {
  const state = baseState()
  assert.equal(applyKey(state, 'r'), 'render')
  assert.equal(state.replyTarget.id, 'm1')
  assert.equal(state.focus, 'input')
  for (const char of 'reply from pty') assert.equal(applyKey(state, char), 'render')
  assert.equal(state.input, 'reply from pty')
})

test('tab/arrows/escape/backspace/ctrl-u/enter actions', () => {
  const state = baseState({ focus: 'input', input: 'abc' })
  assert.equal(applyKey(state, 'tab'), 'render')
  assert.equal(state.focus, 'sidebar')
  assert.equal(applyKey(state, 'down'), 'render')
  assert.equal(state.sidebarIndex, 0)

  state.focus = 'messages'
  state.messages = [{ id: 'a' }, { id: 'b' }]
  assert.equal(applyKey(state, 'down'), 'render')
  assert.equal(state.selectedIndex, 1)
  assert.equal(applyKey(state, 'up'), 'render')
  assert.equal(state.selectedIndex, 0)

  state.focus = 'input'
  assert.equal(applyKey(state, 'backspace'), 'render')
  assert.equal(state.input, 'ab')
  assert.equal(applyKey(state, 'ctrl-u'), 'render')
  assert.equal(state.input, '')
  assert.equal(applyKey(state, 'enter'), 'submit')

  state.focus = 'sidebar'
  assert.equal(applyKey(state, 'enter'), 'open')
  state.focus = 'messages'
  assert.equal(applyKey(state, 'enter'), null)
})

test('escape cancels reply and ctrl-c quits', () => {
  const state = baseState({ replyTarget: { id: 'm1' }, focus: 'input' })
  assert.equal(applyKey(state, 'escape'), 'render')
  assert.equal(state.replyTarget, null)
  assert.equal(applyKey(state, 'ctrl-c'), 'quit')
  assert.equal(applyKey(state, 'unknown-key'), null)
})
