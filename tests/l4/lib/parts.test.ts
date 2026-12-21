// Offline lib tests: part constructors and entry normalization.

import test from 'node:test'
import assert from 'node:assert/strict'

import { HOLD, hold, normalizeEntry, reasoning, text, toolCall } from './parts.js'

test('constructors build the raw part shapes', () => {
  assert.deepEqual(text('hi'), { type: 'text', text: 'hi' })
  assert.deepEqual(text('hi', { chunkSize: 2, chunkDelayMs: 5 }), { type: 'text', text: 'hi', chunkSize: 2, chunkDelayMs: 5 })
  assert.deepEqual(reasoning('hmm'), { type: 'reasoning', text: 'hmm' })
  assert.deepEqual(toolCall('bash', { command: 'echo hi' }, { id: 'c1' }), {
    type: 'toolCall', name: 'bash', input: { command: 'echo hi' }, id: 'c1',
  })
  assert.deepEqual(toolCall('bash', undefined, { arguments: '{"bro' }), {
    type: 'toolCall', name: 'bash', arguments: '{"bro',
  })
})

test('constructor validation fails fast at script time', () => {
  // @ts-expect-error text() rejects a non-string at runtime
  assert.throws(() => text(42), /expects a string/u)
  // @ts-expect-error reasoning() rejects a non-string at runtime
  assert.throws(() => reasoning(42), /expects a string/u)
  assert.throws(() => toolCall('', {}), /non-empty/u)
  // @ts-expect-error raw arguments must be a JSON string
  assert.throws(() => toolCall('bash', undefined, { arguments: 5 }), /raw JSON string/u)
  assert.throws(() => toolCall('bash', {}, { arguments: '{}' }), /not both/u)
})

test('normalizeEntry accepts part, array, response object, and hold()', () => {
  assert.deepEqual(normalizeEntry(text('hi')), { parts: [{ type: 'text', text: 'hi' }] })
  assert.deepEqual(normalizeEntry([text('hi'), text('yo')]), { parts: [text('hi'), text('yo')] })
  const response = { parts: [text('hi')], usage: { inputTokens: 1, outputTokens: 1 } }
  assert.equal(normalizeEntry(response), response)
  assert.equal(normalizeEntry(hold()), HOLD)
})

test('normalizeEntry rejects unknown shapes loudly', () => {
  // @ts-expect-error a number is not a script entry
  assert.throws(() => normalizeEntry(42), /entry must be/u)
  // @ts-expect-error 'bogus' is not a part type
  assert.throws(() => normalizeEntry({ type: 'bogus' }), /unknown part type/u)
  // @ts-expect-error a text part needs a string text
  assert.throws(() => normalizeEntry([{ type: 'text', text: 5 }]), /needs a string text/u)
  // @ts-expect-error parts must be an array
  assert.throws(() => normalizeEntry({ parts: 'nope' }), /entry must be/u)
})
