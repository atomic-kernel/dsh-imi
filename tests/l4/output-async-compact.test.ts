// L4 black-box: async N blocks and compaction K blocks.
//
// The test controls the model side and observes logical bubbles only.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  COMPACT_END_PREFIX,
  COMPACT_START_PREFIX,
  FOOTER_RE,
  footerStatus,
  includes,
  isAutoWake,
  isCompactionBubble,
  isIdleMarker,
  startsWith,
  startHarness,
  text,
  toolCall,
} from './lib/index.js'

test('a finished background job emits exactly one auto-wake marker and a <=20-line N before the next idle', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      toolCall(
        'bash',
        {
          command: 'for i in $(seq 1 30); do echo line-$i; done; sleep 0.5',
          description: 'Background many lines',
          timeoutMs: 100,
        },
        { id: 'bg-many' },
      ),
      { parts: [text('run1-ack')] },
      { parts: [text('run2-done')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(t => t.includes('moved to background job'))
    await h.bubbles.waitFor(includes('run1-ack'))
    await h.bubbles.waitFor(isAutoWake, { timeoutMs: 20_000 })
    const nBubble = await h.bubbles.waitFor(includes('[任务]'), { timeoutMs: 20_000 })
    await h.bubbles.waitFor(includes('run2-done'), { timeoutMs: 20_000 })
    await h.wait(() => h.bubbles.countOf(isIdleMarker) === 2, { timeoutMs: 20_000 })

    assert.equal(h.bubbles.countOf(isAutoWake), 1)
    assert.equal(footerStatus(h.bubbles.find(isAutoWake)), null)
    assert.match(nBubble, FOOTER_RE)
    assert.equal(footerStatus(nBubble), 'running')

    const texts = h.bubbles.texts
    const firstIdle = texts.findIndex(value => isIdleMarker(value))
    const autoWakeAt = texts.findIndex(value => isAutoWake(value))
    const nAt = texts.findIndex(value => value.includes('[任务]'))
    const secondIdle = texts.findIndex((value, index) => index > autoWakeAt && isIdleMarker(value))
    assert.ok(firstIdle !== -1 && autoWakeAt !== -1 && nAt !== -1 && secondIdle !== -1)
    assert.ok(firstIdle < autoWakeAt, 'run 1 idle precedes the auto-wake marker')
    assert.ok(autoWakeAt < nAt, 'auto-wake marker precedes the job N block')
    assert.ok(nAt < secondIdle, 'job N precedes run 2 idle')

    const lines = nBubble.split('\n')
    const lineCount = lines.filter(line => line.startsWith('line-')).length
    assert.ok(lineCount > 0 && lineCount <= 20, `expected <=20 job lines, got ${lineCount}`)
    assert.equal(lines.some(line => line === '...'), true, 'the N block should be truncated with ...')
    assert.equal(h.user.count, 0)
    assert.equal(h.user.clamped, 0)
  } finally {
    await h.close()
  }
})

const FIVE_LINES = 'L-1\nL-2\nL-3\nL-4\nL-5'
const RECEIPT_PREFIX = 'Compacted' // host `/compact` result text

/**
 * Fresh session → one run → one manual compaction with the given summary line
 * limit (undefined = default). A fresh session per case: a second compaction of
 * an already-compacted short history fails in the host ("could not produce a
 * useful summary").
 * @returns {{ h, kStart, kEnd, kCount }} the K bubbles of that compaction.
 */
async function compactionWithSummaryLimit(limit: number | undefined, summary: string) {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(text('first-run'))
    await h.say('first')
    await h.bubbles.waitFor(isIdleMarker)
    if (limit !== undefined) {
      await h.input(`/show-compact-summary ${limit}`)
      await h.bubbles.waitFor(includes(`压缩摘要：最多 ${limit} 行。`))
    }
    const idleMarkers = h.bubbles.countOf(isIdleMarker)

    h.model.compaction(text(summary))
    const kBefore = h.bubbles.countOf(isCompactionBubble)
    await h.input('/compact')
    await h.bubbles.waitFor(startsWith(RECEIPT_PREFIX), { timeoutMs: 5_000 })
    const k = h.bubbles.filter(isCompactionBubble).slice(kBefore)
    return { h, kStart: k[0], kEnd: k[1], kCount: k.length, idleMarkers }
  } catch (error) {
    await h.close()
    throw error
  }
}

const summaryPart = (kEnd: string) => kEnd.slice(kEnd.indexOf('，摘要：'))

test('default 3 lines: manual compaction shows K_start and K_end with a truncated summary, neither is an idle marker', { timeout: 90_000 }, async () => {
  const { h, kStart, kEnd, kCount, idleMarkers } = await compactionWithSummaryLimit(undefined, FIVE_LINES)
  try {
    // K is realtime output: no footer, so it is neither a status bubble nor an idle marker.
    assert.equal(kCount, 2) // K_start + K_end
    assert.ok(kStart.startsWith(COMPACT_START_PREFIX))
    assert.ok(kEnd.startsWith(COMPACT_END_PREFIX))
    assert.equal(summaryPart(kEnd), `，摘要：\nL-1\nL-2\nL-3\n...`)
    assert.equal(footerStatus(kStart), null)
    assert.equal(footerStatus(kEnd), null)
    assert.equal(h.bubbles.countOf(isIdleMarker), idleMarkers)
    assert.equal(h.user.count, 0)
    assert.equal(h.user.clamped, 0)
  } finally {
    await h.close()
  }
})

test('/show-compact-summary sets the summary line limit: 0 header only, -1 unlimited', { timeout: 120_000 }, async () => {
  const headerOnly = await compactionWithSummaryLimit(0, FIVE_LINES)
  try {
    assert.ok(headerOnly.kEnd.startsWith(COMPACT_END_PREFIX))
    assert.equal(headerOnly.kEnd.includes('摘要：'), false)
  } finally {
    await headerOnly.h.close()
  }

  const unlimited = await compactionWithSummaryLimit(-1, FIVE_LINES)
  try {
    assert.equal(summaryPart(unlimited.kEnd), `，摘要：\n${FIVE_LINES}`)
  } finally {
    await unlimited.h.close()
  }
})

test('a background job N is a complete block, not an idle marker; the second run still closes with its own idle marker', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      toolCall(
        'bash',
        {
          command: 'sleep 0.4; printf job-short',
          description: 'Background short job',
          timeoutMs: 80,
        },
        { id: 'bg-short' },
      ),
      { parts: [text('ack-short')] },
      { parts: [text('job-wake-done')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('ack-short'))
    await h.bubbles.waitFor(isAutoWake, { timeoutMs: 20_000 })
    const n = await h.bubbles.waitFor(includes('[任务]'), { timeoutMs: 20_000 })
    await h.bubbles.waitFor(includes('job-wake-done'), { timeoutMs: 20_000 })
    await h.wait(() => h.bubbles.countOf(isIdleMarker) === 2, { timeoutMs: 20_000 })

    assert.equal(isIdleMarker(n), false)
    assert.match(n, FOOTER_RE)
    assert.equal(h.bubbles.countOf(isAutoWake), 1)
    assert.equal(h.user.count, 0)
    assert.equal(h.user.status, 'idle')
  } finally {
    await h.close()
  }
})
