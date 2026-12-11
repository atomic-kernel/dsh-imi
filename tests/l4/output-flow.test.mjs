// L4 black-box: output-flow through the frozen harness API only.
//
// The test operates one input call and one bubble callback. It never imports
// the repository `src/` tree or DSH internals.

import test from 'node:test'
import assert from 'node:assert/strict'

import { rm } from 'node:fs/promises'

import { startHarness } from './harness.mjs'

const FOOTER = /^ctx .+ · (running|idle) · .+ tps · ttft .+$/mu

function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      let matched = false
      try {
        matched = predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (matched) {
        resolve()
        return
      }
      if (Date.now() >= deadline) {
        reject(new Error('L4 output-flow wait timed out'))
        return
      }
      setTimeout(tick, intervalMs)
    }
    tick()
  })
}

test('one input produces the assistant text and a footer', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    const bubbles = []
    h.onBubble(text => bubbles.push(text))

    let sawUserText = false
    const off = h.model.onRequest(request => {
      if (request.purpose === 'session-title' || request.purpose === 'compaction') {
        request.respond({ parts: [] })
        return
      }
      sawUserText = JSON.stringify(request.messages).includes('hello')
      request.respond({
        parts: [{ type: 'text', text: '你好，L4。' }],
        usage: { inputTokens: 1, outputTokens: 1 },
      })
    })

    try {
      await h.input('hello')
      await waitFor(() => bubbles.some(text => text.includes('你好，L4。')))

      const bubble = bubbles.find(text => text.includes('你好，L4。'))
      assert.equal(sawUserText, true)
      assert.match(bubble, /你好，L4。/u)
      assert.match(bubble, FOOTER)
    } finally {
      off()
    }
  } finally {
    await h.close()
  }
})

test('a tool call and its result reach the next model request and final text', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    const bubbles = []
    h.onBubble(text => bubbles.push(text))

    let chatRequests = 0
    let secondRequestHasToolResult = false
    const off = h.model.onRequest(request => {
      if (request.purpose !== undefined) {
        request.respond({ parts: [] })
        return
      }
      chatRequests += 1
      if (chatRequests === 1) {
        request.respond({
          parts: [{
            type: 'toolCall',
            name: 'bash',
            arguments: JSON.stringify({ command: 'printf tool-ok', description: 'Print tool output' }),
            id: 'call-tool-1',
          }],
          usage: { inputTokens: 1, outputTokens: 1 },
        })
        return
      }
      secondRequestHasToolResult = request.messages.some(message =>
        message.role === 'tool'
        && message.toolCallId === 'call-tool-1'
        && message.content?.some(block => block.type === 'text' && block.text === 'tool-ok'))
      request.respond({
        parts: [{ type: 'text', text: 'after-tool' }],
        usage: { inputTokens: 2, outputTokens: 1 },
      })
    })

    try {
      await h.input('run the tool')
      await waitFor(() => bubbles.some(text => text.includes('after-tool')))

      assert.equal(chatRequests >= 2, true)
      assert.equal(secondRequestHasToolResult, true)
      assert.equal(
        bubbles.some(text => text.includes('[bash]') && text.includes('tool-ok')),
        true,
      )
      assert.equal(
        bubbles.some(text => text.includes('[工具结果] bash') && text.includes('tool-ok')),
        true,
      )
      assert.match(bubbles.find(text => text.includes('after-tool')), FOOTER)
    } finally {
      off()
    }
  } finally {
    await h.close()
  }
})

test('workspace-write bash approval blocks the run until the user allows', { timeout: 90_000 }, async () => {
  const outerHome = process.env.HOME
  const target = `${outerHome}/.dsh-imi-l4-approval-${process.pid}.txt`
  const h = await startHarness({ permissionPreset: 'workspace-write', toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    const bubbles = []
    h.onBubble(text => bubbles.push(text))

    let chatRequests = 0
    let secondRequestHasToolResult = false
    const off = h.model.onRequest(request => {
      if (request.purpose !== undefined) {
        request.respond({ parts: [] })
        return
      }
      chatRequests += 1
      if (chatRequests === 1) {
        request.respond({
          parts: [{
            type: 'toolCall',
            name: 'bash',
            arguments: JSON.stringify({
              command: `printf approved > ${target} && printf approved`,
              description: 'Write approval marker outside workspace',
              sandbox_permissions: 'danger-full-access',
              justification: 'Need to write an approval marker outside the workspace',
            }),
            id: 'call-approval-1',
          }],
          usage: { inputTokens: 1, outputTokens: 1 },
        })
        return
      }
      secondRequestHasToolResult = request.messages.some(message =>
        message.role === 'tool'
        && message.toolCallId === 'call-approval-1'
        && message.content?.some(block => block.type === 'text' && block.text === 'approved'))
      request.respond({
        parts: [{ type: 'text', text: 'approval-done' }],
        usage: { inputTokens: 2, outputTokens: 1 },
      })
    })

    try {
      await h.input('write outside the workspace')
      await waitFor(() => bubbles.some(text => text.startsWith('[审批] bash')))
      assert.equal(chatRequests, 1)

      await h.input('允许')
      await waitFor(() => bubbles.some(text => text.includes('approval-done')))

      assert.equal(secondRequestHasToolResult, true)
      assert.match(bubbles.find(text => text.includes('approval-done')), FOOTER)
    } finally {
      off()
      await rm(target, { force: true }).catch(() => {})
    }
  } finally {
    await h.close()
  }
})
