// Offline lib tests: bubble predicates against the frozen contract texts.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  AUTO_WAKE,
  D_IDLE,
  DISCARD_TEXT,
  FOLLOWUP_OK,
  SEND_FAIL_TEXT,
  STEER_OK,
  WARN_TEXT,
  exact,
  footerStatus,
  hasAll,
  includes,
  isAutoWake,
  isCompactionBubble,
  isFooter,
  isIdleMarker,
  isRunningBubble,
  isSuccessBubble,
  matches,
  startsWith,
} from './predicates.js'

const RUNNING_FOOTER = 'ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s'
const IDLE_FOOTER = 'ctx --/-- (--%) · idle · -- tps · ttft --'
const BUBBLE_WITH_IDLE_FOOTER = `正文内容
${IDLE_FOOTER}`
const BUBBLE_WITH_RUNNING_FOOTER = `思考内容
${RUNNING_FOOTER}`

test('footerStatus finds the footer line anywhere (usually last)', () => {
  assert.equal(footerStatus(RUNNING_FOOTER), 'running')
  assert.equal(footerStatus(BUBBLE_WITH_IDLE_FOOTER), 'idle')
  assert.equal(footerStatus(BUBBLE_WITH_RUNNING_FOOTER), 'running')
  assert.equal(footerStatus('[状态变更] idle'), null)
  assert.equal(footerStatus(null), null) // non-string input is tolerated
})

test('isIdleMarker: D or an idle-footer bubble; running footers are not', () => {
  assert.equal(isIdleMarker(D_IDLE), true)
  assert.equal(isIdleMarker(BUBBLE_WITH_IDLE_FOOTER), true)
  assert.equal(isIdleMarker(BUBBLE_WITH_RUNNING_FOOTER), false)
  assert.equal(isIdleMarker(AUTO_WAKE), false)
})

test('K compaction bubbles are footerless realtime output: not status bubbles, not idle markers', () => {
  const kStart = '[压缩] 已开始压缩。'
  const kEnd = '[压缩] 压缩已结束，摘要：\n摘要内容'
  const kAbort = '[压缩] 压缩已中止。'
  for (const bubble of [kStart, kEnd, kAbort]) {
    assert.equal(isCompactionBubble(bubble), true)
    assert.equal(footerStatus(bubble), null)
    assert.equal(isIdleMarker(bubble), false)
    assert.equal(isRunningBubble(bubble), false)
  }
  assert.equal(isCompactionBubble(BUBBLE_WITH_IDLE_FOOTER), false)
})

test('running bubbles: footer running, auto-wake marker, success bubbles (steer / queued followup)', () => {
  assert.equal(isRunningBubble(BUBBLE_WITH_RUNNING_FOOTER), true)
  assert.equal(isRunningBubble(AUTO_WAKE), true)
  assert.equal(isRunningBubble(STEER_OK), true)
  assert.equal(isRunningBubble(FOLLOWUP_OK), true)
  assert.equal(isRunningBubble(D_IDLE), false)
})

test('fixed marker texts and generic predicates', () => {
  assert.equal(isAutoWake(AUTO_WAKE), true)
  assert.equal(isSuccessBubble(STEER_OK), true)
  assert.equal(isSuccessBubble(FOLLOWUP_OK), true)
  assert.equal(isSuccessBubble(D_IDLE), false)
  assert.equal(isFooter(SEND_FAIL_TEXT), false)
  assert.equal(includes('发送失败')(SEND_FAIL_TEXT), true)
  assert.equal(startsWith('[INFO]')(DISCARD_TEXT), true)
  assert.equal(isFooter(WARN_TEXT), false)
  assert.equal(startsWith('[WARNING]')(WARN_TEXT), true)
  assert.equal(exact(D_IDLE)(D_IDLE), true)
  assert.equal(hasAll('[bash]', 'hi')('[bash] (echo hi)\nhi'), true)
  assert.equal(matches(/^\[状态变更\]/)(AUTO_WAKE), true)
})
