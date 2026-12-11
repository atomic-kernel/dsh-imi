// L2 acceptance: /esc layer 3/4/5 through real input + output machine.
// Layer 1/2 (interactions) is covered by interactions.test.mjs.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.mjs'
import {
  DISCARD_TEXT,
  ESC_COMPACT_CANCELLED_TEXT,
  ESC_INTERRUPTED_TEXT,
} from '../helpers/golden-texts.mjs'

async function readyHost(options = {}) {
  const h = await createWindowHost(options)
  await h.inputText('hello')
  const agent = h.agent
  const [message] = h.claimNext(agent)
  h.step(agent, { turn: agent.turnSeq, step: 1 })
  h.showMessage(agent, message)
  h.finishTurn(agent, 'completed')
  await h.settle()
  return h
}

test('/esc while running interrupts; queued steer is discarded after the confirmation', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    const turn = agent.turnSeq
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn, step: 1 })
    h.showMessage(agent, anchor)
    await h.inputText('second') // steer while running
    assert.equal(agent.steerCalls.length, 1)

    const start = h.texts.length
    await h.inputText('/esc')
    assert.deepEqual(h.texts.slice(start), [ESC_INTERRUPTED_TEXT, DISCARD_TEXT])

    // The host settles the aborted turn and goes idle.
    h.finishAbort(agent)
    await h.settle()
    assert.equal(h.texts.at(-1), '[状态变更] idle')
    assert.equal(agent.status, 'idle')
  } finally {
    await h.close()
  }
})

test('/esc while running with no queued messages only interrupts', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn: agent.turnSeq, step: 1 })
    h.showMessage(agent, anchor)

    const start = h.texts.length
    await h.inputText('/esc')
    assert.deepEqual(h.texts.slice(start), [ESC_INTERRUPTED_TEXT])
    h.finishAbort(agent)
    await h.settle()
    assert.equal(h.texts.at(-1), '[状态变更] idle')
  } finally {
    await h.close()
  }
})

test('/esc while idle and not compacting is silent', async () => {
  const h = await readyHost()
  try {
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
    h.services.state.compactMode = 'hang'
    await h.inputText('/compact')
    await h.settle()
    assert.ok(h.texts.some(text => text.startsWith('[压缩] 已开始压缩。')))
    assert.equal(h.services.state.executeCalls.at(-1).line, '/compact')

    const start = h.texts.length
    await h.inputText('/esc')
    assert.deepEqual(h.texts.slice(start), [ESC_COMPACT_CANCELLED_TEXT])
    assert.equal(h.agent.status, 'idle')

    // Gate is cleared immediately: /new works before any compaction/end wait.
    await h.inputText('/new')
    assert.match(h.texts.at(-1), /^已准备新会话，下一条会创建会话的输入将在 /u)
  } finally {
    await h.close()
  }
})

// M4 等价性：确认气泡先于 DISCARD_TEXT（marker 括号 + 入队序）。
test('/esc with two queued steers merges them into one DISCARD after the confirmation', async () => {
  const h = await readyHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    const turn = agent.turnSeq
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn, step: 1 })
    h.showMessage(agent, anchor)
    await h.inputText('first steer')
    await h.inputText('second steer')

    const start = h.texts.length
    await h.inputText('/esc')
    // 确认气泡（ESC_INTERRUPTED）先投递；Begin/End 括号内的两条 discarded
    // 合并为一条 DISCARD_TEXT，且在确认之后。
    assert.deepEqual(h.texts.slice(start), [ESC_INTERRUPTED_TEXT, DISCARD_TEXT])
    h.finishAbort(agent)
    await h.settle()
    assert.equal(agent.status, 'idle')
  } finally {
    await h.close()
  }
})
