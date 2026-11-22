// L2 acceptance: compact/goal host forwarding, skill routing, and command
// failure/context branches not covered by input-commands.test.mjs.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.mjs'
import {
  COMMAND_ERROR_TEXT,
  COMPACT_GATE_TEXT,
  COMPACT_RUNNING_TEXT,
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

test('/compact success shows host text, K_start, and clears the gate', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    await h.inputText('/compact')
    await h.settle()
    const fresh = h.texts.slice(start)
    assert.ok(fresh.some(text => text.startsWith('[压缩] 已开始压缩。')))
    assert.equal(fresh.at(-1), 'Compacted 1 history item.')

    await h.inputText('/new')
    assert.match(h.texts.at(-1), /^已准备新会话，/u)
  } finally {
    await h.close()
  }
})

test('/compact while running is rejected', async () => {
  const h = await createWindowHost()
  try {
    await h.inputText('hello')
    await h.inputText('/compact')
    assert.deepEqual(h.texts.slice(-1), [COMPACT_RUNNING_TEXT])
  } finally {
    await h.close()
  }
})

test('idle compaction gate rejects /new, /resume and /compact until /esc', async () => {
  const h = await readyHost()
  try {
    h.services.state.compactMode = 'hang'
    await h.inputText('/compact')
    await h.settle()

    await h.inputText('/new')
    assert.deepEqual(h.texts.slice(-1), [COMPACT_GATE_TEXT])
    await h.inputText('/resume x')
    assert.deepEqual(h.texts.slice(-1), [COMPACT_GATE_TEXT])
    await h.inputText('/compact')
    assert.deepEqual(h.texts.slice(-1), [COMPACT_GATE_TEXT])

    await h.inputText('/esc')
    assert.deepEqual(h.texts.slice(-1), ['[已取消] 压缩已停止。'])
    await h.inputText('/new')
    assert.match(h.texts.at(-1), /^已准备新会话，/u)
  } finally {
    await h.close()
  }
})

test('/goal failure and absent command use the fixed error text', async () => {
  const h1 = await createWindowHost()
  try {
    h1.services.state.goalResult = undefined
    await h1.inputText('/goal x')
    assert.deepEqual(h1.texts.slice(-1), [COMMAND_ERROR_TEXT])
  } finally {
    await h1.close()
  }

  const h2 = await createWindowHost()
  try {
    h2.services.state.goalError = new Error('goal boom')
    await h2.inputText('/goal x')
    assert.deepEqual(h2.texts.slice(-1), [COMMAND_ERROR_TEXT])
  } finally {
    await h2.close()
  }
})

test('/goal success without host text emits no bubble', async () => {
  const h = await createWindowHost()
  try {
    h.services.state.goalResult = { kind: 'success', text: '' }
    await h.inputText('/goal x')
    assert.notEqual(h.agent, null)
    assert.deepEqual(h.texts, [])
  } finally {
    await h.close()
  }
})

test('a user-invocable skill is delivered as ordinary text with no extra bubble', async () => {
  const h = await createWindowHost({
    skills: [{ name: 'review', description: 'review', invocation: { userInvocable: true } }],
  })
  try {
    await h.inputText('/review please look')
    assert.notEqual(h.agent, null)
    assert.equal(h.agent.followupCalls.length, 1)
    assert.equal(h.agent.followupCalls[0].content[0].text, '/review please look')
    assert.deepEqual(h.texts, [])
  } finally {
    await h.close()
  }
})

test('skill get failure reports the fixed skill error before creating a session', async () => {
  const h = await createWindowHost({
    skills: [{ name: 'review', description: 'review', invocation: { userInvocable: true } }],
  })
  try {
    h.services.state.skillGetError = new Error('skill boom')
    await h.inputText('/review x')
    assert.deepEqual(h.texts, ['[错误] skill 执行失败：skill boom'])
    assert.equal(h.agent, null)
  } finally {
    await h.close()
  }
})

test('/skills list failure uses command error; skill probe falls back to ordinary input', async () => {
  const h = await createWindowHost({
    skills: [{ name: 'review', description: 'review', invocation: { userInvocable: true } }],
  })
  try {
    h.services.state.skillListError = new Error('catalog down')
    await h.inputText('/skills')
    assert.deepEqual(h.texts.slice(-1), [COMMAND_ERROR_TEXT])

    await h.inputText('/review x')
    assert.equal(h.agent.followupCalls.length, 1)
    assert.equal(h.agent.followupCalls[0].content[0].text, '/review x')
  } finally {
    await h.close()
  }
})

test('/status ctx uses the same formatCtx as the footer', async () => {
  const h = await readyHost({
    projection: {
      values: { contextPressure: { projectedTokens: 13000, contextWindow: 64000 } },
    },
  })
  try {
    await h.inputText('/status')
    assert.equal(h.texts.at(-1).split('\n').at(-1), 'ctx: 13k/64k (20%)')
  } finally {
    await h.close()
  }
})

test('/model invalid route is reported and does not change the route', async () => {
  const h = await readyHost()
  try {
    h.services.state.modelInfoError = new Error('bad route')
    await h.inputText('/model x/y')
    assert.deepEqual(h.texts.slice(-1), ['模型切换失败：bad route'])
    await h.inputText('/model')
    assert.deepEqual(h.texts.slice(-1), ['model: deepseek-official/deepseek-flash'])
  } finally {
    await h.close()
  }
})

test('/model success updates the window route and display', async () => {
  const h = await readyHost()
  try {
    await h.inputText('/model other/model')
    assert.deepEqual(h.texts.slice(-1), ['model: other/model'])
    assert.equal(h.agent.model.current().provider, 'other')
    assert.equal(h.agent.model.current().model, 'model')
    await h.inputText('/status')
    assert.equal(h.texts.at(-1).split('\n')[2], 'model: other/model')
  } finally {
    await h.close()
  }
})

test('/reasoning and /permission invalid values keep the old settings', async () => {
  const h = await readyHost()
  try {
    h.services.state.callConfigError = new Error('effort unsupported')
    await h.inputText('/reasoning low')
    assert.deepEqual(h.texts.slice(-1), ['effort 无效：low'])
    await h.inputText('/reasoning')
    assert.deepEqual(h.texts.slice(-1), ['effort: high'])

    await h.inputText('/permission nope')
    assert.deepEqual(h.texts.slice(-1), ['permission 无效：nope'])
    await h.inputText('/permission')
    assert.deepEqual(h.texts.slice(-1), ['permission: workspace-write'])
  } finally {
    await h.close()
  }
})

test('/sessions read failure uses the fixed command error', async () => {
  const h = await createWindowHost()
  try {
    h.services.state.listError = new Error('storage down')
    await h.inputText('/sessions')
    assert.deepEqual(h.texts, [COMMAND_ERROR_TEXT])
  } finally {
    await h.close()
  }
})

test('/compact success without host text falls back to 上下文已压缩。', async () => {
  const h = await readyHost()
  try {
    h.services.state.compactText = ''
    await h.inputText('/compact')
    await h.settle()
    assert.equal(h.texts.at(-1), '上下文已压缩。')
  } finally {
    await h.close()
  }
})

test('/goal during idle manual compaction is rejected by the compaction gate', async () => {
  const h = await readyHost()
  try {
    h.services.state.compactMode = 'hang'
    await h.inputText('/compact')
    await h.settle()

    const start = h.texts.length
    await h.inputText('/goal do it')
    assert.deepEqual(h.texts.slice(start), [COMPACT_GATE_TEXT])
    // The gated command must not reach the host command executor.
    assert.ok(!h.services.state.executeCalls.some(call => call.line.startsWith('/goal')))

    await h.inputText('/esc')
    assert.deepEqual(h.texts.slice(-1), ['[已取消] 压缩已停止。'])
  } finally {
    await h.close()
  }
})
