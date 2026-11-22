import test from 'node:test'
import assert from 'node:assert/strict'
import {
  beginBatch, claim, clearSteer, createLedger, discard, endBatch, failAll, failClaimed,
  firstPendingId, hasPending, markVisible, noteBatchLoss, register, size,
} from '../src/output/delivery.mjs'
import { createHarness, settle } from './output-helpers.mjs'
import { DISCARD_TEXT, LOST_TEXT, STEER_OK_TEXT } from '../src/output/texts.mjs'

test('delivery ledger transitions pending -> claimed -> visible/removed', () => {
  const ledger = createLedger()
  assert.equal(register(ledger, 'm1', { claimed: false, steer: true }), true)
  assert.equal(register(ledger, 'm1', { claimed: false, steer: true }), false)
  assert.deepEqual(claim(ledger, 'm1'), { found: true, entry: { claimed: false, steer: true } })
  assert.equal(claim(ledger, 'nope').found, false)
  assert.equal(markVisible(ledger, 'm1'), true)
  assert.equal(size(ledger), 0)
  assert.equal(markVisible(ledger, 'm1'), false)
  assert.equal(discard(ledger, 'unknown'), false)
  assert.equal(firstPendingId(ledger), null)
  assert.equal(hasPending(ledger), false)
})

test('delivery failClaimed removes only claimed and failAll removes everything', () => {
  const ledger = createLedger()
  register(ledger, 'pending', { claimed: false, steer: false })
  register(ledger, 'claimed', { claimed: true, steer: false })
  assert.equal(failClaimed(ledger), true)
  assert.deepEqual([...ledger.entries.keys()], ['pending'])
  assert.equal(failClaimed(ledger), false)
  assert.equal(failAll(ledger), true)
  assert.equal(failAll(ledger), false)
  assert.equal(size(ledger), 0)
})

test('delivery batch marks loss and returns it once; clearSteer resets all', () => {
  const ledger = createLedger()
  register(ledger, 'm1', { claimed: false, steer: true })
  assert.equal(endBatch(ledger), undefined)
  beginBatch(ledger)
  noteBatchLoss(ledger)
  clearSteer(ledger)
  assert.equal(ledger.entries.get('m1').steer, false)
  assert.equal(endBatch(ledger), true)
  assert.equal(ledger.lossBatch, null)
})

test('claim sends STEER_OK only for non-anchor registered messages', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.noteDirectWake('m1')
  h.status('idle')
  h.status('running') // 用户唤醒：m1 成为 anchor，不发自动标记
  await h.settle()
  assert.equal(h.inspect().runAnchor, 'm1')
  h.claimed('m1')
  await h.settle()
  assert.ok(!h.sent.includes(STEER_OK_TEXT))
  h.machine.inputBegin('m2', {})
  h.claimed('m2')
  await h.settle()
  assert.ok(h.sent.includes(STEER_OK_TEXT))
})

test('claimed-but-invisible input becomes LOST_TEXT on assistant message', async () => {
  const h = createHarness({ agentStatus: 'running', agentInstall: true })
  h.machine.inputBegin('m1', {})
  h.claimed('m1')
  h.assistantMessage({ text: 'a' })
  await h.settle()
  assert.ok(h.sent.includes(LOST_TEXT))
  assert.equal(h.inspect().delivery.size, 0)
})

test('batch discards emit exactly one DISCARD_TEXT; unregistered ids are no-ops', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  h.discarded('unknown')
  h.machine.beginInputLossBatch()
  h.discarded('m1')
  h.discarded('m2')
  h.machine.endInputLossBatch()
  await h.settle()
  assert.equal(h.sent.filter(text => text === DISCARD_TEXT).length, 1)
  assert.equal(h.inspect().zero.user, undefined)
})

test('outside batch each discard sends one DISCARD_TEXT', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  h.discarded('m1')
  h.discarded('m2')
  await h.settle()
  assert.equal(h.sent.filter(text => text === DISCARD_TEXT).length, 2)
})

test('inputDeliveryFailed uses steer failure text only for steer registrations', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('steer', { steer: true })
  h.machine.inputBegin('follow', { steer: false })
  h.machine.inputDeliveryFailed('steer', '当前回合已结束')
  h.machine.inputDeliveryFailed('follow', '无输出点')
  h.machine.inputDeliveryFailed('unknown', 'x')
  await h.settle()
  assert.ok(h.sent.includes('[插话] 未送入：当前回合已结束'))
  assert.equal(h.sent.filter(text => text === LOST_TEXT).length, 1)
})

test('inputBegin duplicate id warns and keeps the old entry', async () => {
  const h = createHarness()
  h.machine.inputBegin('m1', { steer: true })
  h.machine.inputBegin('m1', { steer: false })
  assert.equal(h.inspect().delivery.size, 1)
  assert.ok(h.warnings.some(args => String(args[0]).includes('duplicate')))
})

test('directWake is consumed at flip, clearDirectWake only clears matching id', async () => {
  const h = createHarness({ agentStatus: 'idle' })
  h.machine.noteDirectWake('m1')
  h.machine.clearDirectWake('other')
  assert.equal(h.inspect().directWake, 'm1')
  h.status('running')
  assert.equal(h.inspect().directWake, null)
  assert.equal(h.inspect().runAnchor, 'm1')
  h.machine.inputDeliveryFailed('m1', 'x') // 条目不存在：no-op，且不清别的
  h.machine.noteDirectWake('m2')
  h.status('idle')
  assert.equal(h.inspect().directWake, null)
})
