// L1 acceptance: A/B/C/E/N/K user-visible blocks through the real output
// machine and real presentation renderer. No input/session/interactions.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachineHarness, defaultPrefs } from '../helpers/acceptance-machine.mjs'
import {
  assistantAttempt,
  assistantMessage,
  compactionEnd,
  compactionStart,
  compactionSummary,
  reasoningStream,
  stepStart,
  textStream,
  toolCall,
  toolResult,
  turnStart,
  userMessage,
} from '../helpers/acceptance-events.mjs'
import { assertBodyContains, assertFooter, assertSendTexts } from '../helpers/acceptance-asserts.mjs'
import { COMPACT_START_TEXT, SECTION_SEPARATOR } from '../helpers/golden-texts.mjs'

function prepareTurn(h, { turn = 1, step = 1, time = 1000 } = {}) {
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
  assertBodyContains(bubble, ['[思考] · 12s', 'think', SECTION_SEPARATOR, 'hello'])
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

  assertSendTexts(h.texts().map(text => text.split('\n')[0]), ['hello', '[bash] (echo hi)', '[工具结果] bash'])
  assert.equal(h.texts().length, 3)
  assert.match(h.texts()[2], /^\[工具结果\] bash\nhi\nctx /u)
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

test('orphan tool/result only warns and never produces C', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.emit(toolResult({ callId: 'missing', text: 'orphan', time: 1000 }))
  await h.settle()

  assert.equal(h.texts().length, 0)
  assert.ok(h.warnings.some(line => line.includes('orphan tool/result')))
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
  assert.equal(h.texts()[0].split('\n')[0], '[思考]')
  assertBodyContains(h.texts()[0], ['hmm', SECTION_SEPARATOR, 'partial', '[WARNING：回合中断]'])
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

test('K_start always shows; K_summary honors showCompact', async () => {
  const prefs = defaultPrefs()
  const h = createMachineHarness({ agentStatus: 'running', prefs })
  h.emit(compactionStart({ turn: 1, time: 1000 }))
  h.emit(compactionSummary({ text: 'SUMMARY', time: 1000 }))
  h.emit(compactionEnd({ turn: 1, time: 1000 }))
  await h.settle()

  assert.equal(h.texts().length, 1)
  assert.equal(h.texts()[0].split('\n')[0], COMPACT_START_TEXT)

  const prefsOn = defaultPrefs()
  prefsOn.showCompact = true
  const h2 = createMachineHarness({ agentStatus: 'running', prefs: prefsOn })
  h2.emit(compactionStart({ turn: 1, time: 1000 }))
  h2.emit(compactionSummary({ text: 'SUMMARY', time: 1000 }))
  await h2.settle()

  assert.equal(h2.texts().length, 2)
  assert.equal(h2.texts()[1].split('\n')[0], '[压缩摘要]')
  assert.match(h2.texts()[1], /SUMMARY\nctx /u)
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
