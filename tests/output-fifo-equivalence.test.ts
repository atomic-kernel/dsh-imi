// 0 间隔构造性等价验收（fifo-restructure §6 十六行核对表 + §7.1）。
// 每行 = 一个用例：生效 interval == 0 时对外无可见变更；A/B/C 划分、callId
// 标注时机、step/end 警告行与所有块级时序不变。行号即 §6 表编号。
// #15/#16 是需求验收条已声明的边界，用显式构造固定。
// 附加：不变量 13（任何事件处理结束时 FIFO 恒为空）的全局断言。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachine } from '../dist/src/output/machine.js'
import { textBubble } from '../dist/src/backends.js'
import { bubbleToText } from '../dist/backends/shared/src/bubble.js'
import type { CoreEvent, HostEvent, TickEvent } from '../src/events/queue.js'
import type { Agent, HostContext } from '../src/host.js'
import type { Core, StreamHelpers } from '../src/output/machine.js'
import type { ExpandedRecord } from '../src/output/stream.js'
import {
  createHarness, createClock, createCtx, defaultRender,
  type BlockView, type FakeClock, type Harness, type HarnessOptions, type InspectView,
} from './output-helpers.js'
import { IDLE_TEXT } from '../dist/src/output/texts.js'

// labels 渲染：近似真实 render 的关键语义（call-only 标注 callId、段无结果不标、
// result 并入显示 =r、警告行固定文本），供逐行断言气泡内容与划分。
const labels = (block: BlockView): string => {
  if (block.kind === 'assistant') {
    const segments = (block.segments ?? []).map(s => `+${s.name}${s.result ? '=r' : `~${s.callId}`}`).join('')
    return `A[${block.text ?? ''}${segments}]`
  }
  if (block.kind === 'tool') {
    if (block.unfinished === true) return `W[${block.name}]`
    return block.result ? `B[${block.name}+r]` : `B[${block.name}~${block.callId}]`
  }
  if (block.kind === 'result') return `C[${block.name}]`
  if (block.kind === 'async') return `N[${block.text}]`
  return block.text ?? String(block.kind)
}

const run = (fn: (h: Harness) => Promise<void>, options: HarnessOptions = {}) =>
  fn(createHarness({ agentStatus: 'running', ...options }))

// 行 1：B 窗口内收 result —— 回填→兜底迁移→入队→立即 flush，call+result 同卡无 callId。
test('#1 B result inside its window: one bubble, call+result same card, no callId split', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.toolCall({ callId: 'c1', name: 'bash' })
    h.toolResult({ callId: 'c1', text: 'r' })
    await h.settle()
    assert.deepEqual(h.sent, ['B[bash+r]\nfooter:running'])
    assert.equal(h.inspect().fifo.length, 0)
  }, { render: labels })
})

// 行 2：B 窗口到期无 result —— tick 迁移→立即 flush（call-only + callId）；其后 result 按 C。
test('#2 B window expiry without result: call-only with callId; later result is C', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.toolCall({ callId: 'c1', name: 'bash' })
    h.clock.advance(500)
    await h.settle()
    assert.deepEqual(h.sent, ['B[bash~c1]\nfooter:running'])
    h.toolResult({ callId: 'c1', text: 'r' })
    await h.settle()
    assert.deepEqual(h.sent[1], 'C[bash]\nfooter:running')
  }, { render: labels })
})

// 行 3：A 窗口到期 —— 缺结果段不标 callId 之外的划分；其后 result 按 C。
test('#3 A window expiry: sealed with its segments; later result is C', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'hello' })
    h.toolCall({ callId: 'c1', name: 'bash' }) // 并入窗口中的 A
    h.clock.advance(500)
    await h.settle()
    assert.deepEqual(h.sent, ['A[hello+bash~c1]\nfooter:running'])
    h.toolResult({ callId: 'c1', text: 'r' })
    await h.settle()
    assert.deepEqual(h.sent[1], 'C[bash]\nfooter:running')
  }, { render: labels })
})

// 行 4：step/start —— 静默迁移 → 一次合并 flush。
test('#4 step/start: silent drain, one merged flush with running footer', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'hello' })
    h.stepStart(1, 2)
    await h.settle()
    assert.deepEqual(h.sent, ['A[hello]\nfooter:running'])
    assert.equal(h.inspect().window.length, 0)
  }, { toolSettleDelayMs: 10_000, render: labels })
})

// 行 5：turn/start —— drain → 激活 flush（无条件）。
test('#5 turn/start: activation flush drains and seals the previous turn output', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'hello' })
    h.turnStart(2)
    await h.settle()
    assert.deepEqual(h.sent, ['A[hello]\nfooter:running'])
  }, { toolSettleDelayMs: 10_000, render: labels })
})

// 行 6：idle —— hadB 只看 window；窗口 B → running footer + D。
test('#6 idle with a window B: running footer then D (hadB looks at window only)', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.toolCall({ callId: 'c1', name: 'bash' })
    h.status('idle')
    await h.settle()
    assert.match(h.sent[0], /B\[bash~c1\]\nfooter:running$/)
    assert.equal(h.sent.at(-1), IDLE_TEXT)
  }, { render: labels })
})

// 行 7：step/end 警告 —— window B 逐块 unfinished + 迁移（逐气泡）。
test('#7 step/end warning: per-B bubble with the fixed warning line', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.toolCall({ callId: 'c1', name: 'bash' })
    h.toolCall({ callId: 'c2', name: 'grep' })
    h.stepEnd(1, 1)
    await h.settle()
    assert.deepEqual(h.sent, ['W[bash]\nfooter:running', 'W[grep]\nfooter:running'])
    assert.equal(h.clock.pending(), 0)
  }, { toolSettleDelayMs: 10_000, render: labels })
})

// 行 8：空块 —— sealed 空 N 创建时早退（不触发保序收入），窗口 A 不提前封口；
// 空 A 在 flush 丢弃。这是 P0-1 修复的回归锚点。
test('#8 empty sealed N does not drain the window: A keeps absorbing (P0-1 anchor)', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'hello' })
    // N 渲染为空（如 /show-subagent-result 关闭）：创建时早退，不入 FIFO、不触发保序收入。
    h.userMessage({ id: 'n1', source: 'subagent-settled', text: 'settled' })
    assert.equal(h.inspect().window.length, 1) // A 仍在窗口
    assert.equal(h.inspect().fifo.length, 0)
    h.toolCall({ callId: 'c1', name: 'bash' }) // 并入仍在窗口的 A
    assert.equal(h.inspect().window[0].segments, 1)
    h.clock.advance(500)
    await h.settle()
    assert.deepEqual(h.sent, ['A[hello+bash~c1]\nfooter:running'])
  }, { render: block => (block.kind === 'async' ? '' : labels(block)) })
})

test('#8b an A rendering empty at flush is dropped: no bubble at all', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'hidden' })
    h.clock.advance(500)
    await h.settle()
    assert.deepEqual(h.sent, [])
  }, { render: block => (block.kind === 'assistant' ? '  ' : labels(block)) })
})

// 行 9：乱序结果 —— B₂ 收 result 先迁移更早窗口 B₁，一次 flush [B₁(callId), B₂(完整)]。
test('#9 out-of-order result: older window B migrates first, one merged bubble', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.toolCall({ callId: 'c1', name: 'bash' }) // B1
    h.toolCall({ callId: 'c2', name: 'grep' }) // B2
    h.toolCall({ callId: 'c3', name: 'read' }) // B3
    h.clock.advance(100)
    h.toolResult({ callId: 'c2', text: 'r2' }) // 宿主违反模型顺序
    await h.settle()
    assert.deepEqual(h.sent, ['B[bash~c1]\n\nB[grep+r]\nfooter:running'])
    assert.deepEqual(h.inspect().window.map(block => block.kind), ['tool'])
    h.clock.advance(100) // 仍在 B3 窗口内
    h.toolResult({ callId: 'c3', text: 'r3' })
    await h.settle()
    assert.deepEqual(h.sent.slice(1), ['B[read+r]\nfooter:running'])
  }, { render: labels })
})

// 行 10：reset —— 两容器块丢弃 + failAll；迟到 tick no-op。
test('#10 reset discards window blocks and pending deliveries; late ticks are no-ops', async () => {
  await run(async h => {
    h.machine.inputBegin('m1', {})
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'never sent' })
    h.machine.resetOutputState()
    h.clock.advance(10_000)
    await h.settle()
    assert.deepEqual(h.sent, ['[INFO] 消息已丢弃。'])
    assert.equal(h.inspect().window.length, 0)
    assert.equal(h.inspect().fifo.length, 0)
  }, { toolSettleDelayMs: 10_000, render: labels })
})

// 行 11：交互 restart —— start 的 0 路径 drain+flush，提示排旧聚合之后。
test('#11 interaction start seals the window B before the prompt', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.toolCall({ callId: 'c1', name: 'bash' })
    const token = h.machine.onInteractionStart()
    await h.settle()
    await h.machine.sendRealtime('[审批] bash')
    h.machine.onInteractionEnd(token)
    await h.settle()
    assert.deepEqual(h.sent, ['B[bash~c1]\nfooter:running', '[审批] bash'])
  }, { render: labels })
})

// 行 12：压缩 start —— 置位 → restart → K_start 排旧聚合后。
test('#12 compaction start seals the window A before K_start', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'answer' })
    h.compactionStart()
    await h.settle()
    assert.deepEqual(h.sent, ['A[answer]\nfooter:running', 'compact'])
  }, { render: block => (block.kind === 'compact' ? 'compact' : labels(block)) })
})

// 行 13：toolSettleDelayMs=0 —— 创建即入队即定稿；后续 call 建 B；result 时 B 已 done → C。
test('#13 toolSettleDelayMs=0: A/B seal at creation; the result arrives after B is done and becomes C', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'hello' })
    h.toolCall({ callId: 'c1', name: 'bash' })
    h.toolResult({ callId: 'c1', text: 'done' })
    await h.settle()
    assert.deepEqual(h.sent.map(text => text.split('\n')[0]), ['A[hello]', 'B[bash~c1]', 'C[bash]'])
  }, { toolSettleDelayMs: 0, render: labels })
})

// 行 14：turn/end 非 completed —— 提示 = drain + 入队 → 一次合并，排本回合输出后。
test('#14 non-completed turn/end: notice joins the body in one bubble', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'half' })
    h.turnEnd(1, { kind: 'max-tokens' })
    await h.settle()
    assert.deepEqual(h.sent, ['A[half]\n\n[WARNING: maxTokens超限，回合已中断]\nfooter:running'])
  }, { toolSettleDelayMs: 10_000, render: labels })
})

/**
 * #15 系列竞态构造（裸 machine + 收集型 pushEvent）：事件入队但不自动消费，
 * 手工安排「deadline 已过、迁移 tick 未消费」的窗口，再按选定的顺序消费。
 */
interface RawMachine {
  /** inspect 按 InspectView 读取（Core.inspect() 声明为 unknown）。 */
  machine: Omit<Core, 'inspect'> & { inspect(): InspectView }
  events: CoreEvent[]
  clock: FakeClock
  sent: string[]
  sessionEvent: (type: string, data: unknown) => HostEvent
}

function makeRawMachine(): RawMachine {
  const events: CoreEvent[] = []
  const clock = createClock()
  const sent: string[] = []
  const machine = createMachine({
    // machine 只调用 warn；info 是 Logger 的必选成员（未被调用）。
    logger: { warn: () => {}, info: () => {} },
    config: { toolSettleDelayMs: 500, outputIntervalSec: 0 },
    prefsSnapshot: () => ({}),
    send: async (bubble) => { sent.push(bubbleToText(bubble)); return true },
    pushEvent: (event) => events.push(event),
    render: (block) => textBubble(labels(block)),
    footer: (status) => `footer:${status}`,
    stream: {
      // 测试直接给展开后的记录：恒等展开；假 stream 只实现 machine 实际调用的两个方法。
      expandAssistantStream: (records: unknown) => records as ExpandedRecord[],
      firstRecordTime: (records: readonly ExpandedRecord[]) => (records.length === 0 ? undefined : records[0].time),
    } as unknown as StreamHelpers,
    metrics: { computeTtft: () => undefined, computeTps: () => undefined, computeThinkingMs: () => undefined },
    clock,
  })
  const ctx = createCtx()
  // 假 ctx 只实现了 on/dispatch（见 output-helpers），按 HostContext 视图交给 machine.wire。
  machine.wire(ctx as unknown as HostContext)
  // 假 agent：只有 session.id 与 status（machine 只读这两项）。
  const agent = { session: { id: 'main' }, status: 'running' } as unknown as Agent
  machine.attachMainAgent(agent)
  const sessionEvent = (type: string, data: unknown): HostEvent =>
    ({ type: 'host', name: 'session/event', args: [agent.session, { type, time: clock.now(), data }] })
  return { machine: machine as Omit<Core, 'inspect'> & { inspect(): InspectView }, events, clock, sent, sessionEvent }
}

const settlePromise = async (): Promise<void> => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }

// 行 15（已声明边界）：deadline 已过、迁移 tick 尚未被消费时 result 到达 —— 并入原块
// （完整呈现），非「调用头 + C」。A 变体：原地回填（回填资格随 flush 截止），tick 消费时一起定稿。
test('#15 declared boundary: result arriving between deadline and tick consumption merges into the block', async () => {
  const { machine, events, clock, sent, sessionEvent } = makeRawMachine()
  machine.handleHostEvent(sessionEvent('step/start', { turn: 1, step: 1 }))
  machine.handleHostEvent(sessionEvent('assistant/message', {
    turn: 1, step: 1, message: { content: [{ type: 'text', text: 'hi' }] }, stream: [],
  }))
  machine.handleHostEvent(sessionEvent('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' }))
  clock.advance(600) // A 的窗口 timer 到点：tick 只入队，未消费
  const tick = events.find((event): event is TickEvent => event.type === 'tick' && event.kind === 'tool')
  assert.ok(tick !== undefined)
  // deadline 已过、tick 未消费：结果并入 A（回填资格随 flush 截止）。
  machine.handleHostEvent(sessionEvent('tool/result', {
    turn: 1, step: 1, message: { content: [{ type: 'text', text: 'r' }], source: { kind: 'tool', callId: 'c1' } },
  }))
  machine.handleTick(tick) // 现在才消费迁移 tick：A 带结果一起定稿
  await settlePromise()
  assert.deepEqual(sent, ['A[hi+bash=r]\nfooter:running'])
  assert.equal(machine.inspect().fifo.length, 0)
})

// 行 15 call 变体（同一边界的 tool/call 面）：第二个 call 并入 A，单气泡两段 call-only。
// 归因：A 尚在 window（迁移由 tick 驱动、非时钟），call 并入资格（window 成员资格）仍在。
test('#15-call declared boundary: a call arriving between deadline and tick consumption merges into A', async () => {
  const { machine, events, clock, sent, sessionEvent } = makeRawMachine()
  machine.handleHostEvent(sessionEvent('step/start', { turn: 1, step: 1 }))
  machine.handleHostEvent(sessionEvent('assistant/message', {
    turn: 1, step: 1, message: { content: [{ type: 'text', text: 'hi' }] }, stream: [],
  }))
  machine.handleHostEvent(sessionEvent('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' }))
  clock.advance(600) // A 的窗口 timer 到点：tick 只入队，未消费
  const tick = events.find((event): event is TickEvent => event.type === 'tick' && event.kind === 'tool')
  assert.ok(tick !== undefined)
  // deadline 已过、tick 未消费：A 尚在 window（迁移由 tick 驱动非时钟），并入资格仍在。
  machine.handleHostEvent(sessionEvent('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'grep', arguments: '{}' }))
  assert.equal(machine.inspect().window[0].segments, 2)
  machine.handleTick(tick) // 消费迁移 tick：A 带两个 call-only 段一起定稿
  await settlePromise()
  assert.deepEqual(sent, ['A[hi+bash~c1+grep~c2]\nfooter:running'])
  assert.equal(machine.inspect().fifo.length, 0)
})

// 行 15 B 变体（不同代码路径：window B 回填 + 立即迁移 vs A 原地回填）：
// result 到达即走 B 路径迁移入 FIFO 并定稿；其后迟到的 tick 对已迁移块 no-op。
test('#15-B declared boundary: a result between deadline and tick consumption migrates B with it; the late tick is a no-op', async () => {
  const { machine, events, clock, sent, sessionEvent } = makeRawMachine()
  machine.handleHostEvent(sessionEvent('step/start', { turn: 1, step: 1 }))
  machine.handleHostEvent(sessionEvent('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' }))
  clock.advance(600) // B 的窗口 timer 到点：tick 只入队，未消费
  const tick = events.find((event): event is TickEvent => event.type === 'tick' && event.kind === 'tool')
  assert.ok(tick !== undefined)
  // deadline 已过、tick 未消费：result 回填 B 并立即迁移（B 收到 result 即入 FIFO 锚点）。
  machine.handleHostEvent(sessionEvent('tool/result', {
    turn: 1, step: 1, message: { content: [{ type: 'text', text: 'r' }], source: { kind: 'tool', callId: 'c1' } },
  }))
  await settlePromise()
  assert.deepEqual(sent, ['B[bash+r]\nfooter:running'])
  machine.handleTick(tick) // 迟到 tick：B 已不在 window，no-op
  await settlePromise()
  assert.deepEqual(sent, ['B[bash+r]\nfooter:running'])
  assert.equal(machine.inspect().fifo.length, 0)
})

// 行 16（已声明边界）：call turn/step 不匹配时 A 居留 —— 不迁移，仅 warn；
// A 等自己的 tick 定稿，气泡序仍 A 先于 B。
test('#16 declared boundary: mismatched-step call leaves A in its window; A still seals first', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'hello' })
    h.toolCall({ callId: 'c9', name: 'bash', turn: 1, step: 2 }) // 未来 step：不匹配、不 stepEnded
    assert.equal(h.inspect().window.length, 2) // A 居留 + 新 B
    assert.ok(h.warnings.some(args => String(args[0]).includes('outside A turn/step window')))
    h.clock.advance(500) // A 的 tick（创建更早）先到：A 先定稿
    await h.settle()
    assert.equal(h.sent[0], 'A[hello]\nfooter:running')
    h.clock.advance(500) // B 的 tick：后定稿
    await h.settle()
    assert.equal(h.sent[1], 'B[bash~c9]\nfooter:running')
  }, { render: labels })
})

// 不变量 13（§5）：生效 0 时每个事件 handler 结束 FIFO 恒为空——构造性等价的核心。
test('invariant 13: at effective 0 the FIFO is empty after every event handler', async () => {
  await run(async h => {
    const check = () => assert.equal(h.inspect().fifo.length, 0, 'FIFO must be empty at rest')
    h.turnStart(1); check()
    h.stepStart(1, 1); check()
    h.assistantMessage({ text: 'a' }); check()
    h.toolCall({ callId: 'c1', name: 'bash' }); check() // 并入窗口中的 A
    h.toolResult({ callId: 'c1', text: 'r' }); check()
    h.clock.advance(500); await h.settle(); check() // A 窗口到期
    h.toolCall({ callId: 'c2', name: 'grep' }); check() // A 已定稿：B 开窗
    h.userMessage({ id: 'n1', source: 'tool-jobs', text: 'n' }); check() // 保序迁移 + flush
    h.stepEnd(1, 1); check()
    h.stepStart(1, 2); check()
    h.turnEnd(1, { kind: 'completed' }); check()
    h.status('idle'); check()
  }, { render: labels })
})

// call 截止动机在生效 0 下的锚点：FIFO 居留塌缩为零（每个块入 FIFO 即 flush），
// 块仍按事件到达顺序逐个发出——A、N、B 各自成泡，call 内容排在 N 之后。
test('motivation anchor at effective 0: A, N, B flush separately in event order', async () => {
  await run(async h => {
    h.turnStart(1)
    h.stepStart(1, 1)
    h.assistantMessage({ text: 'hello' })
    h.clock.advance(500) // A 窗口到期 → 入 FIFO → 立即 flush
    await h.settle()
    h.userMessage({ id: 'n1', source: 'tool-jobs', text: 'n' }) // N 立即 flush
    await h.settle()
    h.toolCall({ callId: 'c1', name: 'bash' }) // A 已定稿：B 开窗
    h.clock.advance(500)
    await h.settle()
    assert.deepEqual(h.sent.map(text => text.split('\n')[0]), ['A[hello]', 'N[n]', 'B[bash~c1]'])
    assert.equal(h.inspect().fifo.length, 0)
  }, { render: labels })
})
