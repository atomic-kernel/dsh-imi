import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, settle, type BlockView } from './output-helpers.js'

test('A absorbs same turn/step tool call inside the window', async () => {
  const h = createHarness({ toolSettleDelayMs: 500 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  const state = h.inspect()
  assert.equal(state.window.length, 1)
  assert.equal(state.window[0].kind, 'assistant')
  assert.equal(state.window[0].segments, 1)
  assert.equal(state.window[0].hasResult, undefined)
})

test('tool call outside the A window creates a B; late result becomes C', async () => {
  const h = createHarness({ toolSettleDelayMs: 500, render: (block: BlockView) => `${block.kind}:${block.name ?? block.text ?? ''}` })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.clock.advance(500) // A timer fires -> flush
  await h.settle()
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  assert.equal(h.inspect().window[0].kind, 'tool')
  h.clock.advance(500) // B window expires with call info only
  await h.settle()
  h.toolResult({ callId: 'c1', text: 'done' })
  await h.settle()
  assert.ok(h.sent.some(text => text.includes('result:bash')))
})

test('toolSettleDelayMs = 0 closes A/B synchronously; result becomes C', async () => {
  const h = createHarness({ toolSettleDelayMs: 0, render: (block: BlockView) => `${block.kind}:${block.name ?? block.text ?? ''}` })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  await h.settle()
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  await h.settle()
  h.toolResult({ callId: 'c1', text: 'done' })
  await h.settle()
  assert.deepEqual(h.sent.map(text => text.split('\n')[0]), ['assistant:hello', 'tool:bash', 'result:bash'])
})

test('B result inside window fills result and closes B', async () => {
  const h = createHarness({ toolSettleDelayMs: 500, render: (block: BlockView) => `${block.kind}:${block.result?.text ?? block.text ?? ''}` })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'x' })
  h.clock.advance(500)
  await h.settle()
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  h.toolResult({ callId: 'c1', text: 'done' })
  await h.settle()
  assert.ok(h.sent.some(text => text.startsWith('tool:done')))
  assert.equal(h.inspect().window.length, 0)
})

test('ask_user_question call/result stays silent (null sentinel)', async () => {
  const h = createHarness({ toolSettleDelayMs: 500 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'question soon' })
  const before = h.sent.length
  h.toolCall({ callId: 'q1', name: 'ask_user_question', args: '{}' })
  h.toolResult({ callId: 'q1', text: 'answer' })
  await h.settle()
  assert.equal(h.sent.length, before)
  assert.equal(h.inspect().window[0].segments, 0)
  assert.equal(h.inspect().calls, 0)
})

test('a tool result with no matching call is an unexpected event, never C', async () => {
  const h = createHarness({ toolSettleDelayMs: 0 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.toolResult({ callId: 'missing', text: 'x' })
  await h.settle()
  assert.deepEqual(h.sent, ['unexpected-result:callId missing'])
  assert.ok(h.warnings.some(args => String(args[0]).includes('unexpected tool/result')))
})

test('assistant/attempt builds E with block-grouped texts via presentation contract', async () => {
  const h = createHarness({ toolSettleDelayMs: 0, render: block => block.kind === 'attempt' ? `[attempt] ${block.reasoningText}|${block.text}` : '' })
  h.turnStart(1)
  h.assistantAttempt({ stream: [
    { time: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'r' } },
    { time: 2, chunk: { type: 'text-delta', index: 1, text: 't' } },
  ] })
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].split('\n')[0], '[attempt] r|t')
})

test('N async block renders from user/message whitelist sources only', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 0,
    render: (block: BlockView) => block.kind === 'async' ? `[${block.source}] ${block.text}` : (block.text ?? '') })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.userMessage({ id: 'n1', source: 'tool-jobs', text: 'job done' })
  h.userMessage({ id: 'n2', source: 'agent-instructions', text: 'ignore' })
  h.userMessage({ id: 'n3', source: 'compact-checkpoint', text: 'ignore' })
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^\[tool-jobs\] job done\nfooter:running$/)
})
