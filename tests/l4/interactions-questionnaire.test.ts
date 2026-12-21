// L4 black-box: questionnaire interaction.
//
// The test process is the IM user; the model side is scripted. The prompt
// format, answer routing, and model-visible answers JSON are asserted.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  footerStatus,
  includes,
  isIdleMarker,
  startHarness,
  text,
  toolCall,
  type ModelRequest,
  type RequestTextBlock,
} from './lib/index.js'

function questionCall(id: string, questions: unknown[]) {
  return toolCall('ask_user_question', { questions }, { id })
}

function toolTexts(request: ModelRequest): string[] {
  return (request?.messages ?? [])
    .filter(message => message.role === 'tool')
    .flatMap(message => (Array.isArray(message.content) ? message.content : []))
    .filter((block): block is RequestTextBlock => block?.type === 'text')
    .map(block => block.text)
}

test('a single-page questionnaire has the fixed format, no tool card, and reaches the model as answers JSON', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      questionCall('q-single', [
        { id: 'q1', question: '选一个？', options: [{ label: '甲' }, { label: '乙' }] },
      ]),
      { parts: [text('after-question')] },
    )

    await h.say('go')
    const prompt = await h.bubbles.waitFor(includes('[问卷] (1/1) 选一个？'))
    assert.equal(footerStatus(prompt), null)
    assert.equal(prompt.includes('/reply <自定义回答>'), true)
    assert.equal(prompt.includes('1. 甲'), true)
    assert.equal(prompt.includes('2. 乙'), true)
    assert.equal(h.bubbles.has(includes('[ask_user_question]')), false)

    await h.input('2')
    await h.bubbles.waitFor(includes('after-question'))
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.user.count, 0)

    assert.equal(toolTexts(h.model.chatAt(1)).some(value => value.includes('"selected":["乙"]')), true)
  } finally {
    await h.close()
  }
})

test('an invalid questionnaire answer gets one guidance bubble, does not re-send the prompt, and does not reach the model', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      questionCall('q-invalid', [
        { id: 'q1', question: '选一个？', options: [{ label: '甲' }, { label: '乙' }] },
      ]),
      { parts: [text('after-invalid-question')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('[问卷] (1/1)'))
    await h.input('1,2 文字')
    await h.bubbles.waitFor(includes('请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 取消问卷。'))
    assert.equal(h.bubbles.countOf(includes('[问卷] (1/1)')), 1)
    assert.equal(h.model.chats().length, 1)

    await h.input('1')
    await h.bubbles.waitFor(includes('after-invalid-question'))
    assert.equal(toolTexts(h.model.chatAt(1)).some(value => value.includes('"selected":["甲"]')), true)
  } finally {
    await h.close()
  }
})

test('questionnaire custom answers and multi-select answers are carried in the tool result', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      questionCall('q-custom-multi', [
        { id: 'q1', question: '自定义？', options: [{ label: '甲' }, { label: '乙' }] },
        {
          id: 'q2',
          question: '多选？',
          multi_select: true,
          options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
        },
      ]),
      { parts: [text('after-custom-multi')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('[问卷] (1/2) 自定义？'))
    await h.input('/reply custom answer')
    await h.bubbles.waitFor(includes('[问卷] (2/2) 多选？'))
    await h.input('1,3')
    await h.bubbles.waitFor(includes('after-custom-multi'))

    const answer = toolTexts(h.model.chatAt(1)).find(value => value.includes('"answers"'))
    assert.ok(answer)
    assert.equal(answer.includes('"custom":"custom answer"'), true)
    assert.equal(answer.includes('"selected":["A","C"]'), true)
  } finally {
    await h.close()
  }
})

test('questionnaire /esc on a later page goes back, re-sends the previous page, and clears its answer', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      questionCall('q-pages', [
        { id: 'q1', question: '第一题', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'q2', question: '第二题', options: [{ label: 'C' }, { label: 'D' }] },
      ]),
      { parts: [text('after-pages')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('[问卷] (1/2) 第一题'))
    await h.input('1')
    await h.bubbles.waitFor(includes('[问卷] (2/2) 第二题'))

    await h.input('/esc')
    await h.bubbles.waitFor(includes('[问卷] 回到第 1 题。'))
    await h.wait(() => h.bubbles.texts.filter(value => value.includes('[问卷] (1/2) 第一题')).length === 2)
    await h.input('2')
    await h.bubbles.waitFor(includes('[问卷] (2/2) 第二题'))
    await h.input('2')
    await h.bubbles.waitFor(includes('after-pages'))

    const answer = toolTexts(h.model.chatAt(1)).find(value => value.includes('"answers"'))
    assert.ok(answer)
    assert.equal(answer.includes('"id":"q1","selected":["B"]'), true)
    assert.equal(answer.includes('"id":"q2","selected":["D"]'), true)
  } finally {
    await h.close()
  }
})

test('questionnaire /esc on the first page cancels the whole batch and the tool returns an error', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      questionCall('q-cancel', [
        { id: 'q1', question: '取消？', options: [{ label: 'A' }, { label: 'B' }] },
      ]),
      { parts: [text('after-cancel')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('[问卷] (1/1) 取消？'))
    await h.input('/esc')
    await h.bubbles.waitFor(includes('[问卷] 已取消。'))
    await h.bubbles.waitFor(includes('after-cancel'))

    const tool = h.model.chatAt(1).messages.find(message => message.role === 'tool')
    assert.ok(tool)
    assert.equal(tool.isError, true)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await h.close()
  }
})

test('two queued interactions are shown one after another, and each answer reaches its own tool call', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      {
        parts: [
          questionCall('queue-a', [{ id: 'qa', question: '队列一', options: [{ label: 'A' }] }]),
          questionCall('queue-b', [{ id: 'qb', question: '队列二', options: [{ label: 'B' }] }]),
        ],
      },
      { parts: [text('after-queue')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('[问卷] (1/1) 队列一'))
    assert.equal(h.bubbles.has(includes('队列二')), false)

    await h.input('1')
    await h.bubbles.waitFor(includes('[问卷] (1/1) 队列二'))
    await h.input('1')
    await h.bubbles.waitFor(includes('after-queue'))

    const answers = toolTexts(h.model.chatAt(1))
    assert.equal(answers.some(value => value.includes('"id":"qa","selected":["A"]')), true)
    assert.equal(answers.some(value => value.includes('"id":"qb","selected":["B"]')), true)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await h.close()
  }
})

test('while a questionnaire is waiting, a command is treated as invalid guidance and does not reach the model', { timeout: 90_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      questionCall('q-gate', [
        { id: 'q1', question: '命令？', options: [{ label: 'A' }, { label: 'B' }] },
      ]),
      { parts: [text('after-gate')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('[问卷] (1/1) 命令？'))
    await h.input('/status')
    await h.bubbles.waitFor(includes('请回复选项序号'))
    assert.equal(h.model.chats().length, 1)
    assert.equal(h.bubbles.countOf(includes('[问卷] (1/1) 命令？')), 1)

    await h.input('2')
    await h.bubbles.waitFor(includes('after-gate'))
    assert.equal(h.model.chats().length, 2)
  } finally {
    await h.close()
  }
})
