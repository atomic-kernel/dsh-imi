import test from 'node:test'
import assert from 'node:assert/strict'

import { autoAnswerCua, isApprovalQuestion, parseQuestionAnswer } from '../dist/src/interactions/parse.js'
import { formatQuestionPage, guidanceFor } from '../dist/src/interactions/texts.js'
import { createHarness, flush } from './interactions-helpers.js'
import type { AskUserQuestionItem } from '../src/interactions/parse.js'

/** DSH cua 的三种确认（dsh-cua 0.3.0-rc.4 的 id / 选项 / intent）。 */
const APP_ACCESS: AskUserQuestionItem = {
  id: 'cua-app-access',
  question: 'Allow computer use to launch if needed, read, capture, and control Notepad?',
  options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
  intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
}
const SYSTEM_INPUT: AskUserQuestionItem = {
  id: 'cua-system-input',
  question: 'Allow requests to use the system mouse and keyboard?',
  options: [{ label: 'Allow' }, { label: 'Deny' }],
  intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
}
const FIRST_USE: AskUserQuestionItem = {
  id: 'cua-first-use',
  question: 'New feature: computer use',
  options: [{ label: 'Got it' }],
}
const ORDINARY: AskUserQuestionItem = { id: 'q', question: 'Lunch?', options: [{ label: 'A' }, { label: 'B' }] }

test('autoAnswerCua: approvals take intent.approve, the notice takes its only option; anything else is left to the user', () => {
  assert.deepEqual(autoAnswerCua([APP_ACCESS]), { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
  assert.deepEqual(autoAnswerCua([SYSTEM_INPUT]), { answers: [{ id: 'cua-system-input', selected: ['Allow'] }] })
  assert.deepEqual(autoAnswerCua([FIRST_USE]), { answers: [{ id: 'cua-first-use', selected: ['Got it'] }] })

  for (const questions of [[ORDINARY], [APP_ACCESS, ORDINARY], [{ id: 'cua-odd', question: '?', options: [{ label: 'A' }, { label: 'B' }] }], []]) {
    assert.equal(autoAnswerCua(questions), null, JSON.stringify(questions))
  }
})

test('danger-full-access on: cua confirmations of the main agent are answered without a prompt', async () => {
  let on = true
  const h = createHarness({ main: { id: 'main' }, getDangerFullAccess: () => on })

  assert.deepEqual(await h.question({ agent: h.main, questions: [APP_ACCESS] }), {
    answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }],
  })
  assert.deepEqual(await h.question({ agent: h.main, questions: [FIRST_USE] }), {
    answers: [{ id: 'cua-first-use', selected: ['Got it'] }],
  })
  assert.equal(h.interactions.isActive(), false)
  assert.deepEqual(h.machine.sendTexts, [])

  // 开关关掉后照常转给用户；非 cua 的提问不受开关影响；其它 agent 仍然 next()。
  on = false
  const forwarded = h.question({ agent: h.main, questions: [APP_ACCESS] })
  await flush()
  assert.equal(h.interactions.isActive(), true)
  on = true
  let nextCalls = 0
  const next = async () => { nextCalls += 1; return { answers: [] } }
  await h.question({ agent: { id: 'sub' }, questions: [APP_ACCESS] }, next)
  assert.equal(nextCalls, 1)
  await h.interactions.handleInput('/esc')
  await assert.rejects(forwarded)
  const ordinary = h.question({ agent: h.main, questions: [ORDINARY] }, next)
  await flush()
  assert.equal(h.machine.sendTexts.at(-1), '[问卷] (1/1) Lunch?\n1. A\n2. B\n/reply <自定义回答>')
  await h.interactions.handleInput('1')
  assert.deepEqual(await ordinary, { answers: [{ id: 'q', selected: ['A'] }] })
  assert.equal(nextCalls, 1)

  // 整批不全是 cua 题时不代答，照常逐页转给用户。
  const mixed = h.question({ agent: h.main, questions: [APP_ACCESS, ORDINARY] })
  await flush()
  assert.equal(h.interactions.isActive(), true)
  assert.equal(h.machine.sendTexts.at(-1), '[问卷] (1/2) Allow computer use to launch if needed, read, capture, and control Notepad?\n1. Allow for this session\n2. Deny')
  await h.interactions.handleInput('1')
  await h.interactions.handleInput('1')
  assert.deepEqual(await mixed, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }, { id: 'q', selected: ['A'] }] })
})

test('approval-intent questions show no /reply line and reject /reply; a number answers, /esc cancels', async () => {
  assert.equal(isApprovalQuestion(APP_ACCESS), true)
  assert.equal(isApprovalQuestion(ORDINARY), false)
  assert.equal(isApprovalQuestion(undefined), false)
  assert.equal(formatQuestionPage(APP_ACCESS, 0, 1),
    '[问卷] (1/1) Allow computer use to launch if needed, read, capture, and control Notepad?\n1. Allow for this session\n2. Deny')
  assert.equal(formatQuestionPage(ORDINARY, 0, 1), '[问卷] (1/1) Lunch?\n1. A\n2. B\n/reply <自定义回答>')
  assert.equal(guidanceFor(APP_ACCESS, true), '请回复选项序号；/esc 拒绝。')
  assert.equal(guidanceFor(APP_ACCESS, false), '请回复选项序号；/esc 拒绝。')
  assert.equal(parseQuestionAnswer('/reply 允许', APP_ACCESS), null)
  assert.equal(parseQuestionAnswer('1', APP_ACCESS)?.kind, 'index')
  assert.equal(parseQuestionAnswer('/reply ok', ORDINARY)?.kind, 'reply')

  const h = createHarness()
  const answered = h.question({ agent: h.main, questions: [APP_ACCESS] })
  await flush()
  assert.equal(h.machine.sendTexts[0], formatQuestionPage(APP_ACCESS, 0, 1))
  await h.interactions.handleInput('/reply 允许')
  assert.equal(h.machine.sendTexts.at(-1), '请回复选项序号；/esc 拒绝。')
  assert.equal(h.interactions.isActive(), true)
  await h.interactions.handleInput('1')
  assert.deepEqual(await answered, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })

  const cancelled = h.question({ agent: h.main, questions: [APP_ACCESS] })
  await flush()
  await h.interactions.handleInput('/esc')
  await assert.rejects(cancelled, (error: unknown) => (error as { code?: string }).code === 'ASK_CANCELLED')
  assert.equal(h.machine.sendTexts.at(-1), '[问卷] 已取消。')
})
