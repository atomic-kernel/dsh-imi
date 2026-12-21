// L4 black-box: output-flow through the frozen harness API only.
//
// The test scripts the model side (h.model.chat), submits user bubbles
// (h.say), and asserts on the recorded bubbles. No repository `src/` or DSH
// internals are imported.

import test from 'node:test'
import assert from 'node:assert/strict'

import { rm } from 'node:fs/promises'

import {
  startHarness,
  FOOTER_RE,
  isCompactionBubble,
  isIdleMarker,
  hasAll,
  hasToolResult,
  includes,
  text,
  toolCall,
} from './lib/index.js'

test('one input produces the assistant text and a footer', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat({
      parts: [text('你好，L4。')],
      usage: { inputTokens: 1, outputTokens: 1 },
    })

    await h.say('hello')
    const bubble = await h.bubbles.waitFor(includes('你好，L4。'))

    assert.match(bubble, FOOTER_RE)
    assert.equal(h.model.chatAt(0).messages.length >= 1, true)
    assert.equal(
      h.model.chatAt(0).messages.some(message =>
        message.role === 'user' && message.content?.some(block => block.text === 'hello')),
      true,
    )
  } finally {
    await h.close()
  }
})

test('a tool call and its result reach the next model request and final text', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      toolCall('bash', { command: 'printf tool-ok', description: 'Print tool output' }, { id: 'call-tool-1' }),
      { parts: [text('after-tool')], usage: { inputTokens: 2, outputTokens: 1 } },
    )

    await h.say('run the tool')
    const bubble = await h.bubbles.waitFor(includes('after-tool'))

    assert.equal(h.model.chats().length >= 2, true)
    assert.equal(hasToolResult(h.model.chatAt(1), { id: 'call-tool-1', text: 'tool-ok' }), true)
    // toolSettleDelayMs=0：调用先发出（旁边没有结果，标注 callId），结果随后作为 C 到达。
    assert.equal(h.bubbles.has(hasAll('[bash(callId: call-tool-1)]', 'printf tool-ok')), true)
    assert.equal(h.bubbles.has(hasAll('[工具结果] bash(callId: call-tool-1)', 'tool-ok')), true)
    assert.match(bubble, FOOTER_RE)
  } finally {
    await h.close()
  }
})

test('manual /compact emits K_start and K_end without disturbing the count', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('first run'))

    await h.say('hello')
    await h.bubbles.waitFor(isIdleMarker)
    const idleAfterRun = h.bubbles.countOf(isIdleMarker)
    assert.equal(idleAfterRun, 1)

    // The summary body keeps up to 3 lines by default (commands-and-config §5);
    // the scripted summary is one line, so it shows in full.
    h.model.compaction(text('我的压缩摘要'))
    await h.input('/compact')

    await h.bubbles.waitFor(isCompactionBubble)
    await h.bubbles.waitFor(includes('我的压缩摘要'))

    // K bubbles are NOT idle markers and never close cells (status-flow §1.2);
    // the count and the idle-marker tally stay at their run values.
    assert.equal(h.bubbles.countOf(isCompactionBubble), 2) // K_start + K_end
    assert.equal(h.bubbles.countOf(isIdleMarker), idleAfterRun)
    assert.equal(h.user.count, 0)
    assert.equal(h.user.clamped, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})

test('outputIntervalSec>0: target A flushes at once, B waits for the interval, the tail folds into the idle flush', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 2 })
  try {
    // Step 1: text + a slow tool (sleep 2.5s) keeps the run alive past the 2s
    // interval; with toolSettleDelayMs=0 the call becomes B and the late
    // result becomes C. Three flush types should show up (output-flow §3):
    //   1) the target A flushes immediately (temporary zero-interval from the
    //      user message + turn/start), carrying `alpha`, running footer;
    //   2) B waits for the interval timer, `[bash] (sleep 2.5)`, running footer;
    //   3) C + step-2's `beta` fold into the idle flush, one idle footer.
    h.model.chat(
      {
        parts: [text('alpha'), toolCall('bash', { command: 'sleep 2.5', description: 'Slow tool' }, { id: 'call-slow' })],
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      { parts: [text('beta')], usage: { inputTokens: 2, outputTokens: 1 } },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('beta'), { timeoutMs: 20_000 })
    assert.equal(h.user.status, 'idle')

    assert.equal(h.bubbles.count, 3)
    const [targetA, intervalB, idleFlush] = h.bubbles.texts
    assert.match(targetA, /alpha/u)
    assert.match(targetA, FOOTER_RE)
    assert.equal(footerOf(targetA), 'running')
    assert.equal(targetA.includes('[bash]'), false) // target A went out alone

    assert.match(intervalB, /\[bash\(callId: call-slow\)\] \(sleep 2\.5\)/u)
    assert.equal(footerOf(intervalB), 'running')

    assert.match(idleFlush, /\[工具结果\] bash/u)
    assert.match(idleFlush, /beta/u)
    assert.equal(footerOf(idleFlush), 'idle')
    assert.equal(h.user.count, 0)
  } finally {
    await h.close()
  }

  function footerOf(text: string) {
    const match = / · (running|idle) · /.exec(text)
    return match?.[1]
  }
})

test('workspace-write bash approval blocks the run until the user allows', { timeout: 90_000 }, async () => {
  const outerHome = process.env.HOME
  const target = `${outerHome}/.dsh-imi-l4-approval-${process.pid}.txt`
  const h = await startHarness({ permissionPreset: 'workspace-write', toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      toolCall('bash', {
        command: `printf approved > ${target} && printf approved`,
        description: 'Write approval marker outside workspace',
        sandbox_permissions: 'danger-full-access',
        justification: 'Need to write an approval marker outside the workspace',
      }, { id: 'call-approval-1' }),
      { parts: [text('approval-done')], usage: { inputTokens: 2, outputTokens: 1 } },
    )

    await h.say('write outside the workspace')
    await h.bubbles.waitFor(includes('[审批] bash'))
    assert.equal(h.model.chats().length, 1)

    await h.input('允许')
    const bubble = await h.bubbles.waitFor(includes('approval-done'))

    assert.equal(hasToolResult(h.model.chatAt(1), { id: 'call-approval-1', text: 'approved' }), true)
    assert.match(bubble, FOOTER_RE)
  } finally {
    await rm(target, { force: true }).catch(() => {})
    await h.close()
  }
})
