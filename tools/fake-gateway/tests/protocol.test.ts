import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_USAGE,
  buildStreamPlan,
  normalizeUsage,
  splitText,
  sse,
  type PlanItem,
  type PlanItemView,
  type SseEventView,
} from '../src/protocol.js'

/** The frame events of a plan, read positionally by the tests below. */
function frames(plan: PlanItemView[]): SseEventView[] {
  return plan
    .filter((item): item is Extract<PlanItem, { kind: 'frame' }> => item.kind === 'frame')
    .map(item => item.event)
}

test('text stream emits start, block, deltas, settlement, stop', () => {
  const plan = buildStreamPlan({
    requestIndex: 3,
    model: 'deepseek-flash',
    parts: [{ type: 'text', text: 'ab', chunkSize: 1 }],
    usage: { inputTokens: 5, outputTokens: 2 },
  })
  const list = frames(plan)
  assert.deepEqual(list.map(event => event.type), [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ])
  assert.equal(list[0].message?.id, 'msg_fake_3')
  assert.equal(list[0].message?.model, 'deepseek-flash')
  assert.deepEqual(list[0].message?.usage, { input_tokens: 5, output_tokens: 0 })
  assert.equal(list[1].index, 0)
  assert.deepEqual(list[1].content_block, { type: 'text', text: '' })
  assert.deepEqual(list[2].delta, { type: 'text_delta', text: 'a' })
  assert.deepEqual(list[3].delta, { type: 'text_delta', text: 'b' })
  assert.deepEqual(list[5].delta, { stop_reason: 'end_turn', stop_sequence: null })
  assert.deepEqual(list[5].usage, { output_tokens: 2 })
  assert.equal(list[6].type, 'message_stop')
})

test('reasoning block carries signature delta before stop', () => {
  const list = frames(buildStreamPlan({ parts: [{ type: 'reasoning', text: 'think', signature: 'sig-1' }] }))
  assert.deepEqual(list.map(event => event.type), [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ])
  assert.deepEqual(list[1].content_block, { type: 'thinking', thinking: '' })
  assert.deepEqual(list[2].delta, { type: 'thinking_delta', thinking: 'think' })
  assert.deepEqual(list[3].delta, { type: 'signature_delta', signature: 'sig-1' })
})

test('tool calls default to tool_use finish and raw JSON argument deltas', () => {
  const list = frames(buildStreamPlan({
    parts: [{ type: 'toolCall', name: 'bash', input: { command: 'echo hi' }, chunkSize: 7 }],
  }))
  const start = list.find(event => event.type === 'content_block_start')
  assert.deepEqual(start?.content_block, { type: 'tool_use', id: 'toolu_0_0', name: 'bash', input: {} })
  const deltas = list.filter(event => event.type === 'content_block_delta')
  assert.ok(deltas.length > 1)
  assert.equal(deltas.map(event => event.delta?.partial_json).join(''), JSON.stringify({ command: 'echo hi' }))
  const settlement = list.find(event => event.type === 'message_delta')
  assert.equal(settlement?.delta?.stop_reason, 'tool_use')
})

test('two tool calls get sequential block indexes and tool_use finish', () => {
  const list = frames(buildStreamPlan({
    parts: [
      { type: 'toolCall', name: 'bash', input: { command: 'echo one' }, id: 'call_1' },
      { type: 'toolCall', name: 'bash', input: { command: 'echo two' }, id: 'call_2' },
    ],
  }))
  const starts = list.filter(event => event.type === 'content_block_start')
  assert.deepEqual(starts.map(event => event.index), [0, 1])
  assert.deepEqual(starts.map(event => event.content_block?.id), ['call_1', 'call_2'])
  assert.equal(list.at(-2)?.delta?.stop_reason, 'tool_use')
})

test('explicit max_tokens finish and truncated raw arguments are preserved', () => {
  const plan: PlanItemView[] = buildStreamPlan({
    parts: [{ type: 'toolCall', name: 'bash', arguments: '{"command":' }],
    finish: 'max_tokens',
  })
  const list = frames(plan)
  const delta = list.find(event => event.type === 'message_delta')
  assert.equal(delta?.delta?.stop_reason, 'max_tokens')
  const argumentDelta = list.find(event => event.type === 'content_block_delta')
  assert.equal(argumentDelta?.delta?.partial_json, '{"command":')
  assert.equal(plan.at(-1)?.event?.type, 'message_stop')
})

test('refusal finish carries explanation in stop_details', () => {
  const list = frames(buildStreamPlan({
    parts: [{ type: 'text', text: 'partial' }],
    finish: 'refusal',
    explanation: 'blocked by policy',
  }))
  const delta = list.find(event => event.type === 'message_delta')
  assert.equal(delta?.delta?.stop_reason, 'refusal')
  assert.deepEqual(delta?.delta?.stop_details, { explanation: 'blocked by policy' })
})

test('empty parts still settle with usage and end_turn', () => {
  const list = frames(buildStreamPlan({ parts: [], finish: 'end_turn' }))
  assert.deepEqual(list.map(event => event.type), ['message_start', 'message_delta', 'message_stop'])
})

test('error part ends the plan without settlement frames', () => {
  const plan: PlanItemView[] = buildStreamPlan({
    parts: [
      { type: 'text', text: 'half' },
      { type: 'error', errorType: 'invalid_request_error', message: 'boom' },
    ],
  })
  assert.equal(plan.at(-1)?.kind, 'error')
  assert.deepEqual(plan.at(-1)?.event, {
    type: 'error',
    error: { type: 'invalid_request_error', message: 'boom' },
  })
  assert.equal(frames(plan).some(event => event.type === 'message_stop'), false)
})

test('close part ends the plan with a close action', () => {
  const plan: PlanItemView[] = buildStreamPlan({ parts: [{ type: 'text', text: 'half' }, { type: 'close' }] })
  assert.equal(plan.at(-1)?.kind, 'close')
})

test('delay, hold, gate, and chunk pacing become plan items', () => {
  const plan: PlanItemView[] = buildStreamPlan({
    parts: [
      { type: 'delay', ms: 25 },
      { type: 'gate', name: 'g1' },
      { type: 'delay', ms: null },
      { type: 'text', text: 'abcd', chunkSize: 1, chunkDelayMs: 7, delayMs: 3 },
    ],
  })
  const delays = plan.filter(item => item.kind === 'delay').map(item => item.ms)
  assert.ok(delays.includes(3))
  assert.ok(delays.includes(25))
  assert.ok(delays.includes(7))
  assert.equal(plan.filter(item => item.kind === 'hold').length, 1)
  assert.deepEqual(plan.find(item => item.kind === 'gate'), { kind: 'gate', name: 'g1' })
})

test('splitText splits by code point and keeps empty text empty', () => {
  assert.deepEqual(splitText('a😀b', 1), ['a', '😀', 'b'])
  assert.deepEqual(splitText('abc'), ['abc'])
  assert.deepEqual(splitText('abc', 10), ['abc'])
  assert.deepEqual(splitText('', 2), [])
})

test('usage defaults and normalization', () => {
  assert.deepEqual(normalizeUsage(undefined), { ...DEFAULT_USAGE })
  assert.deepEqual(
    normalizeUsage({ inputTokens: 9, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 4 }),
    { inputTokens: 9, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 4 },
  )
})

test('cache usage maps to Messages snake_case on message_start', () => {
  const start = frames(buildStreamPlan({
    parts: [],
    usage: { inputTokens: 9, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 4 },
  }))[0]
  assert.deepEqual(start?.message?.usage, {
    input_tokens: 9,
    output_tokens: 0,
    cache_read_input_tokens: 2,
    cache_creation_input_tokens: 4,
  })
})

test('sse serialization uses event and data lines', () => {
  const text = sse({ type: 'message_stop' })
  assert.equal(text, 'event: message_stop\ndata: {"type":"message_stop"}\n\n')
})
