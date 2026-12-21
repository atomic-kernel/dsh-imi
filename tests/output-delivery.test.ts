import test from 'node:test'
import assert from 'node:assert/strict'
import {
  claim, clearSteer, createLedger, discard, failAll, failClaimed,
  firstPendingId, hasPending, markVisible, pendingList, register, size,
} from '../dist/src/output/delivery.js'
import { createHarness, settle } from './output-helpers.js'
import { DISCARD_TEXT, FOLLOWUP_OK_TEXT, IDLE_TEXT, STEER_OK_TEXT, WARN_TEXT } from '../dist/src/output/texts.js'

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
  assert.equal(ledger.entries.get('m1')!.steer, false) // setup：上一行已登记 m1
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
  h.machine.inputBegin('m2', { steer: true })
  h.claimed('m2')
  await h.settle()
  assert.ok(h.sent.includes(STEER_OK_TEXT))
  // 非排队的 followup（steer 缺省）被非锚点 claim：成功气泡按来源选，仍是 [插话]（input-turn-control §3.3）。
  h.machine.inputBegin('m3', {})
  h.claimed('m3')
  await h.settle()
  assert.deepEqual(h.sent.filter(text => text === STEER_OK_TEXT || text === FOLLOWUP_OK_TEXT), [STEER_OK_TEXT, STEER_OK_TEXT])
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

// ---------------------------------------------------------------- /pending（impl pending-command §2.3/§2.4）

test('pendingList(ledger): unclaimed queued marks in number order; claimed and ordinary entries excluded', () => {
  const ledger = createLedger()
  register(ledger, 'a', { claimed: false, steer: false, pending: { no: 0, text: 'A', images: [], files: [] } })
  register(ledger, 'b', { claimed: false, steer: false, pending: { no: 1, text: 'B', images: [], files: [] } })
  register(ledger, 'c', { claimed: false, steer: true })
  register(ledger, 'd', { claimed: true, steer: false, pending: { no: 2, text: 'C', images: [], files: [] } })
  assert.deepEqual(pendingList(ledger), [{ no: 0, text: 'A', images: [], files: [] }, { no: 1, text: 'B', images: [], files: [] }])
})

test('inputBegin(queued) registers a pending mark with a stable number; success text follows the pending mark', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('q0', { steer: false, queued: { text: 'A', images: [], files: [] } })
  h.machine.inputBegin('q1', { steer: false, queued: { text: 'B', images: [], files: [] } })
  h.machine.inputBegin('s', { steer: true })
  h.machine.inputBegin('w', { steer: false }) // 空闲唤醒 followup
  assert.deepEqual(h.machine.pendingList(), [{ no: 0, text: 'A', images: [], files: [] }, { no: 1, text: 'B', images: [], files: [] }])
  h.claimed('q0')
  h.claimed('s')
  h.claimed('w')
  await h.settle()
  assert.deepEqual(h.sent, [FOLLOWUP_OK_TEXT, STEER_OK_TEXT, STEER_OK_TEXT])
  // 已 claim 的条目不再列出；未 claim 的保留原编号
  assert.deepEqual(h.machine.pendingList(), [{ no: 1, text: 'B', images: [], files: [] }])
})

test('queued numbers survive discards (/esc) and idle; only reset restarts from 0', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('q0', { steer: false, queued: { text: 'A', images: [], files: [] } })
  h.machine.inputBegin('q1', { steer: false, queued: { text: 'B', images: [], files: [] } })
  h.discarded('q0') // /esc 清 inbox：宿主同步 emit discarded
  h.discarded('q1')
  await h.settle()
  assert.deepEqual(h.sent, [DISCARD_TEXT, DISCARD_TEXT])
  h.status('idle') // 自然耗尽/idle 不清零
  await h.settle()
  h.status('running')
  h.machine.inputBegin('q2', { steer: false, queued: { text: 'C', images: [], files: [] } })
  assert.deepEqual(h.machine.pendingList(), [{ no: 2, text: 'C', images: [], files: [] }])
  h.machine.resetOutputState() // 切换/主 agent 替换：编号随台账作废
  h.machine.inputBegin('q3', { steer: false, queued: { text: 'D', images: [], files: [] } })
  assert.deepEqual(h.machine.pendingList(), [{ no: 0, text: 'D', images: [], files: [] }])
})

test('removePending: success settles at once with one DISCARD; the late discarded is a no-op', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('q0', { steer: false, queued: { text: 'A', images: [], files: [] } })
  h.machine.inputBegin('q1', { steer: false, queued: { text: 'B', images: [], files: [] } })
  h.claimed('q0')
  await h.settle()
  const before = h.sent.length
  assert.equal(h.machine.removePending(1), true)
  assert.deepEqual(h.withdrawn, ['q1'])
  h.discarded('q1') // 宿主 inbox.remove 同步 emit，经队列晚到
  await h.settle()
  assert.deepEqual(h.sent.slice(before), [DISCARD_TEXT])
  assert.deepEqual(h.machine.pendingList(), [])
  assert.equal(h.inspect().delivery.size, 1) // q0 已 claim，等可见/丢失
})

test('removePending: not found / claimed / host refuses / host throws → false, ledger and output untouched', async () => {
  const refusing = createHarness({ agentStatus: 'running', withdraw: () => false })
  refusing.machine.inputBegin('q0', { steer: false, queued: { text: 'A', images: [], files: [] } })
  assert.equal(refusing.machine.removePending(7), false) // 编号不存在
  assert.equal(refusing.machine.removePending(0), false) // 宿主未撤回
  assert.equal(refusing.inspect().delivery.size, 1)
  assert.deepEqual(refusing.sent, [])

  const throwing = createHarness({ agentStatus: 'running', withdraw: () => { throw new Error('inbox down') } })
  throwing.machine.inputBegin('q0', { steer: false, queued: { text: 'A', images: [], files: [] } })
  assert.equal(throwing.machine.removePending(0), false)
  assert.equal(throwing.inspect().delivery.size, 1)
  assert.deepEqual(throwing.sent, [])
  assert.ok(throwing.warnings.some(args => String(args[0]).includes('withdraw failed')))

  const claimed = createHarness({ agentStatus: 'running' })
  claimed.machine.inputBegin('q0', { steer: false, queued: { text: 'A', images: [], files: [] } })
  claimed.claimed('q0')
  await claimed.settle()
  assert.equal(claimed.machine.removePending(0), false) // 已 claim：留给成功气泡路径
  assert.deepEqual(claimed.sent, [FOLLOWUP_OK_TEXT])
  assert.deepEqual(claimed.withdrawn, [])
})

test('removePending on a queued wake anchor warns instead of discarding (anomalous path)', async () => {
  // running → idle 时宿主未撤回（异常路径），排队条目留到下一次自动唤醒成为锚点。
  let allow = false
  const h = createHarness({ agentStatus: 'running', withdraw: () => allow })
  h.machine.inputBegin('q0', { steer: false, queued: { text: 'A', images: [], files: [] } })
  h.status('idle')
  await h.settle()
  assert.equal(h.inspect().delivery.size, 1)
  h.status('running') // direct 为空：firstPendingId → q0 是锚点
  assert.equal(h.inspect().runAnchor, 'q0')
  allow = true
  assert.equal(h.machine.removePending(0), true)
  await h.settle()
  assert.equal(h.sent.at(-1), WARN_TEXT) // 锚点被撤回：不扣，格留给 idle 标记
  assert.equal(h.inspect().delivery.size, 0)
})

test('removePending settles the user reason when the removed entry was the last waiting input', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('s', { steer: true }) // 普通插话：开用户输入原因
  h.machine.inputBegin('q0', { steer: false, queued: { text: 'X', images: [], files: [] } }) // 排队：不开原因，但计入等待中的输入
  h.userMessage({ id: 's' }) // s 可见：条目删除，hasVisible = true；q0 仍在台账 → 原因保留
  assert.notEqual(h.inspect().zero.user, undefined)
  h.turnEnd(1, { kind: 'completed' }) // hasVisible = false；q0 未 claim → 原因仍保留（output-flow §3.2.2.2）
  assert.notEqual(h.inspect().zero.user, undefined)
  assert.equal(h.machine.removePending(0), true) // 最后一条等待输入被移除 → 原因立即结束
  await h.settle()
  assert.equal(h.inspect().zero.user, undefined)
  assert.deepEqual(h.sent, [DISCARD_TEXT])
})
