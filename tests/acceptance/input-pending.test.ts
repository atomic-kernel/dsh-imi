// L2 acceptance: /pending（排队、列表、撤回、门禁）through real input + output machine + session
// controller（impl pending-command §5.2；对照 status-flow §7「排队消息」条）。
// fake agents.turnBoundaryOf 按 session events 计算投影（acceptance-host.ts）：
// turn/start 置 openTurnStartSeq、turn/end 置 null——finishTurn(idle:false) 即「turn 间隙」。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.js'
import type { FakeAgent, WindowHost } from '../helpers/acceptance-host.js'
import { assistantMessage, textStream } from '../helpers/acceptance-events.js'
import {
  DISCARD_TEXT,
  FOLLOWUP_OK_TEXT,
  IDLE_TEXT,
  PENDING_NOT_RUNNING_TEXT,
  PENDING_USAGE_TEXT,
  STEER_OK_TEXT,
  TURN_ABORTED_TEXT,
  WARN_TEXT,
  pendingNotFoundText,
} from '../helpers/golden-texts.js'
import { textOf } from '../input-helpers.js'

const queuedTexts = (agent: FakeAgent): string[] => agent.inbox.nextTurn.map(message => textOf(message.content))

/** 跑完当前 turn：claim（next-step 全部 + next-turn 队首）→ step → 可见 → 一条 A → turn/end。 */
async function finishCurrentTurn(
  h: WindowHost,
  { reply = 'ok', idle = true, reason = 'completed' }: { reply?: string; idle?: boolean; reason?: string } = {},
) {
  const agent = h.agent
  assert.ok(agent)
  const turn = agent.turnSeq
  const messages = h.claimNext(agent, { turn })
  h.step(agent, { turn, step: 1 })
  for (const message of messages) h.showMessage(agent, message)
  h.assistant(agent, assistantMessage({
    turn,
    step: 1,
    text: reply,
    time: h.clock.now() + 100,
    stream: textStream([{ at: h.clock.now() + 50, text: reply }]),
    usage: { outputTokens: 2 },
  }))
  await h.advance(h.config.toolSettleDelayMs ?? 500)
  h.finishTurn(agent, reason, { idle })
  await h.settle()
  return messages
}

test('/pending add queues behind the current turn; each new turn claims one and emits [排队消息]', async () => {
  const h = await createWindowHost()
  try {
    // 用户侧计数账本（status-flow §1.2）：普通消息（含排队消息）+1；成功气泡 / [INFO] / D 各关一格。
    let count = 0
    const cells = (texts: string[]) => texts.filter(text =>
      text === FOLLOWUP_OK_TEXT || text === STEER_OK_TEXT || text === DISCARD_TEXT || text === WARN_TEXT || text === IDLE_TEXT)
    await h.inputText('hello')
    assert.ok(h.agent)
    count += 1
    assert.equal(h.agent.status, 'running')
    await h.inputText('/pending add A')
    count += 1 // 排队消息是普通用户消息：开格
    assert.deepEqual(h.texts, ['0. A'])
    await h.inputText('/pending add B')
    count += 1
    assert.deepEqual(h.texts.slice(-1), ['0. A\n1. B'])
    assert.equal(count, 3)
    assert.deepEqual(queuedTexts(h.agent), ['hello', 'A', 'B'])
    assert.equal(h.agent.steerCalls.length, 0)
    assert.equal(h.agent.followupCalls.length, 3)
    assert.equal(h.machine.inspect().delivery.size, 3) // hello（锚点，未 claim）+ A + B

    let seen = h.texts.length
    const [hello] = await finishCurrentTurn(h, { idle: false })
    assert.equal(textOf(hello.content), 'hello')
    assert.deepEqual(cells(h.texts.slice(seen)), []) // 锚点 claim 无成功气泡；正文气泡带 footer，不动计数
    assert.equal(count, 3)
    h.turnStart(h.agent)
    seen = h.texts.length
    const [a] = await finishCurrentTurn(h, { idle: false })
    assert.equal(textOf(a.content), 'A')
    assert.deepEqual(cells(h.texts.slice(seen)), [FOLLOWUP_OK_TEXT])
    count -= 1 // A 的成功气泡只关 A 自己的格
    assert.equal(count, 2)
    h.turnStart(h.agent)
    seen = h.texts.length
    const [b] = await finishCurrentTurn(h)
    assert.equal(textOf(b.content), 'B')
    assert.deepEqual(cells(h.texts.slice(seen)), [FOLLOWUP_OK_TEXT, IDLE_TEXT]) // 成功气泡先于该 run 的 idle 标记
    count -= 1 // B 的成功气泡
    count -= 1 // hello 锚点格由 idle 标记关闭
    assert.equal(count, 0)
    assert.equal(h.texts.filter(text => text === STEER_OK_TEXT).length, 0)
    assert.equal(h.machine.inspect().delivery.size, 0)
  } finally {
    await h.close()
  }
})

test('a plain steer while queued still emits [插话]; the queued followup emits [排队消息]', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await h.inputText('/pending add A')
    await h.inputText('插话')
    assert.equal(h.agent.steerCalls.length, 1)
    const [steer] = await finishCurrentTurn(h, { idle: false }) // claim 顺序：next-step 的插话在前，再 next-turn 队首 hello
    assert.equal(textOf(steer.content), '插话')
    assert.deepEqual(h.texts.filter(text => text === STEER_OK_TEXT || text === FOLLOWUP_OK_TEXT), [STEER_OK_TEXT])
    h.turnStart(h.agent)
    const [a] = await finishCurrentTurn(h)
    assert.equal(textOf(a.content), 'A')
    assert.deepEqual(h.texts.filter(text => text === STEER_OK_TEXT || text === FOLLOWUP_OK_TEXT), [STEER_OK_TEXT, FOLLOWUP_OK_TEXT])
    assert.equal(h.texts.at(-1), IDLE_TEXT)
  } finally {
    await h.close()
  }
})

test('queued messages still unclaimed at running → idle are withdrawn with one [INFO] each before D', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await h.inputText('/pending add A')
    await h.inputText('/pending add B')
    await finishCurrentTurn(h, { reason: 'error' }) // 回合出错结束 → idle
    assert.deepEqual(h.agent.inbox.nextTurn, [])
    const texts = h.texts.slice(2)
    assert.deepEqual(texts.slice(-3), [DISCARD_TEXT, DISCARD_TEXT, IDLE_TEXT])
    assert.equal(h.machine.inspect().delivery.size, 0)
  } finally {
    await h.close()
  }
})

test('/pending remove withdraws one queued message: exactly one [INFO], no receipt, numbers stay stable', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await h.inputText('/pending add A')
    await h.inputText('/pending add B')
    const before = h.texts.length
    await h.inputText('/pending remove 1')
    assert.deepEqual(h.texts.slice(before), [DISCARD_TEXT]) // 晚到的 discarded 不重复提示
    assert.deepEqual(queuedTexts(h.agent), ['hello', 'A'])
    assert.equal(h.machine.inspect().delivery.size, 2)
    await h.inputText('/pending list')
    assert.deepEqual(h.texts.slice(-1), ['0. A']) // 编号不变
    await h.inputText('/pending add C')
    assert.equal(h.texts.at(-1), '0. A\n2. C') // 编号 1 已消耗，不复用
  } finally {
    await h.close()
  }
})

test('/pending remove failures: unknown number, already claimed, non-natural → no [INFO], ledger untouched', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await h.inputText('/pending add A')
    await h.inputText('/pending remove 5')
    assert.equal(h.texts.at(-1), pendingNotFoundText(5))
    await h.inputText('/pending remove -1')
    assert.equal(h.texts.at(-1), PENDING_USAGE_TEXT)
    await h.inputText('/pending remove x')
    assert.equal(h.texts.at(-1), PENDING_USAGE_TEXT)
    assert.equal(h.machine.inspect().delivery.size, 2)
    assert.equal(h.texts.includes(DISCARD_TEXT), false)

    await finishCurrentTurn(h, { idle: false })
    h.turnStart(h.agent)
    const [a] = h.claimNext(h.agent) // 新回合首个 preStep 领走 A
    await h.settle()
    assert.equal(textOf(a.content), 'A')
    assert.equal(h.texts.at(-1), FOLLOWUP_OK_TEXT)
    await h.inputText('/pending remove 0') // 已 claim：没有找到，不打断成功路径
    assert.equal(h.texts.at(-1), pendingNotFoundText(0))
    assert.equal(h.texts.includes(DISCARD_TEXT), false)
    h.showMessage(h.agent, a)
    h.finishTurn(h.agent)
    await h.settle()
    assert.equal(h.machine.inspect().delivery.size, 0)
  } finally {
    await h.close()
  }
})

test('/pending gate: no session, idle, turn gap, manual compaction → gate text, nothing delivered or created', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('/pending list')
    assert.deepEqual(h.texts, [PENDING_NOT_RUNNING_TEXT])
    // `?? null` 只为避开 assert.equal 的 asserts 收窄（之后新建会话仍要读 h.agent）；值不变。
    assert.equal(h.agent ?? null, null)
    await h.inputText('hello')
    assert.ok(h.agent)
    await finishCurrentTurn(h) // idle
    await h.inputText('/pending add x')
    assert.equal(h.texts.at(-1), PENDING_NOT_RUNNING_TEXT)
    assert.equal(h.agent.followupCalls.length, 1)

    // turn 间隙：status 仍 running，但没有开放回合
    await h.inputText('again')
    h.finishTurn(h.agent, 'completed', { idle: false })
    await h.settle()
    assert.equal(h.agent.status, 'running')
    await h.inputText('/pending list')
    assert.equal(h.texts.at(-1), PENDING_NOT_RUNNING_TEXT)
    assert.equal(h.agent.followupCalls.length, 2)
  } finally {
    await h.close()
  }

  const compact = await createWindowHost()
  try {
    await compact.inputText('hello')
    await finishCurrentTurn(compact)
    compact.services.state.compactMode = 'hang'
    await compact.inputText('/compact')
    await compact.settle()
    await compact.inputText('/pending list')
    assert.equal(compact.texts.at(-1), PENDING_NOT_RUNNING_TEXT)
    await compact.inputText('/esc')
    await compact.settle()
  } finally {
    await compact.close()
  }
})

test('/pending parsing in turn: message text is not re-parsed; usage errors; list ignores extra args', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await h.inputText('/pending add list')
    assert.equal(h.texts.at(-1), '0. list')
    await h.inputText('/pending add /esc')
    assert.equal(h.texts.at(-1), '0. list\n1. /esc')
    assert.equal(h.agent.cancelCalls.length, 0) // 以 / 开头也是正文，/esc 不执行
    await h.inputText('/pending list extra')
    assert.equal(h.texts.at(-1), '0. list\n1. /esc')
    await h.inputText('/pending')
    assert.equal(h.texts.at(-1), PENDING_USAGE_TEXT)
    await h.inputText('/pending add')
    assert.equal(h.texts.at(-1), PENDING_USAGE_TEXT)
    assert.equal(h.agent.followupCalls.length, 3) // hello + 两条排队
    assert.equal(h.machine.inspect().delivery.size, 3)
  } finally {
    await h.close()
  }
})

test('/pending add with a throwing followup sends exactly one [INFO] and no list; the number is consumed', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    const agent = h.agent
    assert.ok(agent)
    const original = agent.followup
    agent.followup = () => { throw new Error('inbox closed') }
    await h.inputText('/pending add A')
    assert.deepEqual(h.texts, [DISCARD_TEXT])
    assert.equal(h.machine.inspect().delivery.size, 1) // 只剩 hello
    agent.followup = original
    await h.inputText('/pending add B')
    assert.equal(h.texts.at(-1), '1. B')
  } finally {
    await h.close()
  }
})

test('/pending add neither flushes nor re-arms the aggregation timer; the next turn’s start flushes', async () => {
  const h = await createWindowHost({ config: { outputIntervalSec: 2 } })
  try {
    await h.inputText('hello')
    const agent = h.agent
    assert.ok(agent)
    const turn = agent.turnSeq
    const [hello] = h.claimNext(agent, { turn })
    h.step(agent, { turn, step: 1 })
    h.showMessage(agent, hello)
    h.assistant(agent, assistantMessage({ turn, step: 1, text: 'first body', stream: textStream([{ at: 1000, text: 'first body' }]) }))
    await h.settle()
    await h.advance(500) // 首 A（turn 目标）flush
    h.assistant(agent, assistantMessage({ turn, step: 1, text: 'second body', stream: textStream([{ at: 2000, text: 'second body' }]) }))
    await h.settle()
    await h.advance(500) // 第二条 A 进 FIFO，interval timer 计时中（2s）
    assert.equal(h.machine.inspect().fifo.length, 1)
    const queuedAt = h.clock.now()

    await h.advance(1000)
    await h.inputText('/pending add X') // 不 flush FIFO、不重置 timer、不开用户输入原因
    assert.equal(h.machine.inspect().fifo.length, 1)
    assert.equal(h.machine.inspect().zero.user, undefined)
    assert.deepEqual(h.texts.slice(-1), ['0. X'])
    assert.equal(h.texts.length, 2) // 只有首 A 气泡与列表回复

    await h.advance(1000) // 原 deadline（queuedAt + 2s）到点：定时器未被重置则此时发出
    assert.equal(h.texts.length, 3)
    assert.ok(h.texts[2].includes('second body'))

    // 新回合：turn/start 激活 flush；X 在首个 preStep 被 claim → [排队消息]
    h.finishTurn(agent, 'completed', { idle: false })
    h.turnStart(agent)
    const [x] = h.claimNext(agent)
    await h.settle()
    assert.equal(textOf(x.content), 'X')
    assert.equal(h.texts.at(-1), FOLLOWUP_OK_TEXT)
  } finally {
    await h.close()
  }
})

test('/esc discards queued messages with one prompt each and keeps numbering; the next run continues', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    await h.inputText('/pending add A')
    const start = h.texts.length
    await h.inputText('/esc')
    // hello 是唤醒锚点 → [WARNING]（不扣）；排队消息 A → [INFO]（关自己的格）
    assert.deepEqual(h.texts.slice(start), [WARN_TEXT, DISCARD_TEXT])
    assert.deepEqual(h.agent.inbox.nextTurn, [])
    h.finishAbort(h.agent)
    await h.settle()
    assert.ok(h.texts.at(-2)!.includes(TURN_ABORTED_TEXT)) // 非空：上一行已断言 idle 标记是末条
    assert.equal(h.texts.at(-1), IDLE_TEXT)

    await h.inputText('again') // 新 run
    await h.inputText('/pending add C')
    assert.equal(h.texts.at(-1), '1. C') // 编号 0 已消耗；/esc 不清零
  } finally {
    await h.close()
  }
})
