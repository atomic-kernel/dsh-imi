// L2 acceptance: user-side count evidence across user and automatic runs
// (status-flow §7 T0–T5 shape), observed only through user-visible bubbles.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.js'
import { AUTO_WAKE_TEXT, IDLE_TEXT } from '../helpers/golden-texts.js'

test('user message -> idle -> auto wake -> idle -> user message keeps count balanced', async () => {
  const h = await createWindowHost()
  try {
    let count = 0
    const expectIdle = () => {
      assert.equal(count, 0)
      assert.equal(h.texts.at(-1), IDLE_TEXT)
    }
    const finishCleanRun = async () => {
      const agent = h.agent
      assert.ok(agent)
      const [message] = h.claimNext(agent)
      h.step(agent, { turn: agent.turnSeq, step: 1 })
      h.showMessage(agent, message)
      h.finishTurn(agent, 'completed')
      await h.settle()
    }

    // M1: user wake opens one cell, no start bubble.
    await h.inputText('M1')
    assert.ok(h.agent)
    count += 1
    assert.equal(h.texts.length, 0)
    await finishCleanRun()
    count -= 1 // D0
    expectIdle()

    // Auto run: marker opens one cell, D closes it.
    h.setAgentStatus(h.agent, 'running')
    await h.settle()
    assert.equal(h.texts.at(-1), AUTO_WAKE_TEXT)
    count += 1
    h.setAgentStatus(h.agent, 'idle')
    await h.settle()
    count -= 1
    expectIdle()

    // M2: again no user start bubble; its run idle closes the cell.
    await h.inputText('M2')
    count += 1
    await finishCleanRun()
    count -= 1 // D2
    expectIdle()

    assert.deepEqual(h.texts, [IDLE_TEXT, AUTO_WAKE_TEXT, IDLE_TEXT, IDLE_TEXT])
  } finally {
    await h.close()
  }
})
