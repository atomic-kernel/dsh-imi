import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attemptTexts, finalize, joinContent, makeAssistant, makeToolResult,
} from '../dist/output/blocks.js'

test('joinContent joins multiple blocks of the wanted type with newlines', () => {
  const content = [
    { type: 'reasoning', text: 'r1' },
    { type: 'text', text: 'a' },
    { type: 'reasoning', text: 'r2' },
    { type: 'text', text: 'b' },
  ]
  assert.equal(joinContent(content, 'reasoning'), 'r1\nr2')
  assert.equal(joinContent(content, 'text'), 'a\nb')
  assert.equal(joinContent([], 'text'), '')
})

test('attemptTexts groups deltas by chunk.index in first-appearance order', () => {
  const records = [
    { time: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'a' } },
    { time: 2, chunk: { type: 'reasoning-delta', index: 1, text: 'b' } },
    { time: 3, chunk: { type: 'reasoning-delta', index: 0, text: 'c' } },
    { time: 4, chunk: { type: 'text-delta', index: 2, text: 'x' } },
    { time: 5, chunk: { type: 'text-delta', index: 3, text: 'y' } },
    { time: 6, chunk: { type: 'tool-call-delta', index: 4, id: 'c', argumentsDelta: '{}' } },
  ]
  assert.deepEqual(attemptTexts(records), { reasoningText: 'ac\nb', text: 'x\ny' })
})

test('attemptTexts ignores empty deltas and empty attempts', () => {
  assert.deepEqual(attemptTexts([]), { reasoningText: '', text: '' })
  assert.deepEqual(attemptTexts([
    { time: 1, chunk: { type: 'reasoning-delta', index: 0, text: '' } },
    { time: 2, chunk: { type: 'block-end', block: { type: 'reasoning', text: 'ignored' } } },
  ]), { reasoningText: '', text: '' })
})

test('makeAssistant keeps reasoning/text blocks and given thinkingMs', () => {
  const event = {
    data: {
      turn: 2,
      step: 3,
      message: {
        content: [
          { type: 'text', text: 'body' },
          { type: 'reasoning', text: 'think' },
          { type: 'text', text: 'tail' },
        ],
      },
    },
  }
  const block = makeAssistant(7, event, 1234, { ttft: 5, tps: 6 })
  assert.equal(block.id, 7)
  assert.equal(block.kind, 'assistant')
  assert.equal(block.turn, 2)
  assert.equal(block.step, 3)
  assert.equal(block.reasoningText, 'think')
  assert.equal(block.text, 'body\ntail')
  assert.equal(block.thinkingMs, 1234)
  assert.deepEqual(block.metrics, { ttft: 5, tps: 6 })
  assert.deepEqual(block.segments, [])
  assert.equal(block.closed, false)
})

test('makeToolResult keeps error name/code/reason and meta', () => {
  const result = makeToolResult({
    data: undefined,
    message: { content: [{ type: 'text', text: 'boom' }], isError: true },
    error: { name: 'BashError', code: 'E_BASH', reason: 'exit 1' },
    meta: { path: '/tmp/x' },
  })
  assert.equal(result.text, 'boom')
  assert.equal(result.isError, true)
  assert.deepEqual(result.error, { name: 'BashError', code: 'E_BASH', reason: 'exit 1' })
  assert.deepEqual(result.meta, { path: '/tmp/x' })
  assert.deepEqual(makeToolResult({ message: { content: [] } }).error, undefined)
})

test('finalize uses one prefs snapshot, drops empty render, copies metrics', () => {
  let snapshots = 0
  const deps = {
    prefsSnapshot: () => { snapshots += 1; return { p: 1 } },
    render: (block, prefs) => {
      assert.deepEqual(prefs, { p: 1 })
      return block.kind === 'assistant' ? '   ' : 'text'
    },
  }
  assert.equal(finalize({ id: 1, kind: 'assistant', metrics: {} }, deps), null)
  const item = finalize({ id: 2, kind: 'tool', metrics: { ttft: 1 } }, deps)
  assert.deepEqual(item, { id: 2, text: 'text', metrics: { ttft: 1 } })
  item.metrics.ttft = 99
  assert.equal(snapshots, 2)
})
