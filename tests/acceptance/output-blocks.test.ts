// L1 acceptance: A/B/C/E/N/K user-visible blocks through the real output
// machine and real presentation renderer. No input/session/interactions.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachineHarness, defaultPrefs } from '../helpers/acceptance-machine.js'
import type { MachineHarness } from '../helpers/acceptance-machine.js'
import {
  assistantAttempt,
  assistantMessage,
  compactionEnd,
  compactionStart,
  compactionSummary,
  reasoningStream,
  stepEnd,
  stepStart,
  textStream,
  toolCall,
  toolResult,
  turnEnd,
  turnStart,
  userMessage,
} from '../helpers/acceptance-events.js'
import { assertBodyContains, assertFooter, assertNoFooter, assertSendTexts } from '../helpers/acceptance-asserts.js'
import {
  ATTEMPT_HEADER,
  SECTION_SEPARATOR,
  UNEXPECTED_CALL_TAG,
  UNEXPECTED_RESULT_TAG,
  UNFINISHED_CALL_TAG,
} from '../helpers/golden-texts.js'

function prepareTurn(h: MachineHarness, { turn = 1, step = 1, time = 1000 }: { turn?: number; step?: number; time?: number } = {}) {
  h.emit(turnStart(turn, time))
  h.emit(stepStart(turn, step, time))
}

test('A text block renders body + footer with tps/ttft', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  prepareTurn(h, { time: 1000 })
  h.emit(assistantMessage({
    turn: 1,
    step: 1,
    text: 'hello',
    time: 1500,
    usage: { outputTokens: 4 },
    stream: textStream([{ at: 1100, text: 'he' }, { at: 1300, text: 'llo' }]),
  }))
  await h.advance(500)

  assertSendTexts(h.texts(), [
    'hello\nctx --/-- (--%) · running · 10 tps · ttft 0.1s',
  ])
  assertFooter(h.texts()[0], { status: 'running', ctx: '--/-- (--%)', tps: '10 tps', ttft: '0.1s' })
})

test('A reasoning and text merge into one thinking section with duration', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  prepareTurn(h, { time: 0 })
  h.emit(assistantMessage({
    turn: 1,
    step: 1,
    time: 15000,
    content: [
      { type: 'reasoning', text: 'think' },
      { type: 'text', text: 'hello' },
    ],
    usage: { outputTokens: 140 },
    stream: [
      ...reasoningStream([{ at: 1000, text: 'th' }, { at: 2000, text: 'ink' }]),
      ...textStream([{ at: 13500, text: 'hello' }]),
    ],
  }))
  await h.advance(500)

  const bubble = h.texts()[0]
  assertBodyContains(bubble, ['[思考（共1行）] · 12s', 'think', SECTION_SEPARATOR, 'hello'])
  assertFooter(bubble, { status: 'running', tps: '10 tps', ttft: '1.0s' })
})

test('A absorbs same-window tool call/result as one segment and one footer', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  prepareTurn(h, { time: 1000 })
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'hello', time: 1000 }))
  h.emit(toolCall({
    callId: 'call-bash',
    name: 'bash',
    args: JSON.stringify({ command: 'echo hi' }),
    time: 1100,
  }))
  h.emit(toolResult({ callId: 'call-bash', text: 'hi', time: 1200 }))
  await h.advance(500)

  assert.equal(h.texts().length, 1)
  assertBodyContains(h.texts()[0], ['hello', SECTION_SEPARATOR, '[bash] (echo hi)', 'hi'])
  assertFooter(h.texts()[0], { status: 'running' })
})

test('toolSettleDelayMs=0 closes A and B immediately, later result becomes C', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 0 })
  prepareTurn(h, { time: 1000 })
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'hello', time: 1000 }))
  h.emit(toolCall({
    callId: 'call-bash',
    name: 'bash',
    args: JSON.stringify({ command: 'echo hi' }),
    time: 1000,
  }))
  h.emit(toolResult({ callId: 'call-bash', text: 'hi', time: 1000 }))
  await h.settle()

  // 调用和结果分开：调用头、结果头都标注 callId。
  assertSendTexts(
    h.texts().map(text => text.split('\n')[0]),
    ['hello', '[bash(callId: call-bash)] (echo hi)', '[工具结果] bash(callId: call-bash)'],
  )
  assert.equal(h.texts().length, 3)
  assert.match(h.texts()[2], /^\[工具结果\] bash\(callId: call-bash\)\nhi\nctx /u)
})

test('multiple B blocks keep tool-call order for ordered results', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  prepareTurn(h, { time: 1000 })
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'run', time: 1000 }))
  await h.advance(500) // close A first; B blocks are only created without an open A
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"a"}', time: 1600 }))
  h.emit(toolCall({ callId: 'c2', name: 'bash', args: '{"command":"b"}', time: 1700 }))
  h.emit(toolResult({ callId: 'c1', text: 'one', time: 1800 }))
  h.emit(toolResult({ callId: 'c2', text: 'two', time: 1900 }))
  await h.advance(500)

  assert.equal(h.texts().length, 3)
  assertBodyContains(h.texts()[0], ['run'])
  assertBodyContains(h.texts()[1], ['[bash] (a)', 'one'])
  assertBodyContains(h.texts()[2], ['[bash] (b)', 'two'])
})

test('late result after A window closes becomes an independent C block', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  prepareTurn(h, { time: 1000 })
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'hello', time: 1000 }))
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"a"}', time: 1100 }))
  await h.advance(500)
  h.emit(toolResult({ callId: 'c1', text: 'late', time: 2000 }))
  await h.settle()

  assert.equal(h.texts().length, 2)
  assertBodyContains(h.texts()[0], ['hello'])
  assertBodyContains(h.texts()[1], ['[工具结果] bash', 'late'])
})

test('a tool result with no matching call is an unexpected event: realtime WARNING, never C', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.emit(toolResult({ callId: 'missing', text: 'orphan', time: 1000 }))
  await h.settle()

  assertSendTexts(h.texts(), [`${UNEXPECTED_RESULT_TAG} callId missing\norphan`])
  assert.equal(h.inspect().fifo.length, 0)
  assert.ok(h.warnings.some(line => line.includes('unexpected tool/result')))
})

test('a tool call or result arriving after its step ended is unexpected: realtime, no footer, not hidden by /show-*', async () => {
  const prefs = defaultPrefs()
  prefs.showTools = { pattern: /^never$/u, maxArgLines: 1 } // diagnostics ignore /show-*
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 500, prefs })
  prepareTurn(h, { time: 1000 })
  h.emit(stepEnd(1, 1, 1000))
  await h.settle()

  h.emit(toolCall({ callId: 'late-call', name: 'bash', args: '{"command":"echo hi"}', time: 1100 }))
  h.emit(toolResult({ callId: 'late-call', text: 'late body', time: 1200 }))
  await h.settle()

  assertSendTexts(h.texts(), [
    `${UNEXPECTED_CALL_TAG} bash(callId: late-call) (echo hi)`,
    `${UNEXPECTED_RESULT_TAG} bash(callId: late-call)\nlate body`,
  ])
  for (const text of h.texts()) assertNoFooter(text)
  assert.equal(h.inspect().window.length, 0)
})

test('a B still open at step/end is closed as an unfinished-tool block: one WARNING line, in the FIFO with a footer', async () => {
  const prefs = defaultPrefs()
  prefs.showTools = { pattern: /^never$/u, maxArgLines: 1 } // 诊断文本不受 /show-* 影响
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 5000, prefs })
  prepareTurn(h, { time: 1000 })
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"sleep 9"}', time: 1000 }))
  h.emit(stepEnd(1, 1, 1500))
  await h.settle()

  assertSendTexts(h.texts(), [`${UNFINISHED_CALL_TAG} bash(callId: c1)\nctx --/-- (--%) · running · -- tps · ttft --`])
  assertFooter(h.texts()[0], { status: 'running' })
  assert.equal(h.inspect().window.length, 0)
  assert.ok(h.warnings.some(line => line.includes('step/end')))
})

test('a result after turn/end keeps its tool name; the still-open B does not absorb it', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 5000 })
  prepareTurn(h, { time: 1000 })
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"sleep 9"}', time: 1100 }))
  h.emit(turnEnd(1, { kind: 'completed' }, 1200))
  h.emit(toolResult({ callId: 'c1', text: 'too late', time: 1300 }))
  await h.settle()

  assertSendTexts(h.texts(), [`${UNEXPECTED_RESULT_TAG} bash(callId: c1)\ntoo late`])
  assert.equal(h.inspect().window[0].hasResult, false)
})

test('attempt block renders thinking/body and the warning, then idle closes with D', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  prepareTurn(h, { time: 1000 })
  h.emit(assistantAttempt({
    turn: 1,
    step: 1,
    time: 1200,
    stream: [
      ...reasoningStream([{ at: 1050, text: 'hmm' }]),
      ...textStream([{ at: 1100, text: 'partial' }]),
    ],
  }))
  h.status('idle')
  await h.settle()

  assert.equal(h.texts().length, 2)
  assert.equal(h.texts()[0].split('\n')[0], ATTEMPT_HEADER)
  assertBodyContains(h.texts()[0], [ATTEMPT_HEADER, '[思考（共1行）]', 'hmm', SECTION_SEPARATOR, 'partial'])
  assertFooter(h.texts()[0], {})
  assert.equal(h.texts()[1], '[状态变更] idle')
})

test('async N uses source label and is a normal FIFO block', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  prepareTurn(h, { time: 1000 })
  h.emit(userMessage({ id: 'n1', source: 'tool-jobs', text: 'job done', time: 1000 }))
  await h.settle()

  assert.equal(h.texts().length, 1)
  assert.equal(h.texts()[0].split('\n')[0], '[任务]')
  assert.match(h.texts()[0], /job done\nctx .* · running · /u)
})

test('subagent N is hidden when showSubagentResult is off', async () => {
  const prefs = defaultPrefs()
  prefs.showSubagentResult = false
  const h = createMachineHarness({ agentStatus: 'running', prefs })
  prepareTurn(h, { time: 1000 })
  h.emit(userMessage({ id: 'n1', source: 'subagent-settled', text: 'child done', time: 1000 }))
  h.status('idle')
  await h.settle()

  // No N; only the idle marker (D) remains.
  assertSendTexts(h.texts(), ['[状态变更] idle'])
})

test('K_start and K_end always show; the summary body follows the line limit', async () => {
  // The harness has no ctx source, so both K bubbles show the placeholder.
  const kStart = '[压缩] 已开始压缩，当前ctx --/-- (--%)'
  const kEnd = '[压缩] 压缩已结束，当前ctx --/-- (--%)'
  const run = async (maxLines: number) => {
    const prefs = defaultPrefs()
    prefs.showCompactSummary = { maxLines }
    const h = createMachineHarness({ agentStatus: 'running', prefs })
    h.emit(compactionStart({ turn: 1, time: 1000 }))
    h.emit(compactionSummary({ text: 'SUMMARY', time: 1000 }))
    h.emit(compactionEnd({ turn: 1, time: 1000 }))
    await h.settle()
    for (const text of h.texts()) assertNoFooter(text)
    return h.texts()
  }

  assert.deepEqual(await run(3), [kStart, `${kEnd}，摘要：\nSUMMARY`])
  assert.deepEqual(await run(0), [kStart, kEnd]) // header only
})

test('questionnaire sentinel never creates tool cards or C', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  prepareTurn(h, { time: 1000 })
  h.emit(assistantMessage({ turn: 1, step: 1, content: [], time: 1000 }))
  h.emit(toolCall({ callId: 'q1', name: 'ask_user_question', args: '{"questions":[]}', time: 1000 }))
  h.emit(toolResult({ callId: 'q1', text: 'answer', time: 1000 }))
  await h.advance(500)
  h.status('idle')
  await h.settle()

  // Empty A is dropped; questionnaire call/result are silent; D remains.
  assertSendTexts(h.texts(), ['[状态变更] idle'])
})

test('empty A after show-thinking off is dropped, then D marks idle', async () => {
  const prefs = defaultPrefs()
  prefs.showThinking = { enabled: false, maxLines: 20 }
  const h = createMachineHarness({ agentStatus: 'running', prefs })
  prepareTurn(h, { time: 1000 })
  h.emit(assistantMessage({
    turn: 1,
    step: 1,
    reasoning: 'only thinking',
    time: 1000,
    stream: reasoningStream([{ at: 1050, text: 'only thinking' }]),
  }))
  h.status('idle')
  await h.settle()

  assertSendTexts(h.texts(), ['[状态变更] idle'])
})
