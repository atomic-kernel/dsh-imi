// 媒体部件经真实 machine + 真实 render 走到 send（media.md §2.2 / §5）的端到端单测。
// readable 注入为假函数；平台侧（backend）如何拆分不在核心测试范围。

import test from 'node:test'
import assert from 'node:assert/strict'

import { render } from '../dist/src/output/render.js'
import { createHarness, type Harness } from './output-helpers.js'
import type { ReadableFn } from '../src/output/render.js'

const PNG = '/tmp/a.png'
const PDF = '/tmp/x.pdf'
const readable: ReadableFn = path => path === PNG || path === PDF
const text = (value: string) => ({ type: 'text' as const, text: value })

function mediaHarness(readableFn?: ReadableFn, outputIntervalSec = 0): Harness {
  return createHarness({
    toolSettleDelayMs: 0, outputIntervalSec, agentStatus: 'running', render, readable: readableFn,
    prefsSnapshot: () => ({ showTools: { pattern: /.*/ }, showToolsResult: { pattern: /.*/ }, separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎' }),
  })
}

test('media: an inline image in the assistant body is sent in place, footer merged into the last text', async () => {
  const h = mediaHarness(readable)
  h.turnStart()
  h.stepStart()
  h.assistantMessage({ text: '结果如下：\n![](/tmp/a.png)\n以上' })
  await h.settle()
  assert.deepEqual(h.bubbles, [[text('结果如下：'), { type: 'image', path: PNG }, text('以上\nfooter:running')]])
  assert.deepEqual(h.sent, ['结果如下：\n[图片 未发送]\n以上\nfooter:running'])
})

test('media: present delivers readable Presented paths as file parts right after the tool unit', async () => {
  // 聚合 5s：回合首条 A 立即发（turn/start 零间隔）；第二步的 A 与工具单元进同一个逻辑气泡，间隔到点一起发。
  const h = mediaHarness(readable, 5)
  h.turnStart()
  h.stepStart()
  h.assistantMessage({ text: '先说一句' })
  await h.settle()
  h.stepStart(1, 2)
  h.assistantMessage({ text: '生成好了' })
  h.toolCall({ callId: 'c1', name: 'present', args: '{"files":[{"path":"x.pdf"}]}', step: 2 })
  h.toolResult({ callId: 'c1', text: `Presented ${PDF}`, step: 2 })
  await h.settle()
  h.clock.advance(5000)
  await h.settle()
  assert.equal(h.bubbles.length, 2)
  assert.deepEqual(h.bubbles[1], [
    text('生成好了\n〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎\n[present] 1 个文件\n/tmp/x.pdf'),
    { type: 'file', path: PDF, name: 'x.pdf' },
    text('\nfooter:running'),
  ])
})

test('media: paths unreadable on the host stay text (default readable: statSync)', async () => {
  const h = mediaHarness()
  h.turnStart()
  h.stepStart()
  h.assistantMessage({ text: '看 ![](/nonexistent/a.png) 这张' })
  await h.settle()
  assert.deepEqual(h.bubbles, [[text('看 ![](/nonexistent/a.png) 这张\nfooter:running')]])
})
