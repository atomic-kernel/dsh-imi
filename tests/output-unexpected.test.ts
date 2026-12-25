// 非预期工具事件（output-flow §2.3）：所属 step/turn 结束后才到的 tool/call、tool/result，
// 或没有对应调用的 tool/result。不入 A/B/C、不进 FIFO，实时输出一条提示（无 footer）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness } from './output-helpers.js'

const firstLines = (texts: string[]) => texts.map(text => text.split('\n')[0])

test('a tool call after step/end is unexpected: no B block, no window, one realtime bubble', async () => {
  const h = createHarness({ toolSettleDelayMs: 500 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.stepEnd(1, 1)
  assert.deepEqual(h.inspect().progress, { turn: 1, step: 1, ended: true })

  const before = h.sent.length
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash', args: '{"command":"x"}' })
  await h.settle()
  assert.deepEqual(h.sent.slice(before), ['unexpected-call:bash'])
  assert.equal(h.inspect().window.length, 0)
  assert.equal(h.inspect().fifo.length, 0)
})

test('a tool result after turn/end is unexpected, keeps the tool name, and never merges into an open B', async () => {
  const h = createHarness({ toolSettleDelayMs: 10_000 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // B stays open (long window)
  h.turnEnd(1)

  const before = h.sent.length
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'late' })
  await h.settle()
  assert.deepEqual(h.sent.slice(before), ['unexpected-result:bash'])
  assert.equal(h.inspect().window[0].hasResult, false) // the open B did not take it
})

test('a result without any call, or a duplicate one, is unexpected and shows the callId', async () => {
  const h = createHarness({ toolSettleDelayMs: 0 })
  h.turnStart(1)
  h.stepStart(1, 1)

  const before = h.sent.length
  h.toolResult({ callId: 'missing', text: 'x' })
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'first' })
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'again' })
  await h.settle()
  assert.deepEqual(firstLines(h.sent.slice(before)), [
    'unexpected-result:callId missing',
    '[tool] bash',
    '[result] bash',
    'unexpected-result:callId c1',
  ])
})

test('within the same step a result whose B already closed stays a normal C', async () => {
  const h = createHarness({ toolSettleDelayMs: 0 })
  h.turnStart(1)
  h.stepStart(1, 1)

  const before = h.sent.length
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'done' })
  await h.settle()
  assert.deepEqual(firstLines(h.sent.slice(before)), ['[tool] bash', '[result] bash'])
})

test('once a later step starts, tool events of an earlier step are unexpected', async () => {
  const h = createHarness({ toolSettleDelayMs: 0 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.stepEnd(1, 1)
  h.stepStart(1, 2)

  const before = h.sent.length
  h.toolCall({ turn: 1, step: 1, callId: 'old', name: 'read' })
  await h.settle()
  assert.deepEqual(h.sent.slice(before), ['unexpected-call:read'])

  // Events of the current step are still handled normally.
  h.toolCall({ turn: 1, step: 2, callId: 'new', name: 'read' })
  await h.settle()
  assert.equal(firstLines(h.sent.slice(before)).at(-1), '[tool] read')
})

test('after idle, tool events of the finished run are unexpected; reset clears the progress', async () => {
  const h = createHarness({ toolSettleDelayMs: 0, agentStatus: 'running' })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.status('idle')
  await h.settle()

  const before = h.sent.length
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  await h.settle()
  assert.deepEqual(h.sent.slice(before), ['unexpected-call:bash'])

  h.machine.resetOutputState()
  assert.deepEqual(h.inspect().progress, { turn: null, step: 0, ended: false })
})

test('a new turn/start reopens normal handling; questionnaire events stay silent', async () => {
  const h = createHarness({ toolSettleDelayMs: 0 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.turnEnd(1)
  h.turnStart(2)
  h.stepStart(2, 1)
  assert.deepEqual(h.inspect().progress, { turn: 2, step: 1, ended: false })

  const before = h.sent.length
  h.toolCall({ turn: 2, step: 1, callId: 'c2', name: 'bash' })
  h.toolCall({ turn: 2, step: 1, callId: 'q1', name: 'ask_user_question' })
  h.stepEnd(2, 1)
  h.toolResult({ turn: 2, step: 1, callId: 'q1', text: 'answer' }) // sentinel: silent even after step/end
  await h.settle()
  // step/end 时 c2 仍无结果而它的调用块此前已发出：另起一条未结束工具调用的实时警告。
  assert.deepEqual(firstLines(h.sent.slice(before)), ['[tool] bash', 'unfinished-tool:bash'])
})

test('without observed progress, or without turn/step on the event, nothing is judged as ended', async () => {
  const h = createHarness({ toolSettleDelayMs: 0, agentStatus: 'running' })
  const before = h.sent.length
  h.emitSession({ type: 'tool/call', time: h.clock.now(), data: { callId: 'c1', name: 'bash', arguments: '{}' } })
  h.emitSession({
    type: 'tool/result',
    time: h.clock.now(),
    data: { message: { role: 'tool', content: [{ type: 'text', text: 'done' }], source: { kind: 'tool', callId: 'c1' } } },
  })
  await h.settle()
  assert.deepEqual(firstLines(h.sent.slice(before)), ['[tool] bash', '[result] bash'])
})

test('a model-side surface replacement (surfaceOp: replace) is not a tool result: no bubble, no warning', async () => {
  const h = createHarness({ toolSettleDelayMs: 0 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'full output' })
  h.stepEnd(1, 1)
  h.stepStart(1, 2)
  await h.settle() // the earlier blocks are delivered before the baseline is taken
  const before = h.sent.length
  const warningsBefore = h.warnings.length
  const data = {
    turn: 1,
    step: 1,
    message: { role: 'tool', content: [{ type: 'text', text: 'pruned output' }], source: { kind: 'tool', callId: 'c1' }, isError: false },
  }

  // The host's tool-result pruner: the original turn/step/callId, pruned content, a replace op
  // pointing back at the replaced event.
  h.emitSession({
    type: 'tool/result', time: h.clock.now(), data,
    surfaceOp: { op: 'replace', startSeq: 22, endSeq: 22 }, sourceEventSeqs: [22],
  })
  await h.settle()
  assert.deepEqual(h.sent.slice(before), [])
  assert.equal(h.warnings.length, warningsBefore)
  assert.equal(h.inspect().calls, 0) // the already-settled call stays settled

  // `sourceEventSeqs` alone is not the discriminator: an ordinary append is still a tool/result
  // (here a duplicate, i.e. unexpected as before).
  h.emitSession({ type: 'tool/result', time: h.clock.now(), data, surfaceOp: 'append', sourceEventSeqs: [19] })
  await h.settle()
  assert.deepEqual(h.sent.slice(before), ['unexpected-result:callId c1'])
  assert.equal(h.warnings.length, warningsBefore + 1)
})
