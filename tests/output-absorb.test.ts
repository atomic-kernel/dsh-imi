// >0 间隔 FIFO 回填与 call 截止正向用例（fifo-restructure §7.2）：
// B 入 FIFO 后、flush 前并入对应 result；A 已有工具段的 result 同样回填；
// A 入 FIFO 后到达的同 step call 不并入、建独立 B（防回插：块序 = 事件到达序）。
// 含 P1-3（FIFO 居留 B 仅回填，不重复入队）与 P1-4（step/end 双容器扫描）锚点、
// §7.1 最脆弱点（flush 后 result 必产 C、原块文本不变）、/show-* 两类生效时机。

import test from 'node:test'
import assert from 'node:assert/strict'
import type { RenderPrefs } from '../src/output/render.js'
import { createHarness, type BlockView, type HarnessOptions } from './output-helpers.js'

const labels = (block: BlockView): string => {
  if (block.kind === 'assistant') {
    const segments = (block.segments ?? []).map(s => `+${s.name}${s.result ? '=r' : ''}`).join('')
    return `A[${block.text ?? ''}${segments}]`
  }
  if (block.kind === 'tool') {
    if (block.unfinished === true) return `W[${block.name}]`
    return block.result ? `B[${block.name}+r]` : `B[${block.name}~${block.callId}]`
  }
  if (block.kind === 'result') return `C[${block.name}${block.callId ? `~${block.callId}` : ''}]`
  if (block.kind === 'async') return `N[${block.text}]`
  return block.text ?? String(block.kind)
}

// 生效 >0 的起点：只发 step/start（无 turn 零间隔原因），interval 5、窗口 500。
const setup = (options: HarnessOptions = {}) => createHarness({
  agentStatus: 'running',
  outputIntervalSec: 5,
  toolSettleDelayMs: 500,
  render: labels,
  ...options,
})

test('a late same-step call after A entered the FIFO creates an independent B (no re-insertion)', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.clock.advance(500) // 窗口到期：A 迁入 FIFO（live）
  await h.settle()
  assert.equal(h.inspect().fifo.length, 1)
  assert.equal(h.inspect().fifo[0].live, true)
  assert.equal(h.inspect().fifo[0].segments, 0)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // A 已入 FIFO：不并入，建独立 B
  assert.equal(h.inspect().fifo[0].segments, 0) // A 无该 call 段（块序 = 事件到达序）
  assert.equal(h.inspect().window[0].kind, 'tool') // B 开窗等待
  assert.equal(h.warnings.length, 0) // 建 B 是正常路径，不告警
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'r' }) // result 并入 B 并立即入 FIFO
  assert.equal(h.inspect().window.length, 0)
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['A[hello]\n\nB[bash+r]\nfooter:running'])
})

test('a result backfills the segment of a FIFO-resident A in place: no re-entry', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // window 期并入 A
  h.clock.advance(500) // 窗口到期：A 带段（无结果）迁入 FIFO
  await h.settle()
  assert.equal(h.inspect().fifo.length, 1)
  assert.equal(h.inspect().fifo[0].segments, 1)
  // call 并入截止于 FIFO 入队；result 回填资格到 flush——A 原地回填、不迁移、不重入队。
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'r' })
  assert.equal(h.inspect().fifo.length, 1)
  assert.equal(h.inspect().window.length, 0)
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['A[hello+bash=r]\nfooter:running'])
})

test('anti-re-insertion (window expiry): a call after N queued outputs [A, N, B]', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.clock.advance(500) // A 窗口到期入 FIFO
  await h.settle()
  h.userMessage({ id: 'n1', source: 'tool-jobs', text: 'n' }) // N 入 FIFO（flush 前）
  assert.equal(h.inspect().fifo.length, 2)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // 晚于 N 入队的 call：不并入居留 A
  assert.equal(h.inspect().fifo[0].segments, 0)
  h.clock.advance(500) // B 窗口到期入 FIFO（结果未到：call-only 标 callId）
  await h.settle()
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['A[hello]\n\nN[n]\n\nB[bash~c1]\nfooter:running'])
})

test('anti-re-insertion (order-preserving drain): N drains the window A first, then the call builds B', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' }) // A 在窗口
  h.userMessage({ id: 'n1', source: 'tool-jobs', text: 'n' }) // 保序：N 入 FIFO 前先收 A
  assert.equal(h.inspect().window.length, 0)
  assert.equal(h.inspect().fifo.length, 2)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // call 晚于 N 入队：不并入居留 A
  assert.equal(h.inspect().fifo[0].segments, 0)
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'r' }) // result 先到变体：B 完整卡
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['A[hello]\n\nN[n]\n\nB[bash+r]\nfooter:running'])
})

test('toolSettleDelayMs=0 with interval >0: segmentless A, independent Bs, backfill before flush, C after', async () => {
  const h = createHarness({
    agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0, render: labels,
  })
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' }) // 创建即入 FIFO（无窗口段）
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // A 已 FIFO 居留：建独立 B（即刻入 FIFO）
  h.toolCall({ turn: 1, step: 1, callId: 'c2', name: 'grep' })
  assert.equal(h.inspect().fifo.length, 3)
  assert.equal(h.inspect().fifo[0].segments, 0) // A 无工具段（call 并入即刻截止）
  assert.equal(h.inspect().window.length, 0)
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'r' }) // c1：B 定稿前回填完整卡（无 callId）
  assert.equal(h.inspect().fifo[1].hasResult, true)
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['A[hello]\n\nB[bash+r]\n\nB[grep~c2]\nfooter:running'])
  h.toolResult({ turn: 1, step: 1, callId: 'c2', text: 'late' }) // c2：B 已定稿，按 C
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent.slice(1), ['C[grep~c2]\nfooter:running'])
})

test('B in the FIFO takes its result in place: no re-entry, one full card without callId', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  h.clock.advance(500) // B 迁入 FIFO（call-only 等待中）
  await h.settle()
  assert.equal(h.inspect().fifo.length, 1)
  assert.equal(h.inspect().fifo[0].hasResult, false)
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'r' })
  // P1-3 锚点：owner 已在 FIFO → 仅回填，不重复入队、不迁移。
  assert.equal(h.inspect().fifo.length, 1)
  assert.equal(h.inspect().fifo[0].hasResult, true)
  assert.equal(h.inspect().window.length, 0)
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['B[bash+r]\nfooter:running'])
})

test('a result after the flush that sealed its owner becomes C with the callId', async () => {
  const h = createHarness({
    agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0, render: labels,
  })
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // 创建即入 FIFO
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['B[bash~c1]\nfooter:running'])
  const sealed = h.sent[0]
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'late' })
  await h.settle()
  // §7.1 最脆弱点：flush 后 result 必产 C；原块文本不变。C 在 >0 下随下一次 flush 出。
  assert.equal(h.sent[0], sealed)
  assert.equal(h.sent.length, 1)
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['B[bash~c1]\nfooter:running', 'C[bash~c1]\nfooter:running'])
})

test('a FIFO-resident A does not absorb calls from another step; a B is created instead', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.clock.advance(500) // A（step 1）迁入 FIFO
  await h.settle()
  h.stepStart(1, 2)
  h.toolCall({ turn: 1, step: 2, callId: 'c2', name: 'grep' })
  // FIFO 居留本身即截止（见首个用例）；本条与下一条 window 变体
  // 共同锚定「范围仅同 turn/step」的 scope 语义不被 FIFO 截止吞掉。
  assert.equal(h.inspect().fifo[0].segments, 0)
  assert.equal(h.inspect().window[0].kind, 'tool')
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['A[hello]\n\nB[grep~c2]\nfooter:running'])
})

test('a window-resident A does not absorb calls from another step (scope anchor): B and a warn', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.toolCall({ turn: 1, step: 2, callId: 'c2', name: 'grep' }) // 未来 step：scope 不匹配
  assert.equal(h.inspect().window[0].segments, 0) // 未并入：范围仅同 turn/step（window 期判据）
  assert.equal(h.inspect().window[1].kind, 'tool')
  assert.ok(h.warnings.some(args => String(args[0]).includes('outside A turn/step window')))
  h.clock.advance(500) // 两块同刻到期：A（创建在前）先入 FIFO
  await h.settle()
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['A[hello]\n\nB[grep~c2]\nfooter:running'])
})

test('step/end marks a FIFO-resident resultless B as unfinished (dual-container scan, P1-4 anchor)', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  h.clock.advance(500) // B 迁入 FIFO，仍无结果
  await h.settle()
  assert.equal(h.inspect().fifo.length, 1)
  h.stepEnd(1, 1)
  assert.equal(h.inspect().fifo.length, 1) // 仅标记，不重复迁移
  assert.equal(h.inspect().fifo[0].unfinished, true)
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['W[bash]\nfooter:running'])
})

test('a trailing empty-rendered B is dropped at flush and does not affect the bubble', async () => {
  const h = setup({ render: block => (block.kind === 'tool' ? '' : labels(block)) })
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.clock.advance(500) // A 迁入 FIFO
  await h.settle()
  h.stepStart(1, 2)
  h.toolCall({ turn: 1, step: 2, callId: 'c2', name: 'bash' }) // B（渲染为空）
  h.clock.advance(500) // B 迁入 FIFO
  await h.settle()
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['A[hello]\nfooter:running']) // 空块不进发送链
})

test('/show-* takes effect at flush for A/B (live) and at creation for C (sealed)', async () => {
  let hidden = false
  const h = createHarness({
    agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0,
    prefsSnapshot: (): RenderPrefs & { hidden?: boolean } => (hidden ? { hidden: true } : {}),
    render: (block, prefs: RenderPrefs & { hidden?: boolean }) => (prefs.hidden ? '' : labels(block)),
  })
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // B 入 FIFO（live）
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent, ['B[bash~c1]\nfooter:running']) // owner 定稿，其后 result → C
  hidden = false // C 创建时可见：sealed 文本此刻定格
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'late' })
  await h.settle()
  hidden = true // 聚合等待期隐藏：只影响 live 项
  h.toolCall({ turn: 1, step: 1, callId: 'c2', name: 'grep' }) // B2 入 FIFO（live）
  h.clock.advance(5000)
  await h.settle()
  // C 的创建时快照不受 flush 时 /show-* 影响；live B2 用 flush 时偏好被隐藏丢弃。
  assert.deepEqual(h.sent, ['B[bash~c1]\nfooter:running', 'C[bash~c1]\nfooter:running'])
})

test('0→>0 switch: after setOutputInterval(5) new blocks wait in the FIFO and absorb', async () => {
  const h = createHarness({
    agentStatus: 'running', outputIntervalSec: 0, toolSettleDelayMs: 0, render: labels,
  })
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // 生效 0：立即定稿
  await h.settle()
  assert.deepEqual(h.sent.map(text => text.split('\n')[0]), ['B[bash~c1]'])
  h.machine.setOutputInterval(5) // 0→>0：restart 不 flush，FIFO 空
  h.toolCall({ turn: 1, step: 1, callId: 'c2', name: 'grep' })
  assert.equal(h.inspect().fifo.length, 1) // live 等待，不立即 flush
  h.toolResult({ turn: 1, step: 1, callId: 'c2', text: 'r' }) // FIFO 居留 B 并入 result
  h.clock.advance(5000)
  await h.settle()
  assert.deepEqual(h.sent.map(text => text.split('\n')[0]), ['B[bash~c1]', 'B[grep+r]'])
})

test('idle with a FIFO-resident B (no step/end observed): call-only card with idle footer, not the hadB branch', async () => {
  const h = setup()
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' })
  h.clock.advance(500) // B 迁入 FIFO：无结果、未观察 step/end
  await h.settle()
  assert.equal(h.inspect().window.length, 0)
  assert.equal(h.inspect().fifo.length, 1)
  h.status('idle')
  await h.settle()
  // FIFO 居留 B 不在 hadB 判定内（设计 §3.5）：走 idle footer 聚合，
  // 不出现 hadB 分支的「running footer + D」双气泡形态。
  assert.deepEqual(h.sent, ['B[bash~c1]\nfooter:idle'])
})

test('interval flush leaves window blocks alone; they seal at their own tick afterwards', async () => {
  const h = setup({ outputIntervalSec: 2 })
  h.stepStart(1, 1)
  h.toolCall({ turn: 1, step: 1, callId: 'c1', name: 'bash' }) // B1 开窗到 1500
  h.clock.advance(500) // t=1500：B1 迁入 FIFO，interval 定时器设在 3500
  await h.settle()
  h.clock.advance(1700) // t=3200
  h.assistantMessage({ turn: 1, step: 1, text: 'answer' }) // A 开窗到 3700
  h.clock.advance(300) // t=3500：interval 到点，A 仍在窗口
  await h.settle()
  assert.deepEqual(h.sent, ['B[bash~c1]\nfooter:running'])
  assert.deepEqual(h.inspect().window.map(block => block.kind), ['assistant'])
  h.clock.advance(200) // t=3700：A 自己的 tick 迁移，新 interval 定时器设在 5700
  h.clock.advance(2000)
  await h.settle()
  assert.deepEqual(h.sent.slice(1), ['A[answer]\nfooter:running'])
})
