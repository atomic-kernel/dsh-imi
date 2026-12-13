import test from 'node:test'
import assert from 'node:assert/strict'
import {
  claim, clearSteer, createLedger, discard, failAll, failClaimed,
  firstPendingId, hasPending, markVisible, register, size,
} from '../dist/output/delivery.js'
import { createHarness, settle } from './output-helpers.mjs'
import { DISCARD_TEXT, IDLE_TEXT, STEER_OK_TEXT, WARN_TEXT } from '../dist/output/texts.js'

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
  assert.equal(failAll(ledger), 1)
  assert.equal(failAll(ledger), 0)
  assert.equal(size(ledger), 0)
})

test('clearSteer resets every steer flag', () => {
  const ledger = createLedger()
  register(ledger, 'm1', { claimed: false, steer: true })
  clearSteer(ledger)
  assert.equal(ledger.entries.get('m1').steer, false)
})

test('claim sends STEER_OK only for non-anchor registered messages', async () => {
  const h = createHarness({ agentStatus: 'idle' })
  h.machine.inputBegin('m1', {})
  h.machine.noteDirectWake('m1')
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

test('claimed-but-invisible input becomes WARN_TEXT on assistant message', async () => {
  const h = createHarness({ agentStatus: 'running', agentInstall: true })
  h.machine.inputBegin('m1', {})
  h.claimed('m1')
  h.assistantMessage({ text: 'a' })
  await h.settle()
  assert.ok(h.sent.includes(WARN_TEXT))
  assert.equal(h.inspect().delivery.size, 0)
})

test('each discarded message sends its own DISCARD_TEXT; unregistered ids are no-ops', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  h.discarded('unknown')
  h.discarded('m1')
  h.discarded('m2')
  await h.settle()
  assert.deepEqual(h.sent, [DISCARD_TEXT, DISCARD_TEXT])
  assert.equal(h.inspect().zero.user, undefined)
})

test('reset sends one DISCARD_TEXT per outstanding message', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  h.machine.resetOutputState()
  await h.settle()
  assert.deepEqual(h.sent, [DISCARD_TEXT, DISCARD_TEXT])
  assert.equal(h.inspect().delivery.size, 0)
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
  // followup 投递失败：消息没被接受、没有 run 起来 → INFO（当作没发送）。
  assert.equal(h.sent.filter(text => text === DISCARD_TEXT).length, 1)
})

test('discarding the wake anchor sends WARN_TEXT instead of DISCARD_TEXT; the idle marker still follows', async () => {
  // run 已翻转、首个 step 还没领取锚点的窄窗口：锚点被丢弃后，该 run 的 idle 标记
  // 还会再关一次格——扣格会破坏用户侧计数，所以不发 INFO。
  const h = createHarness({ agentStatus: 'idle' })
  h.machine.inputBegin('m1', {})
  h.machine.noteDirectWake('m1')
  h.status('running')
  assert.equal(h.inspect().runAnchor, 'm1')
  h.discarded('m1')
  await h.settle()
  assert.deepEqual(h.sent, [WARN_TEXT])

  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [WARN_TEXT, IDLE_TEXT])
})

test('discarding the anchor and a queued steer sends WARN then DISCARD, one prompt per message', async () => {
  const h = createHarness({ agentStatus: 'idle' })
  h.machine.inputBegin('m1', {})
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.machine.inputBegin('m2', {})
  h.discarded('m1')
  h.discarded('m2')
  await h.settle()
  assert.deepEqual(h.sent, [WARN_TEXT, DISCARD_TEXT])

  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [WARN_TEXT, DISCARD_TEXT, IDLE_TEXT])
})

test('runAnchor is cleared at idle: a later discard is INFO again', async () => {
  const h = createHarness({ agentStatus: 'idle' })
  h.machine.inputBegin('m1', {})
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.discarded('m1')
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [WARN_TEXT, IDLE_TEXT])

  h.machine.inputBegin('m2', {})
  h.discarded('m2')
  await h.settle()
  assert.equal(h.sent.at(-1), DISCARD_TEXT)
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
