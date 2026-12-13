// L4 black-box: target A, temporary zero interval, FIFO flush choices.
//
// The model side is scripted; the IM side is observed only through bubbles.

import test from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

import {
  FOOTER_RE,
  footerStatus,
  includes,
  isCompactionBubble,
  isIdleMarker,
  reasoning,
  startHarness,
  text,
  toolCall,
} from './lib/index.mjs'

test('an empty target A is skipped; the next non-empty A is flushed immediately', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 3 })
  try {
    await h.input('/show-thinking off')
    await h.bubbles.waitFor(includes('思考：off'))
    await h.input('/show-tools nomatch 1')
    await h.bubbles.waitFor(includes('工具调用过滤：/nomatch/'))

    h.model.chat(
      {
        parts: [
          reasoning('hidden-reasoning'),
          toolCall('bash', { command: 'printf hidden-tool', description: 'Hidden tool' }, { id: 'empty-target-1' }),
        ],
      },
      { parts: [text('visible-target')] },
    )

    const startedAt = Date.now()
    await h.say('go')
    const visible = await h.bubbles.waitFor(includes('visible-target'), { timeoutMs: 10_000 })
    assert.ok(Date.now() - startedAt < 2_500, 'target A should not wait for the 3s interval')
    assert.match(visible, FOOTER_RE)
    assert.equal(h.bubbles.has(includes('hidden-reasoning')), false)
    assert.equal(h.bubbles.has(includes('hidden-tool')), false)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.user.count, 0)
  } finally {
    await h.close()
  }
})

test('/output-interval 0 flushes the pending FIFO before its own reply', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 5 })
  try {
    h.model.chat(
      {
        parts: [
          text('target-before-interval'),
          toolCall('bash', { command: 'sleep 2; printf interval-result', description: 'Slow tool' }, { id: 'interval-1' }),
        ],
      },
      { parts: [text('tail-after-interval')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('target-before-interval'))
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(h.bubbles.has(includes('[bash(callId: interval-1)] (sleep 2; printf interval-result)')), false)

    await h.input('/output-interval 0')
    await h.bubbles.waitFor(includes('输出间隔：0s'), { timeoutMs: 10_000 })
    await h.bubbles.waitFor(includes('tail-after-interval'), { timeoutMs: 15_000 })

    const texts = h.bubbles.texts
    const callAt = texts.findIndex(value => value.includes('[bash(callId: interval-1)] (sleep 2; printf interval-result)'))
    const replyAt = texts.findIndex(value => value.includes('输出间隔：0s'))
    assert.notEqual(callAt, -1)
    assert.notEqual(replyAt, -1)
    assert.ok(callAt < replyAt, 'the flushed FIFO bubble is sent before the command reply')
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.user.count, 0)
  } finally {
    await h.close()
  }
})

test('a run with no visible blocks ends with D and no footer', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat({ parts: [] })
    await h.say('silent')

    const idle = await h.bubbles.waitFor(isIdleMarker)
    assert.equal(idle, '[状态变更] idle')
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.bubbles.count, 1)
    assert.equal(h.user.status, 'idle')
    assert.equal(h.user.count, 0)
  } finally {
    await h.close()
  }
})

test('approval start flushes pending FIFO and keeps the prompt outside the interval', { timeout: 90_000 }, async () => {
  const target = `${process.env.HOME}/.dsh-imi-l4-approval-${process.pid}-${Date.now()}.txt`
  const h = await startHarness({
    permissionPreset: 'workspace-write',
    toolSettleDelayMs: 0,
    outputIntervalSec: 2,
  })
  try {
    h.model.chat(
      {
        parts: [
          text('target-before-approval'),
          toolCall(
            'bash',
            {
              command: `printf approved > ${target} && printf approved-output`,
              description: 'Write approval marker outside workspace',
              sandbox_permissions: 'danger-full-access',
              justification: 'L4 approval temp-zero test',
            },
            { id: 'approval-temp-1' },
          ),
        ],
      },
      { parts: [text('approval-tail')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('target-before-approval'))
    const prompt = await h.bubbles.waitFor(includes('[审批] bash'), { timeoutMs: 10_000 })
    assert.equal(footerStatus(prompt), null)

    const texts = h.bubbles.texts
    const callAt = texts.findIndex(value => value.includes('[bash(callId: approval-temp-1)] (printf approved >'))
    const promptAt = texts.findIndex(value => value.includes('[审批] bash'))
    assert.notEqual(callAt, -1)
    assert.notEqual(promptAt, -1)
    assert.ok(callAt < promptAt, 'pending tool call is flushed before the interaction prompt')

    await h.input('允许')
    await h.bubbles.waitFor(includes('approval-tail'), { timeoutMs: 15_000 })
    assert.equal(h.bubbles.has(includes('approved-output')), true)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.user.count, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await rm(target, { force: true }).catch(() => {})
    await h.close()
  }
})

test('compaction starts at zero interval even when outputIntervalSec is large', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 10 })
  try {
    h.model.chat(text('before-compact'))
    await h.say('first')
    await h.bubbles.waitFor(includes('before-compact'))
    await h.bubbles.waitFor(isIdleMarker)
    const idleBefore = h.bubbles.countOf(isIdleMarker)

    h.model.compaction(text('COMPACTION-SUMMARY-VISIBLE'))
    const startedAt = Date.now()
    await h.input('/compact')
    const kStart = await h.bubbles.waitFor(isCompactionBubble, { timeoutMs: 5_000 })
    const summary = await h.bubbles.waitFor(includes('COMPACTION-SUMMARY-VISIBLE'), { timeoutMs: 5_000 })
    assert.ok(Date.now() - startedAt < 4_000, 'K blocks should not wait for the 10s interval')
    // K is realtime output: no footer, and it does not wait for the 10s interval.
    assert.equal(footerStatus(kStart), null)
    assert.equal(footerStatus(summary), null)
    assert.equal(h.bubbles.countOf(isCompactionBubble), 2)
    assert.equal(h.bubbles.countOf(isIdleMarker), idleBefore)
    assert.equal(h.user.count, 0)
  } finally {
    await h.close()
  }
})
