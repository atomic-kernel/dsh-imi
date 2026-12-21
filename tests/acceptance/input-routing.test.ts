// L2 acceptance: input routing, ordinary-text fallbacks, delivery failure texts,
// and interaction/command precedence.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.js'
import type { WindowHost } from '../helpers/acceptance-host.js'
import {
  APPROVAL_INVALID_TEXT,
  DISCARD_TEXT,
  approvalPrompt,
  steerFail,
} from '../helpers/golden-texts.js'
import { textOf } from '../input-helpers.js'

async function readyHost(): Promise<WindowHost> {
  const h = await createWindowHost()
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

test('session creation failure reports DISCARD_TEXT and creates no session', async () => {
  const h = await createWindowHost()
  try {
    h.services.state.createError = new Error('create boom')
    await h.inputText('hello')
    assert.deepEqual(h.texts, [DISCARD_TEXT])
    assert.equal(h.agent, null)
  } finally {
    await h.close()
  }
})

test('followup throw reports DISCARD_TEXT', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    h.agent.followup = () => { throw new Error('followup boom') }
    await h.inputText('again')
    assert.deepEqual(h.texts.slice(-1), [DISCARD_TEXT])
    assert.equal(h.agent.inbox.nextTurn.length, 0)
  } finally {
    await h.close()
  }
})

test('steer throw reports [插话] 未送入：投递失败', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    assert.ok(h.agent)
    h.agent.steer = () => { throw new Error('steer boom') }
    await h.inputText('again')
    assert.deepEqual(h.texts.slice(-1), [steerFail('投递失败')])
  } finally {
    await h.close()
  }
})

test('leading whitespace before a slash command is ordinary input', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText(' /status')
    assert.notEqual(h.agent, null)
    assert.ok(h.agent)
    assert.equal(h.agent.followupCalls.length, 1)
    assert.equal(textOf(h.agent.followupCalls[0].content), ' /status')
    assert.deepEqual(h.texts, [])
  } finally {
    await h.close()
  }
})

test('quoted slash command is ordinary text and keeps the quote', async () => {
  const h = await createWindowHost()
  try {
    const text = '> quoted\n/status'
    await h.inputText(text)
    assert.notEqual(h.agent, null)
    assert.ok(h.agent)
    assert.equal(textOf(h.agent.followupCalls[0].content), text)
    assert.deepEqual(h.texts, [])
  } finally {
    await h.close()
  }
})

test('/reply outside a questionnaire is ordinary text', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('/reply hello')
    assert.notEqual(h.agent, null)
    assert.ok(h.agent)
    assert.equal(textOf(h.agent.followupCalls[0].content), '/reply hello')
    assert.deepEqual(h.texts, [])
  } finally {
    await h.close()
  }
})

test('ordinary input while an approval is pending is an invalid approval answer, not a command', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    const start = h.texts.length
    const { promise } = h.approval({ toolName: 'bash', reason: 'x' })
    await h.settle()
    await h.inputText('/new') // must not execute /new
    assert.deepEqual(h.texts.slice(start), [
      approvalPrompt('bash', 'x'),
      APPROVAL_INVALID_TEXT,
      approvalPrompt('bash', 'x'),
    ])
    assert.equal(h.agent.session.header.cwd, h.dirs.startCwd)
    await h.inputText('允许')
    assert.equal(await promise, 'allowed-once')
  } finally {
    await h.close()
  }
})

test('multiple idle messages keep submission order', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    for (const text of ['one', 'two', 'three']) {
      await h.inputText(text)
      const agent = h.agent
      assert.ok(agent)
      const [message] = h.claimNext(agent)
      h.step(agent, { turn: agent.turnSeq, step: 1 })
      h.showMessage(agent, message)
      h.finishTurn(agent, 'completed')
      await h.settle()
    }
    assert.deepEqual(
      h.agent.followupCalls.map(message => textOf(message.content)),
      ['hello', 'one', 'two', 'three'],
    )
  } finally {
    await h.close()
  }
})

test('closed output rejects new input without creating a session', async () => {
  const h = await createWindowHost()
  try {
    h.machine.closeOutput()
    await h.inputText('hello')
    assert.equal(h.agent, null)
    assert.equal(h.texts.length, 0)
  } finally {
    await h.close()
  }
})

test('L2 going idle withdraws the unclaimed steer: DISCARD before idle, nothing left in the inbox', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    assert.ok(agent)
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn: agent.turnSeq, step: 1 })
    h.showMessage(agent, anchor)
    await h.inputText('queued') // 插话：当前 step 已领取过，还没被领取

    const start = h.texts.length
    h.finishTurn(agent, 'error') // appends turn/end error, then goes idle
    await h.settle()
    const fresh = h.texts.slice(start)
    assert.ok(fresh[0].startsWith('[WARNING: 未知错误，回合已中断]'))
    assert.equal(fresh[1], '[INFO] 消息已丢弃。')
    assert.equal(fresh.length, 3)
    assert.equal(fresh.at(-1), '[状态变更] idle')
    assert.equal(agent.inbox.nextStep.length, 0)
  } finally {
    await h.close()
  }
})
