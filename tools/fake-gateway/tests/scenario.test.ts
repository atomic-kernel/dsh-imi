import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TITLE_SYSTEM_PREFIX,
  auxiliaryStream,
  buildRequestInfo,
  classifyPurpose,
  normalizeScenario,
  resetScenarioUsage,
  selectResponse,
  type MatchInfo,
  type MessagesBody,
  type RawStreamResponse,
  type RequestInfo,
  type StreamResponse,
} from '../src/scenario.js'
import type { StreamPart } from '../src/protocol.js'

/** The text part of a normalized stream response (the fixtures here use single text parts). */
type TextPart = Extract<StreamPart, { type: 'text' }>

const stream = (text = 'ok'): RawStreamResponse => ({
  kind: 'stream',
  parts: [{ type: 'text', text }],
})

const request = (overrides: Partial<MessagesBody> = {}): MessagesBody => ({
  model: 'deepseek-flash',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  tools: [{ name: 'bash' }],
  ...overrides,
})

test('scenario defaults name and gives rules a chat-only purpose', () => {
  const scenario = normalizeScenario({ rules: [{ respond: stream() }] }, 'fallback')
  assert.equal(scenario.name, 'fallback')
  assert.equal(scenario.rules[0].match.purpose, 'chat')
  assert.equal(scenario.rules[0].times, Infinity)
  assert.equal(scenario.rules[0].used, 0)
  assert.equal(((scenario.rules[0].respond as StreamResponse).parts[0] as TextPart).text, 'ok')
})

test('explicit rule times and purpose survive normalization', () => {
  const scenario = normalizeScenario({
    name: 's',
    rules: [
      { match: { purpose: 'compaction', toolResultCount: 2 }, times: 3, respond: stream('summary') },
    ],
  })
  assert.equal(scenario.name, 's')
  assert.equal(scenario.rules[0].match.purpose, 'compaction')
  assert.equal(scenario.rules[0].match.toolResultCount, 2)
  assert.equal(scenario.rules[0].times, 3)
})

test('scenario validation rejects malformed structures with field paths', () => {
  assert.throws(() => normalizeScenario(null), /scenario must be an object/)
  assert.throws(() => normalizeScenario({ rules: 'nope' }), /scenario\.rules must be an array/)
  assert.throws(() => normalizeScenario({ rules: [{}] }), /rules\[0\]\.respond is required/)
  assert.throws(
    () => normalizeScenario({ rules: [{ respond: { kind: 'stream', parts: [{ type: 'wat' }] } }] }),
    /parts\[0\]\.type must be one of/,
  )
  assert.throws(
    () => normalizeScenario({ rules: [{ respond: { kind: 'stream', parts: [{ type: 'toolCall', name: 'bash', input: {}, arguments: '{}' }] } }] }),
    /cannot set both input and arguments/,
  )
  assert.throws(
    () => normalizeScenario({ rules: [{ times: 0, respond: stream() }] }),
    /rules\[0\]\.times must be an integer >= 1/,
  )
  assert.throws(
    () => normalizeScenario({ rules: [{ match: { nope: true }, respond: stream() }] }),
    /rules\[0\]\.match\.nope is not a supported field/,
  )
  assert.throws(
    () => normalizeScenario({ rules: [{ respond: { kind: 'stream', finish: 'sideways' } }] }),
    /respond\.finish must be one of/,
  )
  assert.throws(
    () => normalizeScenario({ rules: [{ respond: { kind: 'http-error', status: 200 } }] }),
    /respond\.status must be an integer >= 400/,
  )
  assert.throws(
    () => normalizeScenario({ rules: [{ respond: { kind: 'nope' } }] }),
    /respond\.kind must be "stream", "http-error", or "close"/,
  )
})

test('classifyPurpose distinguishes chat, compaction, and session-title', () => {
  assert.equal(classifyPurpose(request(), {}), 'chat')
  assert.equal(classifyPurpose(request(), { 'x-deepseek-harness-compact': '1' }), 'compaction')
  assert.equal(classifyPurpose(request({ system: `${TITLE_SYSTEM_PREFIX} from messages.` }), {}), 'session-title')
  // The transport header wins over the prompt heuristic.
  assert.equal(
    classifyPurpose(request({ system: `${TITLE_SYSTEM_PREFIX} from messages.` }), { 'x-deepseek-harness-compact': '1' }),
    'compaction',
  )
})

test('buildRequestInfo derives tool-result, text, session, and tool facts', () => {
  const body = request({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'bash', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [] }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }, { type: 'text', text: 'line' }] },
    ],
  })
  const info = buildRequestInfo({
    body,
    headers: { 'x-deepseek-harness-session-id': 'session-1' },
    purpose: 'chat',
    purposeIndex: 4,
  })
  assert.equal(info.purpose, 'chat')
  assert.equal(info.purposeIndex, 4)
  assert.equal(info.model, 'deepseek-flash')
  assert.equal(info.sessionId, 'session-1')
  assert.equal(info.hasToolResult, true)
  assert.equal(info.toolResultCount, 1)
  assert.equal(info.lastUserText, 'second\nline')
  assert.deepEqual(info.toolNames, ['bash'])
})

test('selectResponse is first-match-wins and honors times', () => {
  const scenario = normalizeScenario({
    rules: [
      { match: { hasToolResult: false }, times: 1, respond: stream('first') },
      { match: { hasToolResult: false }, respond: stream('second') },
    ],
  })
  const headers = {}
  const chat = (purposeIndex = 0): RequestInfo => buildRequestInfo({
    body: request(),
    headers,
    purpose: 'chat',
    purposeIndex,
  })
  const first = selectResponse(scenario, chat(0))
  assert.equal(first?.ruleIndex, 0)
  assert.equal(((first?.respond as StreamResponse).parts[0] as TextPart).text, 'first')
  const second = selectResponse(scenario, chat(1))
  assert.equal(second?.ruleIndex, 1)
  assert.equal(((second?.respond as StreamResponse).parts[0] as TextPart).text, 'second')
})

test('rules default to chat and do not consume auxiliary requests', () => {
  const scenario = normalizeScenario({ rules: [{ respond: stream('chat') }] })
  const title = selectResponse(scenario, { purpose: 'session-title', purposeIndex: 0, hasToolResult: false, lastUserText: '', toolNames: [] })
  assert.equal(title, null)
  const compaction = selectResponse(scenario, { purpose: 'compaction', purposeIndex: 0, hasToolResult: false, lastUserText: '', toolNames: [] })
  assert.equal(compaction, null)
  const chat = selectResponse(scenario, { purpose: 'chat', purposeIndex: 0, hasToolResult: false, lastUserText: '', toolNames: [] })
  assert.equal(chat?.ruleIndex, 0)
})

test('explicit purpose, model, user text, and purposeIndex matches', () => {
  const scenario = normalizeScenario({
    rules: [
      { match: { purpose: 'compaction' }, respond: stream('summary') },
      { match: { model: 'deepseek-v4-pro', lastUserTextIncludes: '切换' }, respond: stream('model') },
      { match: { purposeIndex: 2 }, respond: stream('third') },
    ],
  })
  const info = (overrides: Partial<RequestInfo>): MatchInfo => ({
    purpose: 'chat',
    purposeIndex: 0,
    model: 'deepseek-flash',
    hasToolResult: false,
    toolResultCount: 0,
    lastUserText: '',
    toolNames: [],
    ...overrides,
  })
  assert.equal(selectResponse(scenario, info({ purpose: 'compaction' }))?.ruleIndex, 0)
  assert.equal(selectResponse(scenario, info({ model: 'deepseek-v4-pro', lastUserText: '请切换模型' }))?.ruleIndex, 1)
  assert.equal(selectResponse(scenario, info({ purposeIndex: 2 }))?.ruleIndex, 2)
  assert.equal(selectResponse(scenario, info({ purposeIndex: 1 })), null)
})

test('resetScenarioUsage makes bounded rules eligible again', () => {
  const scenario = normalizeScenario({ rules: [{ times: 1, respond: stream() }] })
  const info: MatchInfo = { purpose: 'chat', purposeIndex: 0, hasToolResult: false, lastUserText: '', toolNames: [] }
  assert.notEqual(selectResponse(scenario, info), null)
  assert.equal(selectResponse(scenario, info), null)
  resetScenarioUsage(scenario)
  assert.notEqual(selectResponse(scenario, info), null)
})

test('auxiliaryStream is a normal text stream', () => {
  assert.deepEqual(auxiliaryStream('title'), {
    kind: 'stream',
    parts: [{ type: 'text', text: 'title' }],
    usage: { inputTokens: 1, outputTokens: 1 },
  })
})
