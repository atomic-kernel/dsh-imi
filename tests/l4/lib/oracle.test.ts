// Offline lib tests: the user-side status oracle (status-flow §1.2).
//
// The oracle reads bubbles through the `texts` accessor (the harness feeds it
// the bubble log); these tests simulate that with a local recorder.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  AUTO_WAKE,
  COMMAND_FAIL_TEXT,
  D_IDLE,
  DISCARD_TEXT,
  FOLLOWUP_OK,
  STEER_OK,
  CORE_ERROR_TEXT,
  WARN_TEXT,
  createUserStatusOracle,
} from './index.js'

const IDLE_BUBBLE = '正文\nctx 13k/64k (20%) · idle · 12 tps · ttft 0.8s'
const RUNNING_BUBBLE = '正文\nctx 13k/64k (20%) · running · 12 tps · ttft 0.8s'
const K_BUBBLE = '[压缩] 压缩已结束，摘要：\n摘要内容' // realtime output, no footer

/** Oracle wired to a local bubble log: observe() records and classifies. */
function oracleWith(...initial: string[]) {
  const seen: string[] = [...initial]
  const oracle = createUserStatusOracle({ texts: () => seen })
  const observe = (text: string) => {
    seen.push(text)
    oracle.observe(text)
  }
  return { oracle, seen, observe }
}

test('a user run: say opens a cell, the idle marker closes it', () => {
  const { oracle, observe } = oracleWith()
  oracle.openUserCell()
  assert.equal(oracle.count, 1)
  assert.equal(oracle.status, 'running')

  observe(IDLE_BUBBLE)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.status, 'idle')
  assert.equal(oracle.clamped, 0)
})

test('auto-wake opens a cell; steer-ok and D close cells', () => {
  const { oracle, observe } = oracleWith()
  observe(AUTO_WAKE)
  assert.equal(oracle.count, 1)
  assert.equal(oracle.status, 'running')

  observe(STEER_OK)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.status, 'running') // scan finds the steer-ok bubble

  observe(AUTO_WAKE)
  observe(D_IDLE)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.status, 'idle')
})

test('queued followup success ([排队消息]) is a terminal: opens nothing, closes one cell, reads as running', () => {
  const { oracle, observe } = oracleWith()
  oracle.openUserCell() // wake anchor
  oracle.openUserCell() // /pending queued followup
  observe(FOLLOWUP_OK)
  assert.equal(oracle.count, 1) // 只关排队消息自己的格；锚点格留给 idle 标记
  assert.equal(oracle.status, 'running')
  observe(D_IDLE)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.clamped, 0)
  assert.equal(oracle.status, 'idle')
})

test('INFO closes one cell per prompt; the run opener cell waits for the idle marker', () => {
  const { oracle, observe } = oracleWith()
  oracle.openUserCell() // wake anchor
  oracle.openUserCell() // queued steer 1
  oracle.openUserCell() // queued steer 2

  // /esc 中断 turn 不单独回执（input-turn-control §4.2）：下一条就是丢失提示。
  observe(DISCARD_TEXT) // one prompt per discarded message
  assert.equal(oracle.count, 2)
  assert.equal(oracle.unreliable, false)
  assert.equal(oracle.status, 'running')

  observe(DISCARD_TEXT)
  assert.equal(oracle.count, 1) // the anchor cell waits for the idle marker
  assert.equal(oracle.status, 'running')

  observe(D_IDLE)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.clamped, 0)
  assert.equal(oracle.status, 'idle')

  // No run opener (e.g. the followup failed before any run started): INFO
  // means "as if never sent" and closes the cell.
  oracle.openUserCell()
  observe(DISCARD_TEXT)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.clamped, 0)
})

test('auto-wake run: INFO leaves the auto marker cell to the idle marker', () => {
  const { oracle, observe } = oracleWith()
  observe(AUTO_WAKE)
  oracle.openUserCell() // steer into the auto run
  observe(RUNNING_BUBBLE)
  observe(DISCARD_TEXT)
  assert.equal(oracle.count, 1)
  observe(D_IDLE)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.clamped, 0)
})

test('WARNING: no deduction, and the count is no longer trusted', () => {
  const { oracle, observe } = oracleWith(D_IDLE)
  oracle.openUserCell()
  observe(WARN_TEXT) // e.g. the wake anchor itself was discarded
  assert.equal(oracle.count, 1)
  assert.equal(oracle.unreliable, true)
  // The verdict falls back to the last status bubble instead of count > 0.
  assert.equal(oracle.status, 'idle')

  observe(D_IDLE) // the run's idle marker closes the anchor cell
  assert.equal(oracle.count, 0)
  assert.equal(oracle.clamped, 0)
})

test('command failures close one cell without clamping; core errors do not', () => {
  const { oracle, observe } = oracleWith()
  oracle.openUserCell()
  oracle.openUserCell()

  observe(CORE_ERROR_TEXT)
  assert.equal(oracle.count, 2)

  observe(COMMAND_FAIL_TEXT)
  assert.equal(oracle.count, 1)
  assert.equal(oracle.clamped, 0)

  // A pure command error (no message cell of its own) still closes one open
  // cell — the oracle cannot tell them apart — but never clamps, so `clamped`
  // stays a clean cross-window anomaly signal (status-flow §1.2: command
  // errors do not affect counting).
  observe(COMMAND_FAIL_TEXT)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.clamped, 0)
})

test('K compaction bubbles never open or close cells', () => {
  const { oracle, observe } = oracleWith()
  oracle.openUserCell()
  observe(K_BUBBLE)
  assert.equal(oracle.count, 1) // footerless K did not close the cell
  assert.equal(oracle.clamped, 0)

  observe(D_IDLE)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.clamped, 0)
})

test('closes with no open cell are recorded as clamped, never negative', () => {
  const { oracle, observe } = oracleWith()
  observe(D_IDLE)
  assert.equal(oracle.count, 0)
  assert.equal(oracle.clamped, 1)
})

test('status scan reads the last status bubble backwards', () => {
  const { oracle } = oracleWith(RUNNING_BUBBLE, D_IDLE, RUNNING_BUBBLE)
  assert.equal(oracle.status, 'running')
  assert.equal(oracle.snapshot().status, 'running')
  assert.deepEqual(Object.keys(oracle.snapshot()), ['count', 'clamped', 'unreliable', 'status'])
})
