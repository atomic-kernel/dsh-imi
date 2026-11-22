// L2 acceptance: input routing, ordinary-text fallbacks, delivery failure texts,
// and interaction/command precedence.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.mjs'
import {
  APPROVAL_INVALID_TEXT,
  LOST_TEXT,
  approvalPrompt,
  steerFail,
} from '../helpers/golden-texts.mjs'

async function readyHost() {
  const h = await createWindowHost()
  await h.inputText('hello')
  const agent = h.agent
  const [message] = h.claimNext(agent)
  h.step(agent, { turn: agent.turnSeq, step: 1 })
  h.showMessage(agent, message)
  h.finishTurn(agent, 'completed')
  await h.settle()
  return h
}

test('session creation failure reports [消息] 未送达 and creates no session', async () => {
  const h = await createWindowHost()
  try {
    h.services.state.createError = new Error('create boom')
    await h.inputText('hello')
    assert.deepEqual(h.texts, [LOST_TEXT])
    assert.equal(h.agent, null)
  } finally {
    await h.close()
  }
})

test('followup throw reports [消息] 未送达', async () => {
  const h = await readyHost()
  try {
    h.agent.followup = () => { throw new Error('followup boom') }
    await h.inputText('again')
    assert.deepEqual(h.texts.slice(-1), [LOST_TEXT])
    assert.equal(h.agent.inbox.nextTurn.length, 0)
  } finally {
    await h.close()
  }
})

test('steer throw reports [插话] 未送入：投递失败', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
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
    assert.equal(h.agent.followupCalls.length, 1)
    assert.equal(h.agent.followupCalls[0].content[0].text, ' /status')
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
    assert.equal(h.agent.followupCalls[0].content[0].text, text)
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
    assert.equal(h.agent.followupCalls[0].content[0].text, '/reply hello')
    assert.deepEqual(h.texts, [])
  } finally {
    await h.close()
  }
})

test('ordinary input while an approval is pending is an invalid approval answer, not a command', async () => {
  const h = await readyHost()
  try {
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
    for (const text of ['one', 'two', 'three']) {
      await h.inputText(text)
      const agent = h.agent
      const [message] = h.claimNext(agent)
      h.step(agent, { turn: agent.turnSeq, step: 1 })
      h.showMessage(agent, message)
      h.finishTurn(agent, 'completed')
      await h.settle()
    }
    assert.deepEqual(
      h.agent.followupCalls.map(message => message.content[0].text),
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

test('L2 blocked turn with a pending steer emits one possible-lost notice before idle', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    const agent = h.agent
    const [anchor] = h.claimNext(agent)
    h.step(agent, { turn: agent.turnSeq, step: 1 })
    h.showMessage(agent, anchor)
    await h.inputText('queued') // pending delivery for the blocked turn

    const start = h.texts.length
    h.finishTurn(agent, 'blocked') // appends turn/end blocked, then goes idle
    await h.settle()
    const fresh = h.texts.slice(start)
    assert.ok(fresh.includes('[消息] 可能未送达。'))
    assert.equal(fresh.at(-1), '[状态变更] idle')
  } finally {
    await h.close()
  }
})
