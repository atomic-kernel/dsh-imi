// Offline lib tests: request inspection helpers.

import test from 'node:test'
import assert from 'node:assert/strict'

import { hasToolResult, includesText, lastUserText, toolResultTexts, userTexts } from './request-view.js'
import type { RequestMessage } from '../model/controller.js'

function requestWith(messages: RequestMessage[]) {
  return { messages }
}

const REQUEST = requestWith([
  { role: 'system', content: [{ type: 'text', text: 'prompt' }] },
  { role: 'user', content: [{ type: 'text', text: 'first' }] },
  { role: 'assistant', content: [{ type: 'tool-call', id: 'c1' }] },
  { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'tool-ok' }] },
  { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'again' }] },
])

test('userTexts / lastUserText join multi-block user messages', () => {
  assert.deepEqual(userTexts(REQUEST), ['first', 'hello\nagain'])
  assert.equal(lastUserText(REQUEST), 'hello\nagain')
  assert.equal(lastUserText(requestWith([])), undefined)
})

test('toolResultTexts and hasToolResult match by id and by text', () => {
  assert.deepEqual(toolResultTexts(REQUEST), ['tool-ok'])
  assert.equal(hasToolResult(REQUEST, { id: 'c1' }), true)
  assert.equal(hasToolResult(REQUEST, { id: 'c2' }), false)
  assert.equal(hasToolResult(REQUEST, { text: 'tool-ok' }), true)
  assert.equal(hasToolResult(REQUEST, 'tool-ok'), true)
  assert.equal(hasToolResult(REQUEST, { id: 'c1', text: 'missing' }), false)
})

test('includesText is the deep payload search', () => {
  assert.equal(includesText(REQUEST, 'tool-ok'), true)
  assert.equal(includesText(REQUEST, 'prompt'), true)
  assert.equal(includesText(REQUEST, 'nope'), false)
  assert.equal(includesText(requestWith([]), 'anything'), false)
})

test('helpers tolerate missing content blocks', () => {
  const sparse = requestWith([
    { role: 'user', content: undefined },
    { role: 'tool', toolCallId: 'x', content: [] },
  ])
  assert.deepEqual(userTexts(sparse), [])
  assert.equal(hasToolResult(sparse, { id: 'x' }), true)
})
