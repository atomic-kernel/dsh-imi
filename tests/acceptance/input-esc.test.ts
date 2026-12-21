// L2 acceptance: /esc layer 3/4/5 through real input + output machine.
// Layer 1/2 (interactions) is covered by interactions.test.ts.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.js'
import type { WindowHost, WindowHostOptions } from '../helpers/acceptance-host.js'
import { assertBodyContains, assertFooter } from '../helpers/acceptance-asserts.js'
import {
  COMPACT_ABORT_TEXT,
  DISCARD_TEXT,
  ESC_COMPACT_CANCELLED_TEXT,
  TURN_ABORTED_TEXT,
} from '../helpers/golden-texts.js'

async function readyHost(options: WindowHostOptions = {}): Promise<WindowHost> {
  const h = await createWindowHost(options)
  await h.inputText('hello')
  const agent = h.agent
  assert.ok(agent)
  const [message] = h.claimNext(agent)
  h.step(agent, { turn: agent.turnSeq, step: 1 })
  h.showMessage(agent, message)
  h.finishTurn(agent, 'completed')
  await h.settle()
  return h
}

test('/esc while running interrupts; the queued steer gets one discard prompt, no separate confirmation', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    assert.ok(agent)
    const turn = agent.turnSeq
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn, step: 1 })
    h.showMessage(agent, anchor)
    await h.inputText('second') // steer while running
    assert.equal(agent.steerCalls.length, 1)

    const start = h.texts.length
    await h.inputText('/esc')
    // 中断 turn 不单独回执（input-turn-control §4.2）；只提示被丢弃的消息。
    assert.deepEqual(h.texts.slice(start), [DISCARD_TEXT])

    // The host settles the aborted turn and goes idle: 回合结束提示 + idle 标记。
    h.finishAbort(agent)
    await h.settle()
    assert.equal(h.texts.length, start + 3)
    assertBodyContains(h.texts.at(-2), [TURN_ABORTED_TEXT])
    assertFooter(h.texts.at(-2), { status: 'running' })
    assert.equal(h.texts.at(-1), '[状态变更] idle')
    assert.equal(agent.status, 'idle')
  } finally {
    await h.close()
  }
})

test('/esc while running with no queued messages interrupts silently, then the turn-end notice', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    assert.ok(agent)
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn: agent.turnSeq, step: 1 })
    h.showMessage(agent, anchor)

    const start = h.texts.length
    await h.inputText('/esc')
    assert.deepEqual(h.texts.slice(start), [])
    h.finishAbort(agent)
    await h.settle()
    assert.equal(h.texts.length, start + 2)
    assertBodyContains(h.texts.at(-2), [TURN_ABORTED_TEXT])
    assertFooter(h.texts.at(-2), { status: 'running' })
    assert.equal(h.texts.at(-1), '[状态变更] idle')
  } finally {
    await h.close()
  }
})

test('/esc while idle and not compacting is silent', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    const start = h.texts.length
    await h.inputText('/esc')
    assert.deepEqual(h.texts.slice(start), [])
    assert.equal(h.agent.status, 'idle')
  } finally {
    await h.close()
  }
})

test('/esc cancels idle manual compaction immediately and opens the gate', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    h.services.state.compactMode = 'hang'
    await h.inputText('/compact')
    await h.settle()
    assert.ok(h.texts.some(text => text.startsWith('[压缩] 已开始压缩，当前ctx ')))
    assert.equal(h.services.state.executeCalls.at(-1)!.line, '/compact') // 非空：上一行已断言 /compact 已执行

    const start = h.texts.length
    await h.inputText('/esc')
    // 取消确认 + K_abort（compaction/end 触发），没有其它气泡。不断言顺序：同步泵把
    // abort() 里同步写入的 end 先于确认送达，真实事件循环里确认先出。
    assert.deepEqual(
      [...h.texts.slice(start)].sort(),
      [COMPACT_ABORT_TEXT, ESC_COMPACT_CANCELLED_TEXT].sort(),
    )
    assert.equal(h.agent.status, 'idle')

    // Gate is cleared immediately: /new works before any compaction/end wait.
    await h.inputText('/new')
    assert.match(h.texts.at(-1)!, /^已准备新会话，下一条会创建会话的输入将在 /u) // 非空：/new 必有回执
  } finally {
    await h.close()
  }
})

// 每条被丢弃的消息各一条提示（入队序）；没有单独的中断回执。
test('/esc with two queued steers sends one DISCARD each, then one turn-end notice', async () => {
  const h = await readyHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    assert.ok(agent)
    const turn = agent.turnSeq
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn, step: 1 })
    h.showMessage(agent, anchor)
    await h.inputText('first steer')
    await h.inputText('second steer')

    const start = h.texts.length
    await h.inputText('/esc')
    assert.deepEqual(h.texts.slice(start), [DISCARD_TEXT, DISCARD_TEXT])
    h.finishAbort(agent)
    await h.settle()
    assert.equal(h.texts.length, start + 4)
    assert.deepEqual(h.texts.slice(start, start + 2), [DISCARD_TEXT, DISCARD_TEXT])
    assertBodyContains(h.texts.at(-2), [TURN_ABORTED_TEXT])
    assert.equal(h.texts.at(-1), '[状态变更] idle')
    assert.equal(agent.status, 'idle')
  } finally {
    await h.close()
  }
})
