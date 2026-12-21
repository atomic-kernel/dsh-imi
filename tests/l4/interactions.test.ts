// L4 black-box: approval interaction (allow path is covered by output-flow).
//
// The test process is the IM user; the model side is scripted. Only bubble
// texts and the model-visible tool results are asserted.

import test from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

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

function approvalTarget(label: string) {
  return `${process.env.HOME}/.dsh-imi-l4-${label}-${process.pid}-${Date.now()}.txt`
}

function approvalCall(target: string, id: string, justification: string) {
  return toolCall(
    'bash',
    {
      command: `printf approved > ${target} && printf approved-output`,
      description: 'Write approval marker outside workspace',
      sandbox_permissions: 'danger-full-access',
      justification,
    },
    { id },
  )
}

function toolTexts(request: ModelRequest): string[] {
  return (request?.messages ?? [])
    .filter(message => message.role === 'tool')
    .flatMap(message => (Array.isArray(message.content) ? message.content : []))
    .filter((block): block is RequestTextBlock => block?.type === 'text')
    .map(block => block.text)
}

test('approval deny returns a tool error and still lets the turn finish', { timeout: 90_000 }, async () => {
  const target = approvalTarget('deny')
  const h = await startHarness({ permissionPreset: 'workspace-write', toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(approvalCall(target, 'approval-deny', 'deny path'), { parts: [text('after-deny')] })
    await h.say('go')
    const prompt = await h.bubbles.waitFor(includes('[审批] bash'))
    assert.equal(footerStatus(prompt), null)

    await h.input('拒绝')
    await h.bubbles.waitFor(includes('after-deny'))
    const result = h.bubbles.find(includes('[工具结果] bash'))
    assert.ok(result)
    assert.equal(result.includes('[工具执行失败]'), true)
    assert.equal(h.bubbles.countOf(includes('[审批] bash')), 1)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)

    assert.equal(toolTexts(h.model.chatAt(1)).some(value => /rejected|reject/i.test(value)), true)
  } finally {
    await rm(target, { force: true }).catch(() => {})
    await h.close()
  }
})

test('approval invalid reply gets a fixed correction and re-sends the prompt without a new model request', { timeout: 90_000 }, async () => {
  const target = approvalTarget('invalid')
  const h = await startHarness({ permissionPreset: 'workspace-write', toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(approvalCall(target, 'approval-invalid', 'invalid path'), { parts: [text('after-invalid')] })
    await h.say('go')
    await h.bubbles.waitFor(includes('[审批] bash'))

    await h.input('maybe')
    await h.bubbles.waitFor(includes('无效回复。请回复“允许”或“拒绝”；/esc 拒绝。'))
    assert.equal(h.bubbles.countOf(includes('[审批] bash')), 2)
    assert.equal(h.model.chats().length, 1)

    await h.input('允许')
    await h.bubbles.waitFor(includes('after-invalid'))
    assert.equal(h.model.chats().length, 2)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
  } finally {
    await rm(target, { force: true }).catch(() => {})
    await h.close()
  }
})

test('approval /esc denies the request and emits the fixed denial bubble', { timeout: 90_000 }, async () => {
  const target = approvalTarget('esc')
  const h = await startHarness({ permissionPreset: 'workspace-write', toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(approvalCall(target, 'approval-esc', 'esc path'), { parts: [text('after-approval-esc')] })
    await h.say('go')
    await h.bubbles.waitFor(includes('[审批] bash'))

    await h.input('/esc')
    await h.bubbles.waitFor(includes('[审批] 已拒绝。'))
    await h.bubbles.waitFor(includes('after-approval-esc'))

    const result = h.bubbles.find(includes('[工具结果] bash'))
    assert.equal(result?.includes('[工具执行失败]'), true)
    assert.equal(h.bubbles.countOf(isIdleMarker), 1)
    assert.equal(h.user.count, 0)
  } finally {
    await rm(target, { force: true }).catch(() => {})
    await h.close()
  }
})

test('a failed approval prompt is fail-closed: one fixed failure bubble, no forged answer', { timeout: 90_000 }, async () => {
  const target = approvalTarget('fail-prompt')
  const h = await startHarness({ permissionPreset: 'workspace-write', toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(approvalCall(target, 'approval-fail-prompt', 'failed prompt'), {
      parts: [text('after-failed-prompt')],
    })
    h.setSendHandler(value => !value.startsWith('[审批]'))

    await h.say('go')
    await h.bubbles.waitFor(includes('[发送失败] 消息未送达。'))
    await h.bubbles.waitFor(includes('after-failed-prompt'))

    assert.equal(h.bubbles.countOf(includes('[发送失败] 消息未送达。')), 1)
    assert.equal(h.bubbles.has(includes('[审批] 已拒绝。')), false)
    assert.equal(h.bubbles.has(includes('[审批] 已允许。')), false)

    const tool = h.model.chatAt(1).messages.find(message => message.role === 'tool')
    assert.ok(tool)
    assert.equal(tool.isError, true)
  } finally {
    await rm(target, { force: true }).catch(() => {})
    await h.close()
  }
})
