import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, defaultRender, settle, type BlockView, type Harness, type TurnEndReason } from './output-helpers.js'
import {
  DISCARD_TEXT, IDLE_TEXT, TURN_ABORTED_TEXT, TURN_MAX_TOKENS_TEXT, TURN_UNKNOWN_TEXT, WARN_TEXT,
} from '../dist/src/output/texts.js'

test('step/start drains open A and flushes with running footer after boundary', async () => {
  const h = createHarness({ toolSettleDelayMs: 10_000, render: (block: BlockView) => block.text ?? String(block.kind) })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ turn: 1, step: 1, text: 'hello' })
  h.stepStart(1, 2)
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^hello\nfooter:running$/)
  assert.equal(h.inspect().window.length, 0)
})

test('turn/end does not flush or close A; next turn/start does', async () => {
  const h = createHarness({ toolSettleDelayMs: 10_000, render: (block: BlockView) => block.text ?? String(block.kind) })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ text: 'hello' })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  await h.settle()
  assert.equal(h.sent.length, 0)
  assert.equal(h.inspect().window.length, 1)
  const open = h.inspect().window[0]
  assert.equal(open.kind, 'assistant')
  h.turnStart(2)
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^hello\nfooter:running$/)
})

test('idle with empty FIFO sends D', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [IDLE_TEXT])
})

test('idle flushes FIFO with idle footer instead of D', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 0,
    render: (block: BlockView) => block.text ?? String(block.kind) })
  h.assistantMessage({ text: 'kept' }) // 无零间隔原因：进入 FIFO
  await h.settle()
  assert.equal(h.sent.length, 0)
  h.status('idle')
  await h.settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0], /^kept\nfooter:idle$/)
  assert.ok(!h.sent.some(text => text === IDLE_TEXT))
})

test('idle with an open B flushes with running footer and then D', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 10_000 })
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.status('idle')
  await h.settle()
  assert.ok(h.sent.some(text => text.includes('footer:running')))
  assert.equal(h.sent.at(-1), IDLE_TEXT)
})

test('step/end closes a still-open B as an unfinished-tool block: flushed, timer cleared, no open B left', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 10_000 })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.toolCall({ callId: 'c1', name: 'bash' })
  assert.equal(h.inspect().window.length, 1)
  h.stepEnd(1, 1)
  await h.settle()
  assert.deepEqual(h.sent, ['unfinished-tool:bash\nfooter:running'])
  assert.equal(h.inspect().window.length, 0)
  assert.equal(h.clock.pending(), 0) // 窗口 timer 已清
  assert.ok(h.warnings.some(args => String(args[0]).includes('step/end')))

  // 后续边界不再遇到开放 B；始终没到、step/end 之后才到的结果按非预期工具事件实时输出
  h.stepStart(1, 2)
  await h.settle()
  assert.ok(!h.warnings.some(args => String(args[0]).includes('still open at boundary')))
  h.toolResult({ turn: 1, step: 1, callId: 'c1', text: 'late' })
  await h.settle()
  assert.equal(h.sent.at(-1), 'unexpected-result:bash')
})

test('with interval > 0 the unfinished-tool block waits in the FIFO and folds into the idle bubble', async () => {
  const h = createHarness({ agentStatus: 'running', outputIntervalSec: 5, toolSettleDelayMs: 10_000 })
  h.stepStart(1, 1) // 不发 turn/start：没有 turn 零间隔原因，生效 interval = 5
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.stepEnd(1, 1)
  await h.settle()
  assert.deepEqual(h.sent, [])
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, ['unfinished-tool:bash\nfooter:idle'])
})

test('agent/error is ignored; turn/end error sends one notice with the raw reason', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.agentError(2)
  h.agentError(2)
  await h.settle()
  assert.deepEqual(h.sent, [])
  h.emitSession({
    type: 'turn/end',
    time: h.clock.now(),
    data: { turn: 2, reason: { kind: 'error', error: { message: 'boom', code: 'SERVER' } } },
  })
  h.agentError(1)
  await h.settle()
  assert.deepEqual(h.sent, [
    `${TURN_UNKNOWN_TEXT} {"kind":"error","error":{"message":"boom","code":"SERVER"}}\nfooter:running`,
  ])
})

test('turn/end notices: user abort is INFO; max-tokens and other aborts are WARNING', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 4, reason: { kind: 'max-tokens' } } })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 5, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'signed-out' } } } })
  await h.settle()
  assert.deepEqual(h.sent, [
    `${TURN_ABORTED_TEXT}\nfooter:running`,
    `${TURN_MAX_TOKENS_TEXT}\nfooter:running`,
    `${TURN_UNKNOWN_TEXT} {"kind":"aborted","reason":{"kind":"hook","reason":"signed-out"}}\nfooter:running`,
  ])
})

test('completed turn/end sends no notice', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 6, reason: { kind: 'completed' } } })
  await h.settle()
  assert.deepEqual(h.sent, [])
})

test('non-completed turn/end closes open A first so the notice follows the body', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 10_000, render: (block: BlockView) => block.text ?? String(block.kind) })
  h.turnStart(1)
  h.stepStart(1, 1)
  h.assistantMessage({ text: 'half' })
  h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn: 1, reason: { kind: 'max-tokens' } } })
  await h.settle()
  assert.equal(h.inspect().window.length, 0)
  assert.deepEqual(h.sent, [`half\n\n${TURN_MAX_TOKENS_TEXT}\nfooter:running`])
})

// 保序规则（output-flow §1）：其它块入 FIFO、或发生一次 flush（interval 定时器到点除外）
// 之前，先关闭开放的 A/B；A/B 自己关闭不连带其它 A/B。

const labels = (block: BlockView): string => {
  // 各 kind 的标签；compact / unexpected 不在表内，回落到 kind 本身。
  const table: Record<string, string | undefined> = {
    assistant: `A[${block.text}]`,
    tool: `B[${block.name}${block.result ? '+result' : ''}]`,
    result: `C[${block.name}]`,
    attempt: 'E',
    async: `N[${block.text}]`,
    'turn-end': block.text,
  }
  return table[block.kind] ?? String(block.kind)
}

test('a non-A/B block entering the FIFO closes the open B first: creation order', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels })
  h.stepStart(1, 1)
  h.assistantMessage({ text: 'answer' })
  h.toolCall({ callId: 'c1', name: 'read' }) // 被 A 吸收
  h.clock.advance(600) // A 窗口到期：c1 没有结果，A 先发出
  h.toolCall({ callId: 'c2', name: 'bash' }) // A 已关 → B2 开放
  assert.deepEqual(h.inspect().window.map(block => block.kind), ['tool'])
  await h.settle()
  h.clock.advance(100)
  h.toolResult({ callId: 'c1', text: 'r1' }) // A 已关 → C
  await h.settle()
  assert.deepEqual(h.inspect().window, [])
  // B2 先于 C 入 FIFO，同一个气泡里 B2 在前。
  assert.deepEqual(h.sent, [
    'A[answer]\nfooter:running',
    'B[bash]\n\nC[read]\nfooter:running',
  ])
})

test('a B closing does not close a parallel B: each keeps waiting for its own result', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels })
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.toolCall({ callId: 'c2', name: 'grep' })
  h.clock.advance(100)
  h.toolResult({ callId: 'c1', text: 'r1' })
  await h.settle()
  assert.deepEqual(h.inspect().window.map(block => block.kind), ['tool'])
  h.clock.advance(100)
  h.toolResult({ callId: 'c2', text: 'r2' })
  await h.settle()
  assert.deepEqual(h.sent, [
    'B[bash+result]\nfooter:running',
    'B[grep+result]\nfooter:running',
  ])
})

// 保序规则的唯一例外：B 因 tool/result 关闭时，只连带关闭比它更早创建、仍开放的 B。
// 当前 DSH 按模型调用顺序提交结果，走不到这里；用例直接构造这种顺序，固定兜底行为。
test('a B closed by its result first closes the older B still open (sole exception, newer B untouched)', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels })
  h.toolCall({ callId: 'c1', name: 'bash' }) // B1
  h.toolCall({ callId: 'c2', name: 'grep' }) // B2
  h.toolCall({ callId: 'c3', name: 'read' }) // B3
  h.clock.advance(100)
  h.toolResult({ callId: 'c2', text: 'r2' }) // 宿主违反模型顺序：B2 的结果先到
  await h.settle()
  // B1 先入 FIFO（只有调用信息），B2 带结果在后；更晚的 B3 不受影响，继续等自己的结果。
  assert.deepEqual(h.sent, ['B[bash]\n\nB[grep+result]\nfooter:running'])
  assert.deepEqual(h.inspect().window.map(block => block.kind), ['tool'])
  assert.equal(h.inspect().window[0].hasResult, false)
  h.clock.advance(100)
  h.toolResult({ callId: 'c3', text: 'r3' })
  await h.settle()
  assert.deepEqual(h.sent.slice(1), ['B[read+result]\nfooter:running'])
})

test('user input inside the tool window closes and flushes the open A', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels })
  h.assistantMessage({ text: 'answer' })
  h.machine.inputBegin('m2', { steer: true })
  await h.settle()
  assert.deepEqual(h.inspect().window, [])
  assert.deepEqual(h.sent, ['A[answer]\nfooter:running'])
})

test('user input inside the tool window closes and flushes the open B; its late result becomes C', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels })
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.machine.inputBegin('m2', { steer: true })
  await h.settle()
  assert.deepEqual(h.inspect().window, [])
  assert.deepEqual(h.sent, ['B[bash]\nfooter:running'])
  // 窗口已随用户输入关闭：之后到达的结果没有可回填的 B，按 C 独立输出。
  h.toolResult({ callId: 'c1', text: 'out' })
  await h.settle()
  assert.deepEqual(h.sent, ['B[bash]\nfooter:running', 'C[bash]\nfooter:running'])
})

test('interaction start closes and flushes the open B before the prompt is sent', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels })
  h.toolCall({ callId: 'c1', name: 'bash' })
  const token = h.machine.onInteractionStart()
  await h.settle()
  await h.machine.sendRealtime('[审批] bash')
  h.machine.onInteractionEnd(token)
  await h.settle()
  assert.deepEqual(h.sent, ['B[bash]\nfooter:running', '[审批] bash'])
})

test('compaction start closes and flushes the open A before K_start', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels })
  h.assistantMessage({ text: 'answer' })
  h.compactionStart()
  await h.settle()
  assert.deepEqual(h.sent, ['A[answer]\nfooter:running', 'compact'])
})

test('K_end reports the ctx read at compaction/end, not at summary time', async () => {
  // K_end 等 end 才输出的动机：summary 时刻 ctx 还没反映压缩后的值（research dsh-compaction-events §2.2）。
  let used = 1000
  const h = createHarness({
    agentStatus: 'running',
    ctx: { projection: () => ({ values: { contextPressure: { projectedTokens: used, contextWindow: 8000 } } }) },
    render: block => (block.kind === 'compact' ? `${block.phase}:${block.ctx?.used}` : defaultRender(block)),
  })
  h.compactionStart()
  h.compactionSummary()
  used = 500 // summary 之后、end 之前完成替换
  h.compactionEnd()
  await h.settle()
  assert.deepEqual(h.sent, ['start:1000', 'end:500'])
})

test('/output-interval 0 closes and flushes the open A', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels, outputIntervalSec: 5 })
  h.assistantMessage({ text: 'answer' })
  h.machine.setOutputInterval(0)
  await h.settle()
  assert.deepEqual(h.sent, ['A[answer]\nfooter:running'])
})

test('interval timer tick flushes the FIFO only and leaves an open A inside its window', async () => {
  const h = createHarness({ agentStatus: 'running', render: labels, outputIntervalSec: 2 })
  h.toolCall({ callId: 'c1', name: 'bash' }) // B1 开放到 1500
  h.clock.advance(600) // B1 窗口到期 → 入 FIFO，定时器设在 3600
  await h.settle()
  h.clock.advance(1600) // t=3200
  h.assistantMessage({ text: 'answer' }) // A 开放到 3700
  h.clock.advance(400) // t=3600：定时器到点
  await h.settle()
  assert.deepEqual(h.sent, ['B[bash]\nfooter:running'])
  assert.deepEqual(h.inspect().window.map(block => block.kind), ['assistant'])
})

const endTurn = (h: Harness, turn: number, reason: TurnEndReason) => h.emitSession({ type: 'turn/end', time: h.clock.now(), data: { turn, reason } })

test('idle withdraws unclaimed deliveries only; claimed ones get WARN; prompts precede the idle marker', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.machine.inputBegin('m2', {})
  h.claimed('m2') // 已领取、未可见：不撤回，按丢失处理
  await h.settle()
  const before = h.sent.length
  endTurn(h, 1, { kind: 'blocked' })
  await h.settle()
  assert.deepEqual(h.withdrawn, []) // turn/end 本身不撤回
  // 只有 claimed 未可见的 WARN 和回合结束提示；不再有“blocked 且有 pending”的额外提示。
  assert.equal(h.sent[before], WARN_TEXT)
  assert.ok(h.sent[before + 1].startsWith(TURN_UNKNOWN_TEXT))
  assert.equal(h.sent.length, before + 2)

  h.status('idle')
  await h.settle()
  assert.deepEqual(h.withdrawn, ['m1'])
  assert.deepEqual(h.sent.slice(before + 2), [DISCARD_TEXT, IDLE_TEXT])
  assert.equal(h.inspect().delivery.size, 0)
})

test('idle withdraws however the run ended, including runs without any turn/end', async () => {
  const endings: Array<[string, (h: Harness) => void]> = [
    ['error', h => endTurn(h, 1, { kind: 'error' })],
    ['blocked', h => endTurn(h, 1, { kind: 'blocked' })],
    ['user abort', h => endTurn(h, 1, { kind: 'aborted', reason: { kind: 'user' } })], // /esc 没清到的消息同样撤回
    ['empty run', () => {}], // 没有任何 turn/start、turn/end
  ]
  for (const [label, end] of endings) {
    const h = createHarness({ agentStatus: 'running' })
    h.machine.inputBegin('m1', {})
    end(h)
    await h.settle()
    assert.deepEqual(h.withdrawn, [], label)
    h.status('idle')
    await h.settle()
    assert.deepEqual(h.withdrawn, ['m1'], label)
    assert.equal(h.inspect().delivery.size, 0, label)
  }
})

test('a withdrawn wake anchor gets WARN; its cell is left to the idle marker', async () => {
  // 回合没有 turn/end 就结束（空 run、turn/start 写入失败）：锚点还没被领取。
  const h = createHarness({ agentStatus: 'idle' })
  h.machine.inputBegin('m1', {})
  h.machine.noteDirectWake('m1')
  h.status('running')
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.withdrawn, ['m1'])
  assert.deepEqual(h.sent, [WARN_TEXT, IDLE_TEXT])
})

test('a message already gone from the inbox is left to later host events, without a prompt', async () => {
  // /esc 之后到达的消息已被重新唤醒的新回合领走：remove 返回 false，不删台账、不提示。
  const h = createHarness({ agentStatus: 'running', withdraw: () => false })
  h.machine.inputBegin('m1', {})
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [IDLE_TEXT])
  assert.equal(h.inspect().delivery.size, 1)
  assert.equal(h.warnings.length, 0)
})

test('a throwing withdraw is treated as not withdrawn: idle still completes and keeps the entry', async () => {
  // 宿主 inbox.remove 抛错（如 session.append 被拒）：按未撤回处理，idle 收尾不中断。
  const h = createHarness({ agentStatus: 'running', withdraw: () => { throw new Error('session refused') } })
  h.machine.inputBegin('m1', {})
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [IDLE_TEXT]) // 没有 ERROR_TEXT；idle 标记照常发出
  assert.equal(h.inspect().delivery.size, 1) // 条目保留，留给后续 claimed/discarded
  assert.equal(h.warnings.length, 1)
  assert.equal(h.warnings[0][0], 'withdraw failed')
  // warn 第二参的形状视图：{ id, error }
  assert.equal((h.warnings[0][1] as { id: string }).id, 'm1')
  assert.equal((h.warnings[0][1] as { error: string }).error, 'session refused')
})

test('a late discarded for an already withdrawn message is a no-op', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.status('idle')
  await h.settle()
  h.discarded('m1') // 宿主 remove 时同步 emit，经队列晚于 idle 处理
  await h.settle()
  assert.deepEqual(h.sent, [DISCARD_TEXT, IDLE_TEXT])
})

test('request/context updates ctxWindow and missing value clears it', () => {
  const h = createHarness()
  h.requestContext(128_000)
  assert.equal(h.inspect().metrics.ctxWindow, 128_000)
  h.requestContext(undefined)
  assert.equal(h.inspect().metrics.ctxWindow, undefined)
})

test('a B hidden by render still counts for the idle hadB branch', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 10_000,
    render: (block: BlockView) => block.kind === 'tool' ? '' : (block.text ?? '') })
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.status('idle')
  await h.settle()
  assert.deepEqual(h.sent, [IDLE_TEXT])
})

test('turn/start clears a missing compaction/end fallback', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.compactionStart()
  assert.equal(h.inspect().zero.compaction, true)
  h.turnStart(2)
  assert.equal(h.inspect().zero.compaction, false)
})

test('auto wake marker is sent only for non-user idle->running flips', async () => {
  const h = createHarness({ agentStatus: 'idle' })
  h.status('running')
  await h.settle()
  assert.deepEqual(h.sent, ['[状态变更] 模型自动唤醒'])
  h.status('idle')
  await h.settle()
  h.machine.inputBegin('m1', {}) // latched wake：无 directWake，用首个 pending 归因
  h.status('running')
  assert.equal(h.inspect().runAnchor, 'm1')
  assert.equal(h.sent.filter(text => text === '[状态变更] 模型自动唤醒').length, 1)
})

test('idle reports claimed-but-invisible delivery as WARN', async () => {
  const h = createHarness({ agentStatus: 'running' })
  h.machine.inputBegin('m1', {})
  h.claimed('m1')
  h.status('idle')
  await h.settle()
  assert.ok(h.sent.includes(WARN_TEXT))
})

test('step/start warns when a tool block is still open', async () => {
  const h = createHarness({ agentStatus: 'running', toolSettleDelayMs: 10_000 })
  h.toolCall({ callId: 'c1', name: 'bash' })
  h.stepStart(1, 1)
  assert.ok(h.warnings.some(args => String(args[0]).includes('still open')))
})
