import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attemptTexts, finalize, joinContent, makeAssistant, makeToolResult,
} from '../dist/src/output/blocks.js'
import { textBubble } from '../dist/src/backends.js'
import type { AssistantBlock, FinalizeDeps, ToolBlock } from '../src/output/blocks.js'
import type { RenderPrefs } from '../src/output/render.js'
import type { AssistantChunk } from '../src/output/stream.js'

/** 宿主流 chunk 视图：AssistantChunk 只声明展开器读取的成员，真实 chunk（如 block-end 的 block）还带其它字段。 */
type HostChunk = AssistantChunk & Record<string, unknown>
type HostRecord = { time: number; chunk: HostChunk }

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
  ] as HostRecord[]), { reasoningText: '', text: '' })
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
  assert.equal(block.done, false)
})

test('makeToolResult keeps error name/code/reason and meta', () => {
  const result = makeToolResult({
    // @ts-expect-error 载荷附带宿主事件壳的 data 字段（makeToolResult 不读）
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
  const deps: FinalizeDeps & { prefsSnapshot: () => RenderPrefs & { p?: number } } = {
    prefsSnapshot: () => { snapshots += 1; return { p: 1 } },
    render: (block, prefs) => {
      assert.deepEqual(prefs, { p: 1 })
      return textBubble(block.kind === 'assistant' ? '   ' : 'text')
    },
  }
  // 假块：只带 finalize 读取的 id/kind/metrics（其余字段由 machine 填充）。
  assert.equal(finalize({ id: 1, kind: 'assistant', metrics: {} } as unknown as AssistantBlock, deps), null)
  const item = finalize({ id: 2, kind: 'tool', metrics: { ttft: 1 } } as unknown as ToolBlock, deps)
  assert.deepEqual(item, { id: 2, parts: [{ type: 'text', text: 'text' }], metrics: { ttft: 1 } })
  item.metrics.ttft = 99
  assert.equal(snapshots, 2)
})
