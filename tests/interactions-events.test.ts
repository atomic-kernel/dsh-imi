// M4：交互事件化（flow §6）的等价性验证——Sent 事件驱动的 fail-closed 与
// 「答案与 Sent 以入队序定先后」。用 interactions-helpers 的 fake machine
// （sendRealtimeSeq + Sent 事件回发 sink 已接线）驱动。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createInteractions } from '../dist/src/interactions/index.js'
import { createHarness, deferred, flush } from './interactions-helpers.js'

const APPROVAL_A = '[审批] a\n原因：无\n回复：允许 / 拒绝；/esc 拒绝'

// ---------------------------------------------------------------- 入队序（flow §6）

test('答案先入队（dispatch 先于 Sent）→ 答案生效，晚到 Sent(false) 忽略', async () => {
  const h = createHarness()
  const pending = deferred()
  h.machine.sendPlan.push(pending)
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()

  // inbound 事件先被 dispatch（答案先到）：settled，host 已结算。
  assert.equal(await h.interactions.handleInput('允许'), true)
  assert.equal(await p, 'allowed-once')

  // Sent 事件晚到且 false：entry 已结算 → 忽略，不再 fail-closed。
  pending.resolve(false)
  await flush()
  assert.equal(h.machine.endLog.length, 1) // 只有答案结算那次 end
  assert.equal(h.interactions.isActive(), false)
  assert.equal(h.machine.sentEvents.filter(event => event.ok === false).length, 1)
})

test('Sent(false) 先入队（先于答案 dispatch）→ fail-closed，随后答案走普通输入', async () => {
  const h = createHarness()
  const pending = deferred()
  h.machine.sendPlan.push(pending)
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()

  // Sent 事件先到：fail-closed（cancelled）。
  pending.resolve(false)
  await flush()
  assert.equal(await p, 'cancelled')
  assert.equal(h.interactions.isActive(), false)

  // 随后的答案：isActive false → 不消费，返回 false（变普通输入分流）。
  assert.equal(await h.interactions.handleInput('允许'), false)
})

test('Sent(true) 先入队 → 正常等待答案，不 fail-closed', async () => {
  const h = createHarness()
  const pending = deferred()
  h.machine.sendPlan.push(pending)
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()

  pending.resolve(true)
  await flush()
  assert.equal(h.interactions.isActive(), true) // 等答案中
  assert.equal(await h.interactions.handleInput('允许'), true)
  assert.equal(await p, 'allowed-once')
})

// ---------------------------------------------------------------- 台账语义

test('普通输出的 Sent 事件（无人等待）被忽略：答案/终止确认不入台账', async () => {
  const h = createHarness()
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()
  const firstSeq = h.machine.sentEvents[0].seq

  // 终止确认（/esc 确认气泡）投递不记台账：其 Sent 事件命中不了 fail-closed。
  await h.interactions.handleInput('/esc')
  assert.equal(await p, 'rejected')
  await flush()
  // 两条 Sent 事件都到了（初始提示 + 确认），均未触发 fail-closed。
  assert.equal(h.machine.sentEvents.length, 2)
  assert.equal(h.machine.sentEvents[1].seq, firstSeq + 1)
  assert.equal(h.interactions.isActive(), false)
})

test('一个 entry 多次投递（无效回复→重发提示）：两条 Sent 均命中同一 entry', async () => {
  const h = createHarness()
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()

  await h.interactions.handleInput('允许。') // 无效：投递 INVALID + 重发提示（两个 seq）
  await flush()
  assert.equal(h.machine.sendTexts.length, 3)
  assert.equal(h.interactions.isActive(), true) // 两条都 ok：继续等答案

  const h2 = createHarness() // 对照：重发提示失败 → fail-closed
  const q = h2.approval({ agent: {}, toolName: 'a' })
  await flush()
  h2.machine.sendPlan.push(false, false) // 无效气泡 + 重发提示都失败
  await h2.interactions.handleInput('允许。')
  await flush()
  assert.equal(await q, 'cancelled')
  void p
})

test('seq=0（machine closed / 投递抛错）→ 同步 fail-closed 不悬挂', async () => {
  const h = createHarness()
  h.machine.sendRealtimeSeq = () => { throw new Error('machine closed') }
  const p = h.approval({ agent: {}, toolName: 'a' })
  assert.equal(await p, 'cancelled')
  assert.equal(h.machine.startLog.length, 1) // token 已开
  assert.equal(h.machine.endLog.length, 1) // fail-closed 已 end
})

// ---------------------------------------------------------------- reset/晚到

test('reset 后晚到 Sent 事件：台账已清，无动作', async () => {
  const h = createHarness()
  const pending = deferred()
  h.machine.sendPlan.push(pending)
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()

  h.interactions.reset()
  assert.equal(await p, 'cancelled')
  pending.resolve(false)
  await flush()
  assert.equal(h.interactions.isActive(), false)
  assert.equal(h.machine.sendTexts.length, 1) // 无新气泡
})

// ---------------------------------------------------------------- onSent 接缝

test('onSent 对未知 seq / 重复消费幂等：删除后再到同 seq 无动作', async () => {
  const h = createHarness()
  const p = h.approval({ agent: {}, toolName: 'a' })
  await flush()
  const seq = h.machine.sentEvents[0].seq

  // 消费过的 seq 再手动投一次：无台账命中，无异常。
  h.interactions.onSent(seq, false)
  assert.equal(h.interactions.isActive(), true)
  h.interactions.onSent(999, false)
  assert.equal(h.interactions.isActive(), true)

  await h.interactions.handleInput('允许')
  assert.equal(await p, 'allowed-once')
})

// ---------------------------------------------------------------- 事件序断言

test('初始提示的 Sent 事件到达序：投递即 seq 递增，完成回发按 settle 顺序', async () => {
  const h = createHarness()
  const p1 = h.approval({ agent: {}, toolName: 'a' })
  await flush()
  const p2 = h.approval({ agent: {}, toolName: 'b' })
  await flush()
  await flush()

  // 队列 FIFO：第二项要等第一项 settle 后才提升（pump 唯一提升器）。
  assert.deepEqual(h.machine.sentEvents.map(e => e.seq), [1])
  await h.interactions.handleInput('拒绝')
  assert.equal(await p1, 'rejected')
  await flush()
  await flush()
  assert.equal(h.machine.sendTexts[0], APPROVAL_A)
  assert.equal(h.machine.sendTexts[1], '[审批] b\n原因：无\n回复：允许 / 拒绝；/esc 拒绝')
  // seq1=提示1；seq2=提示2（'拒绝'无确认气泡，无第三条投递）。
  assert.deepEqual(h.machine.sentEvents.map(e => e.seq), [1, 2])
  await h.interactions.handleInput('拒绝')
  assert.equal(await p2, 'rejected')
})
