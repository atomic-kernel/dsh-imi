// L2 acceptance: approval and questionnaire modal behavior through real
// interactions + input + output machine, against a fake host.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createWindowHost } from '../helpers/acceptance-host.js'
import type { WindowHost, WindowHostOptions } from '../helpers/acceptance-host.js'
import type { Agent } from '../../src/host.js'
import {
  APPROVAL_INVALID_TEXT,
  APPROVAL_REJECTED_TEXT,
  QUESTION_CANCELLED_TEXT,
  QUESTION_GUIDE,
  approvalPrompt,
  questionBackText,
  questionPrompt,
} from '../helpers/golden-texts.js'
import { assertNoFooter } from '../helpers/acceptance-asserts.js'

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

/** 拒绝原因的读取面：只断言 name/code。 */
type Rejection = Error & { code?: string }

async function rejectOf(promise: Promise<unknown>): Promise<Rejection> {
  try {
    await promise
    assert.fail('expected rejection')
  } catch (error) {
    // assert.fail 抛出的 AssertionError 也从这里返回（测试随后断言 code 失败，与旧行为一致）。
    return error as Rejection
  }
}

test('approval prompt, typed allow and no extra confirmation', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const { promise } = h.approval({ toolName: 'bash', reason: 'write files' })
    await h.settle()
    assert.deepEqual(h.texts.slice(start), [approvalPrompt('bash', 'write files')])
    assertNoFooter(h.texts.at(-1))

    await h.inputText('允许')
    assert.equal(await promise, 'allowed-once')
    assert.deepEqual(h.texts.slice(start), [approvalPrompt('bash', 'write files')])
  } finally {
    await h.close()
  }
})

test('approval reason precedence and default 无', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const first = h.approval({
      toolName: 'write',
      reason: 'write files',
      displayReason: { zh: '写文件', en: 'write files' },
    })
    await h.settle()
    assert.equal(h.texts.at(-1), approvalPrompt('write', '写文件'))
    await h.inputText('拒绝')
    assert.equal(await first.promise, 'rejected')

    const second = h.approval({ toolName: 'bash' })
    await h.settle()
    assert.equal(h.texts.at(-1), approvalPrompt('bash', '无'))
    await h.inputText('/esc')
    assert.equal(await second.promise, 'rejected')
    assert.equal(h.texts.at(-1), APPROVAL_REJECTED_TEXT)
    assert.equal(h.texts.length, start + 3)
  } finally {
    await h.close()
  }
})

test('invalid approval answer re-prompts without settling or reaching the agent', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    const start = h.texts.length
    const beforeSteer = h.agent.steerCalls.length
    const beforeFollowup = h.agent.followupCalls.length
    const { promise } = h.approval({ toolName: 'bash', reason: 'x' })
    await h.settle()
    await h.inputText('yes')
    assert.deepEqual(h.texts.slice(start), [
      approvalPrompt('bash', 'x'),
      APPROVAL_INVALID_TEXT,
      approvalPrompt('bash', 'x'),
    ])
    assert.equal(h.agent.steerCalls.length, beforeSteer)
    assert.equal(h.agent.followupCalls.length, beforeFollowup)

    await h.inputText('允许')
    assert.equal(await promise, 'allowed-once')
  } finally {
    await h.close()
  }
})

test('approval queue shows one prompt at a time', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const first = h.approval({ toolName: 'one' })
    const second = h.approval({ toolName: 'two' })
    await h.settle()
    assert.equal(h.texts.length, start + 1)
    assert.equal(h.texts.at(-1), approvalPrompt('one'))

    await h.inputText('允许')
    assert.equal(await first.promise, 'allowed-once')
    await h.settle()
    assert.equal(h.texts.at(-1), approvalPrompt('two'))
    await h.inputText('拒绝')
    assert.equal(await second.promise, 'rejected')
  } finally {
    await h.close()
  }
})

test('approval signal abort settles cancelled without a result bubble', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const controller = new AbortController()
    const { promise } = h.approval({ toolName: 'bash', signal: controller.signal })
    await h.settle()
    assert.equal(h.texts.length, start + 1)
    controller.abort()
    assert.equal(await promise, 'cancelled')
    await h.settle()
    assert.equal(h.texts.length, start + 1)
  } finally {
    await h.close()
  }
})

test('approval prompt send failure fail-closes without forging a result', async () => {
  const h = await readyHost()
  try {
    h.backend.failNext(1)
    const { promise } = h.approval({ toolName: 'bash', reason: 'x' })
    assert.equal(await promise, 'cancelled')
    await h.settle()
    // The prompt send was attempted (and failed); no result/confirmation is forged.
    assert.equal(h.texts.filter(text => text === approvalPrompt('bash', 'x')).length, 1)
    assert.ok(h.texts.includes('[发送失败] 消息未送达。'))
    assert.ok(!h.texts.includes(APPROVAL_REJECTED_TEXT))
  } finally {
    await h.close()
  }
})

test('questionnaire pages, labels, custom answer and final host shape', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const questions = [
      { id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: 'Anything else?', options: [] },
    ]
    const { promise } = h.question({ questions })
    await h.settle()
    assert.equal(h.texts.at(-1), questionPrompt({
      page: 1,
      pages: 2,
      question: 'Pick one',
      options: ['A', 'B'],
    }))
    assertNoFooter(h.texts.at(-1))

    await h.inputText('1')
    assert.equal(h.texts.at(-1), questionPrompt({
      page: 2,
      pages: 2,
      question: 'Anything else?',
      options: [],
    }))
    await h.inputText('/reply custom text')
    assert.deepEqual(await promise, {
      answers: [
        { id: 'q1', selected: ['A'] },
        { id: 'q2', selected: [], custom: 'custom text' },
      ],
    })
    assert.equal(h.texts.length, start + 2)
  } finally {
    await h.close()
  }
})

test('invalid questionnaire input returns one guidance bubble and does not resend the page', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const { promise } = h.question({
      questions: [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }],
    })
    await h.settle()
    await h.inputText('A') // option text is not accepted
    assert.deepEqual(h.texts.slice(start), [
      questionPrompt({ page: 1, pages: 1, question: 'Pick', options: ['A', 'B'] }),
      QUESTION_GUIDE.optionsFirst,
    ])
    await h.inputText('1,2 text')
    assert.equal(h.texts.at(-1), QUESTION_GUIDE.optionsFirst)

    await h.inputText('1')
    assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['A'] }] })
  } finally {
    await h.close()
  }
})

test('questionnaire first-page /esc rejects ASK_CANCELLED and emits one confirm', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const { promise } = h.question({
      questions: [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }],
    })
    await h.settle()
    const rejection = rejectOf(promise)
    await h.inputText('/esc')
    const error = await rejection
    assert.equal(error.name, 'UserQuestionError')
    assert.equal(error.code, 'ASK_CANCELLED')
    assert.equal(h.texts.at(-1), QUESTION_CANCELLED_TEXT)
    assert.equal(h.texts.length, start + 2)
  } finally {
    await h.close()
  }
})

test('questionnaire later-page /esc goes back, clears that answer, and re-prompts', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const questions = [
      { id: 'q1', question: 'First', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: 'Second', options: [{ label: 'C' }, { label: 'D' }] },
    ]
    const { promise } = h.question({ questions })
    await h.settle()
    await h.inputText('1') // first page -> A
    await h.inputText('/esc') // back to page 1, clear A
    assert.equal(h.texts.at(-2), questionBackText(1))
    assert.equal(h.texts.at(-1), questionPrompt({
      page: 1,
      pages: 2,
      question: 'First',
      options: ['A', 'B'],
    }))

    await h.inputText('2') // re-answer page 1 -> B
    await h.inputText('1') // page 2 -> C
    assert.deepEqual(await promise, {
      answers: [
        { id: 'q1', selected: ['B'] },
        { id: 'q2', selected: ['C'] },
      ],
    })
    assert.equal(h.texts.length, start + 5)
  } finally {
    await h.close()
  }
})

test('questionnaire signal abort rejects ASK_ABORTED without a bubble', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const controller = new AbortController()
    const { promise } = h.question({
      questions: [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }],
      signal: controller.signal,
    })
    await h.settle()
    assert.equal(h.texts.length, start + 1)
    const rejection = rejectOf(promise)
    controller.abort()
    const error = await rejection
    assert.equal(error.code, 'ASK_ABORTED')
    await h.settle()
    assert.equal(h.texts.length, start + 1)
  } finally {
    await h.close()
  }
})

test('foreign-agent question is delegated with next() and never prompts', async () => {
  const h = await readyHost()
  try {
    assert.ok(h.agent)
    // 只带 id/session 的外部 agent（整体 shim）：interactions 只按身份比对，不会调用它的方法。
    const foreign = { id: 'foreign', session: h.agent.session } as unknown as Agent
    const start = h.texts.length
    const { promise } = h.question({
      agent: foreign,
      questions: [{ id: 'q1', question: 'Pick', options: [] }],
    })
    const rejection = rejectOf(promise)
    const error = await rejection
    assert.equal(error.code, 'NO_PROVIDER')
    await h.settle()
    assert.equal(h.texts.length, start)
  } finally {
    await h.close()
  }
})

test('questionnaire prompt send failure fail-closes with ASK_CANCELLED', async () => {
  const h = await readyHost()
  try {
    h.backend.failNext(1)
    const { promise } = h.question({
      questions: [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }],
    })
    const error = await rejectOf(promise)
    assert.equal(error.code, 'ASK_CANCELLED')
    await h.settle()
    assert.ok(h.texts.includes('[发送失败] 消息未送达。'))
  } finally {
    await h.close()
  }
})

test('approval and questionnaire share one FIFO queue', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const approval = h.approval({ toolName: 'bash' })
    const question = h.question({
      questions: [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }],
    })
    await h.settle()
    assert.equal(h.texts.at(-1), approvalPrompt('bash'))

    await h.inputText('允许')
    assert.equal(await approval.promise, 'allowed-once')
    await h.settle()
    assert.equal(h.texts.at(-1), questionPrompt({
      page: 1,
      pages: 1,
      question: 'Pick',
      options: ['A'],
    }))
    await h.inputText('1')
    assert.deepEqual(await question.promise, { answers: [{ id: 'q1', selected: ['A'] }] })
    assert.equal(h.texts.length, start + 2)
  } finally {
    await h.close()
  }
})

test('questionnaire guidance uses all four has-options/page variants', async () => {
  const cases = [
    {
      name: 'optionsFirst',
      questions: [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }],
      before: [],
      expected: QUESTION_GUIDE.optionsFirst,
    },
    {
      name: 'optionsLater',
      questions: [
        { id: 'q1', question: 'One', options: [{ label: 'A' }] },
        { id: 'q2', question: 'Two', options: [{ label: 'B' }] },
      ],
      before: ['1'],
      expected: QUESTION_GUIDE.optionsLater,
    },
    {
      name: 'noOptionsFirst',
      questions: [{ id: 'q1', question: 'Free', options: [] }],
      before: [],
      expected: QUESTION_GUIDE.noOptionsFirst,
    },
    {
      name: 'noOptionsLater',
      questions: [
        { id: 'q1', question: 'One', options: [{ label: 'A' }] },
        { id: 'q2', question: 'Free', options: [] },
      ],
      before: ['1'],
      expected: QUESTION_GUIDE.noOptionsLater,
    },
  ]

  for (const item of cases) {
    const h = await readyHost()
    try {
      const { promise } = h.question({ questions: item.questions })
      promise.catch(() => {})
      await h.settle()
      for (const answer of item.before) await h.inputText(answer)
      await h.inputText('not an answer')
      assert.equal(h.texts.at(-1), item.expected, item.name)
    } finally {
      await h.close()
    }
  }
})

test('a quoted approval answer is the body itself; the quote bubble is ignored (media.md §4.2)', async () => {
  const h = await readyHost()
  try {
    const { promise } = h.approval({ toolName: 'bash' })
    await h.settle()
    await h.inputText('允许', '> 引用上下文')
    assert.equal(await promise, 'allowed-once')
  } finally {
    await h.close()
  }
})

test('an approval body that itself starts with > lines is not an answer (no quote stripping)', async () => {
  const h = await readyHost()
  try {
    const start = h.texts.length
    const { promise } = h.approval({ toolName: 'bash' })
    await h.settle()
    await h.inputText('> 引用上下文\n\n允许')
    assert.deepEqual(h.texts.slice(start + 1), [APPROVAL_INVALID_TEXT, approvalPrompt('bash')])
    await h.inputText('允许')
    assert.equal(await promise, 'allowed-once')
  } finally {
    await h.close()
  }
})

test('a quoted questionnaire answer is the body itself; the quote bubble is ignored', async () => {
  const h = await readyHost()
  try {
    const { promise } = h.question({
      questions: [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }],
    })
    await h.settle()
    await h.inputText('1', '> 引用上下文')
    assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['A'] }] })
  } finally {
    await h.close()
  }
})

test('custom questionnaire answer can be multiline', async () => {
  const h = await readyHost()
  try {
    const { promise } = h.question({
      questions: [{ id: 'q1', question: 'Free', options: [] }],
    })
    await h.settle()
    await h.inputText('/reply first line\nsecond line')
    assert.deepEqual(await promise, {
      answers: [{ id: 'q1', selected: [], custom: 'first line\nsecond line' }],
    })
  } finally {
    await h.close()
  }
})

test('close with a pending approval settles it as cancelled', async () => {
  const h = await readyHost()
  const { promise } = h.approval({ toolName: 'bash' })
  await h.settle()
  await h.close()
  assert.equal(await promise, 'cancelled')
})
