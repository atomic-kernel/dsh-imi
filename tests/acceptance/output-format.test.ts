// L1 acceptance: plain/markdown block joins, footer placement and result shapes
// through the real output machine and real renderer.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachineHarness, defaultPrefs } from '../helpers/acceptance-machine.js'
import type { MachineHarness, MachineHarnessOptions } from '../helpers/acceptance-machine.js'
import type { RenderPrefs } from '../../src/output/render.js'
import {
  assistantMessage,
  reasoningStream,
  stepStart,
  textStream,
  toolCall,
  toolResult,
  turnStart,
} from '../helpers/acceptance-events.js'
import { assertBodyContains, assertFooter } from '../helpers/acceptance-asserts.js'
import { SECTION_SEPARATOR } from '../helpers/golden-texts.js'

function prepareTurn(h: MachineHarness, time = 1000) {
  h.emit(turnStart(1, time))
  h.emit(stepStart(1, 1, time))
}

function markdownPrefs(overrides: Partial<RenderPrefs> = {}): RenderPrefs {
  return { ...defaultPrefs(), markdown: true, ...overrides }
}

test('plain blocks in one flush are joined by the separator line', async () => {
  const h = createMachineHarness({ agentStatus: 'running' })
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"b"}', time: 1000 }))
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'a', time: 1000 }))
  h.status('idle')
  await h.settle()

  assert.equal(h.texts().length, 2)
  assertBodyContains(h.texts()[0], ['[bash(callId: c1)] (b)', SECTION_SEPARATOR, 'a'])
  assertFooter(h.texts()[0], { status: 'running' })
})

test('markdown A/B sections use thematic breaks and call/result blank lines', async () => {
  const h = createMachineHarness({ agentStatus: 'running', prefs: markdownPrefs() })
  prepareTurn(h)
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
  const bubble = h.texts()[0]
  assertBodyContains(bubble, [
    'hello',
    '\n\n---\n\n',
    '**bash**(`echo hi`)',
    '\n\n````text',
    'hi',
    '````',
  ])
  // Markdown footer is its own paragraph (blank line), not a soft break.
  assert.match(bubble, /\n\nctx .* · running · /u)
  assertFooter(bubble, { status: 'running' })
})

test('markdown multi-line bash command shows only the first line, with no ellipsis line or bash fence', async () => {
  const h = createMachineHarness({ agentStatus: 'running', prefs: markdownPrefs() })
  prepareTurn(h)
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'hello', time: 1000 }))
  h.emit(toolCall({
    callId: 'call-bash',
    name: 'bash',
    args: JSON.stringify({ command: 'echo first\necho second\necho third' }),
    time: 1100,
  }))
  h.emit(toolResult({ callId: 'call-bash', text: 'out', time: 1200 }))
  await h.advance(500)

  assert.equal(h.texts().length, 1)
  const bubble = h.texts()[0]
  // 默认 /show-tools 行数为 1：调用头只显示第一行（inline code）。
  assertBodyContains(bubble, ['hello', '\n\n---\n\n', '**bash**(`echo first`)', '\n\n````text', 'out', '````'])
  // 没有 `...` 行，没有 bash fence，调用头里也没有后面的命令行。
  assert.equal(bubble.split('\n').includes('...'), false)
  assert.equal(bubble.includes('````bash'), false)
  assert.equal(bubble.includes('echo second'), false)
  assertFooter(bubble, { status: 'running' })
})

test('markdown thinking is an italic header plus blockquote', async () => {
  const h = createMachineHarness({ agentStatus: 'running', prefs: markdownPrefs() })
  prepareTurn(h, 0)
  h.emit(assistantMessage({
    turn: 1,
    step: 1,
    time: 15000,
    content: [
      { type: 'reasoning', text: 'think' },
      { type: 'text', text: 'body' },
    ],
    stream: [
      ...reasoningStream([{ at: 1000, text: 'think' }]),
      ...textStream([{ at: 13500, text: 'body' }]),
    ],
  }))
  await h.advance(500)

  const bubble = h.texts()[0]
  assertBodyContains(bubble, ['_思考（共1行） · 12s_', '> think', '\n\n---\n\n', 'body'])
  assert.match(bubble, /\n\nctx .* · running · /u)
})

test('markdown C block has no call header and no thematic break', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    toolSettleDelayMs: 0,
    prefs: markdownPrefs(),
  })
  prepareTurn(h)
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'hello', time: 1000 }))
  h.emit(toolCall({
    callId: 'call-bash',
    name: 'bash',
    args: JSON.stringify({ command: 'echo hi' }),
    time: 1000,
  }))
  h.emit(toolResult({ callId: 'call-bash', text: 'hi', time: 1000 }))
  await h.settle()

  assert.equal(h.texts().length, 3)
  assert.match(h.texts()[2], /^\*\*\[工具结果\]\*\* bash\(callId: call-bash\)\n\n````text\nhi\n````/u)
})

test('markdown zero result lines keep a blank line before status', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    prefs: markdownPrefs({
      showToolsResult: { pattern: /.*/, maxResultLines: 0 },
    }),
  })
  prepareTurn(h)
  h.emit(toolCall({
    callId: 'call-bash',
    name: 'bash',
    args: JSON.stringify({ command: 'c' }),
    time: 1000,
  }))
  h.emit(toolResult({ callId: 'call-bash', text: 'out\n[exit code: 1]', time: 1100 }))
  await h.advance(500)

  const bubble = h.texts()[0]
  assertBodyContains(bubble, ['**bash**(`c`)', '\n\n', '`[exit code: 1]`'])
})

test('empty separator joins blocks with a blank line', async () => {
  const h = createMachineHarness({
    agentStatus: 'running',
    prefs: { ...defaultPrefs(), separator: '' },
  })
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"b"}', time: 1000 }))
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'a', time: 1000 }))
  h.status('idle')
  await h.settle()

  assert.equal(h.texts().length, 2)
  assert.match(h.texts()[0], /^\[bash\(callId: c1\)\] \(b\)\n\na\nctx .* · running · /u)
});
