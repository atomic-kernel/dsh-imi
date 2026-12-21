import test from 'node:test'
import assert from 'node:assert/strict'

import { createMachine } from '../dist/src/output/machine.js'
import { textBubble } from '../dist/src/backends.js'
import { bubbleToText } from '../dist/backends/shared/src/bubble.js'
import { AUTO_WAKE_TEXT, IDLE_TEXT, STEER_OK_TEXT } from '../dist/src/output/texts.js'
import { createClock, createCtx, defaultRender, type FakeClock, type InspectView } from './output-helpers.js'
import type { CoreEvent, HostEvent, TickEvent } from '../src/events/queue.js'
import type { Agent, HostContext } from '../src/host.js'
import type { Core, MachineDeps } from '../src/output/machine.js'
import type { ExpandedRecord } from '../src/output/stream.js'

// M3 接缝与不变量（docs/impl/m3-machine-events.md §9）：host 监听/timer 只入队、
// handleHostEvent/handleTick 消费、wake 快照、过滤移位、sendRealtimeSeq。
// 本文件的 pushEvent 是收集器（不消费）——「只入队」断言依赖这一点；
// 消费路径显式调 machine.handleHostEvent/handleTick（与 lifecycle dispatchEvent
// 的分发一致）。
// 收集器按测试预期的事件类型登记（wire 的 host 监听 / timer 的 tick），push 时从 CoreEvent 收窄；
// 假 ctx 只实现了 on/dispatch（见 output-helpers），交给 machine.wire 时按 HostContext 视图收窄。

interface DepsOptions {
  toolSettleDelayMs?: number
  outputIntervalSec?: number
  pushEvent?: MachineDeps['pushEvent']
  clock?: FakeClock
}

/** 裸 machine + 收集器；inspect 按 InspectView 读取（Core.inspect() 声明为 unknown）。 */
interface RawMachine {
  machine: Omit<Core, 'inspect'> & { inspect(): InspectView }
  sent: string[]
  warnings: unknown[][]
  deps: MachineDeps
}

function makeDeps(options: DepsOptions = {}): { deps: MachineDeps; sent: string[]; warnings: unknown[][] } {
  const sent: string[] = []
  const warnings: unknown[][] = []
  const deps: MachineDeps = {
    // machine 只调用 warn；info 是 Logger 的必选成员（未被调用）。
    logger: { warn: (...args) => { warnings.push(args) }, info: () => {} },
    config: {
      toolSettleDelayMs: options.toolSettleDelayMs ?? 500,
      outputIntervalSec: options.outputIntervalSec ?? 0,
    },
    prefsSnapshot: () => ({}),
    send: async (bubble) => { sent.push(bubbleToText(bubble)); return true },
    pushEvent: options.pushEvent ?? (() => {}),
    render: (block) => textBubble(defaultRender(block)),
    footer: (status) => `footer:${status}`,
    stream: {
      // 测试直接给展开后的记录：恒等展开。
      expandAssistantStream: (records: unknown) => records as ExpandedRecord[],
      isTokenDelta: () => false,
      firstRecordTime: (records: readonly ExpandedRecord[]) => (records.length === 0 ? undefined : records[0].time),
      firstTokenTime: () => undefined,
    },
    metrics: {
      computeTtft: () => undefined,
      computeTps: () => undefined,
      computeThinkingMs: () => undefined,
    },
    clock: options.clock ?? createClock(),
  }
  return {
    deps,
    sent,
    warnings,
  }
}

function makeMachine(options: DepsOptions = {}): RawMachine {
  const { deps, sent, warnings } = makeDeps(options)
  const machine = createMachine({ ...deps, pushEvent: options.pushEvent ?? deps.pushEvent })
  return { machine: machine as Omit<Core, 'inspect'> & { inspect(): InspectView }, sent, warnings, deps }
}

// 假 agent：只有 session.id 与 status（machine 只读这两项；过滤按 session 引用相等）。
const agent = { session: { id: 'main' }, status: 'idle' } as unknown as Agent
const other = { session: { id: 'other' }, status: 'idle' } as unknown as Agent
// running 起步的 main agent（共享 agent.session 才能过 main session 过滤；
// attach 即 running，不经 onStatus，无 AUTO_WAKE）。
const runningAgent = { session: agent.session, status: 'running' } as unknown as Agent

function hostStatus(target: Agent, status: string): HostEvent {
  return { type: 'host', name: 'agent/status', args: [{ agent: target, status }], wake: null }
}

function sessionEvent(type: string, data: unknown, clock: FakeClock): HostEvent {
  return { type: 'host', name: 'session/event', args: [agent.session, { type, time: clock.now(), data }] }
}

function assistantData(text: string) {
  return { turn: 1, step: 1, message: { content: [{ type: 'text', text }] }, stream: [] }
}

test('wire listeners only enqueue: host events carry name + args verbatim', () => {
  const events: HostEvent[] = []
  const { machine } = makeMachine({ pushEvent: (event) => events.push(event as HostEvent) })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(agent)

  ctx.dispatch('session/event', agent.session, { type: 'turn/start', time: 1, data: { turn: 1 } })
  ctx.dispatch('agent/status', { agent, status: 'running' })
  ctx.dispatch('agent/inbox/claimed', { agent, message: { id: 'm1' }, turn: 1 })
  ctx.dispatch('agent/inbox/discarded', { agent, message: { id: 'm1' } })
  ctx.dispatch('agent/disposed', { agent })

  assert.deepEqual(events.map(event => `${event.type}:${event.name}`), [
    'host:session/event',
    'host:agent/status',
    'host:agent/inbox/claimed',
    'host:agent/inbox/discarded',
    'host:agent/disposed',
  ])
  assert.deepEqual(events[0].args, [agent.session, { type: 'turn/start', time: 1, data: { turn: 1 } }])
  assert.deepEqual(events[1].args, [{ agent, status: 'running' }])
  assert.equal((events[3].args[0] as { message: { id: string } }).message.id, 'm1') // 载荷形状视图
})

test('listener enqueue changes no state before consumption', () => {
  const events: HostEvent[] = []
  const { machine, sent } = makeMachine({ pushEvent: (event) => events.push(event as HostEvent) })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(agent)

  ctx.dispatch('agent/status', { agent, status: 'running' })
  ctx.dispatch('agent/inbox/claimed', { agent, message: { id: 'm1' }, turn: 1 })

  // 只入队：状态与输出在消费前完全静止（design §3 纪律 1）。
  assert.equal(machine.inspect().status, 'idle')
  assert.equal(machine.inspect().runAnchor, null)
  assert.equal(sent.length, 0)
  assert.equal(events.length, 2)
})

test('agent/status enqueue snapshots directWake slot (wake payload)', () => {
  const events: HostEvent[] = []
  const { machine, sent } = makeMachine({ pushEvent: (event) => events.push(event as HostEvent) })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(agent)

  machine.noteDirectWake('m1')
  ctx.dispatch('agent/status', { agent, status: 'running' })
  assert.equal(events[0].wake, 'm1') // 入队时快照

  machine.clearDirectWake('m1') // 槽在消费前被清（design §7：消费不回查）
  machine.handleHostEvent(events[0])

  // 消费采用快照：runAnchor 命中 direct 唤醒，无 AUTO_WAKE 气泡。
  assert.equal(machine.inspect().runAnchor, 'm1')
  assert.equal(machine.inspect().directWake, null) // 翻转即消费（清真实槽）
  assert.ok(!sent.includes(AUTO_WAKE_TEXT))
})

test('agent/status without snapshot wake keeps fallback attribution', () => {
  const events: HostEvent[] = []
  const { machine, sent } = makeMachine({ pushEvent: (event) => events.push(event as HostEvent) })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(agent)

  ctx.dispatch('agent/status', { agent, status: 'running' })
  machine.handleHostEvent(events[0])
  assert.equal(machine.inspect().runAnchor, null)
  assert.ok(sent.includes(AUTO_WAKE_TEXT)) // 非 direct 非 pending：即时自动标记
})

test('prepend keeps enqueue order: idle before nested running followup', () => {
  const events: HostEvent[] = []
  const { machine } = makeMachine({ pushEvent: (event) => events.push(event as HostEvent) })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(agent)

  // 其它 listener 在 idle 回调里同步 followup 产生的嵌套 running 必须排在 idle
  // 之后入队（design §3/§8 假设 4：machine 的 status 监听 prepend 在链最前）。
  ctx.on('agent/status', (payload) => {
    const { agent: target, status } = payload as { agent: Agent; status: string } // agent/status 载荷形状视图
    if (status === 'idle') ctx.dispatch('agent/status', { agent: target, status: 'running' })
  })
  ctx.dispatch('agent/status', { agent, status: 'idle' })

  assert.deepEqual(events.map(event => (event.args[0] as { status: string }).status), ['idle', 'running']) // 载荷形状视图
  for (const event of events) machine.handleHostEvent(event)
  assert.equal(machine.inspect().status, 'running')
})

test('mainAgent filter moved into handleHostEvent (semantics unchanged)', () => {
  const events: HostEvent[] = []
  const { machine, sent } = makeMachine({ pushEvent: (event) => events.push(event as HostEvent) })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(agent)

  ctx.dispatch('agent/status', { agent: other, status: 'idle' }) // 非 main：照常入队
  assert.equal(events.length, 1)
  machine.handleHostEvent(events[0]) // 消费时过滤：no-op
  assert.equal(machine.inspect().status, 'idle')
  assert.equal(sent.length, 0)

  // session/event 非 main session 同样入队但消费 no-op。
  const before = machine.inspect().fifo.length
  const sessionEvent = { type: 'assistant/message', time: 1, data: { turn: 1, step: 1, message: { content: [] }, stream: [] } }
  machine.handleHostEvent({ type: 'host', name: 'session/event', args: [other.session, sessionEvent] })
  assert.equal(machine.inspect().fifo.length, before)
})

test('tool window timer enqueues a tick; consumption closes the block', () => {
  const events: TickEvent[] = []
  const clock = createClock()
  const { machine } = makeMachine({
    toolSettleDelayMs: 100,
    clock,
    pushEvent: (event) => events.push(event as TickEvent),
  })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(runningAgent)

  machine.handleHostEvent(sessionEvent('step/start', { turn: 1, step: 1 }, clock))
  machine.handleHostEvent(sessionEvent('assistant/message', assistantData('hi'), clock))
  assert.equal(machine.inspect().window.length, 1)
  const blockId = machine.inspect().window[0].id

  clock.advance(100) // deadline 到点：回调只入队
  assert.deepEqual(events, [{ type: 'tick', kind: 'tool', id: blockId }])
  assert.equal(machine.inspect().window.length, 1) // 未消费：块仍开

  machine.handleTick(events[0])
  assert.equal(machine.inspect().window.length, 0)
  assert.equal(machine.inspect().fifo.length, 0) // 零间隔：close 即 flush 出 FIFO

  // 迟到 tick（同 id 再到一次）：块已迁移，no-op。
  machine.handleTick({ type: 'tick', kind: 'tool', id: blockId })
  assert.equal(machine.inspect().fifo.length, 0)
})

test('flush timer enqueues a tick; consumption flushes with current status footer', async () => {
  const events: CoreEvent[] = []
  const clock = createClock()
  const { machine, sent } = makeMachine({
    toolSettleDelayMs: 0,
    outputIntervalSec: 10,
    clock,
    pushEvent: (event) => events.push(event),
  })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(runningAgent)

  machine.handleHostEvent(sessionEvent('assistant/message', assistantData('hi'), clock))
  assert.equal(machine.inspect().fifo.length, 1) // 零工具窗：A 即时关闭入 FIFO，flush timer 已设

  clock.advance(10000) // flush timer 到点：回调只入队
  assert.deepEqual(events.filter(event => event.type === 'tick'), [{ type: 'tick', kind: 'flush' }])
  assert.equal(sent.length, 0) // 未消费：无输出

  machine.handleTick({ type: 'tick', kind: 'flush' })
  await settlePromise()
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^hi\nfooter:running$/) // footerStatus = 消费时 status（入队序=fire 时值）

  // 空 FIFO 的迟到 flush tick：no-op（closed 防御）。
  machine.handleTick({ type: 'tick', kind: 'flush' })
  await settlePromise()
  assert.equal(sent.length, 1)
})

test('setOutputInterval flush path unchanged (reply enqueued after flush)', async () => {
  const events: CoreEvent[] = []
  const clock = createClock()
  const { machine, sent } = makeMachine({
    toolSettleDelayMs: 0,
    outputIntervalSec: 10,
    clock,
    pushEvent: (event) => events.push(event),
  })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(runningAgent)

  machine.handleHostEvent(sessionEvent('assistant/message', assistantData('hi'), clock))
  machine.setOutputInterval(0) // /output-interval：零间隔即 flush
  await settlePromise()
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^hi\nfooter:running$/)
})

test('consumption order equals enqueue order (claimed then idle keeps STEER_OK before idle marker)', async () => {
  const events: HostEvent[] = []
  const { machine, sent } = makeMachine({ pushEvent: (event) => events.push(event as HostEvent) })
  const ctx = createCtx()
  machine.wire(ctx as unknown as HostContext)
  machine.attachMainAgent(agent)
  machine.handleHostEvent(hostStatus(agent, 'running'))
  machine.inputBegin('m1', { steer: true })

  ctx.dispatch('agent/inbox/claimed', { agent, message: { id: 'm1' }, turn: 1 })
  ctx.dispatch('agent/status', { agent, status: 'idle' })
  for (const event of events) machine.handleHostEvent(event)
  await settlePromise()

  const texts = sent.map(text => text.split('\n')[0])
  assert.ok(texts.indexOf(STEER_OK_TEXT) < texts.indexOf(IDLE_TEXT))
  assert.equal(texts.filter(text => text === IDLE_TEXT).length, 1) // 每 run 恰一个 idle 标记
})

test('onSent hook is callable and empty (M3)', () => {
  const { machine, sent } = makeMachine()
  assert.doesNotThrow(() => machine.onSent(1, true))
  assert.doesNotThrow(() => machine.onSent(2, false))
  assert.equal(sent.length, 0)
})

test('sendRealtimeSeq returns {seq,promise}; sendRealtime shape unchanged', async () => {
  const { machine } = makeMachine()
  const first = machine.sendRealtimeSeq('a')
  const second = machine.sendRealtimeSeq('b')
  assert.equal(first.seq, 1)
  assert.equal(second.seq, 2)
  assert.equal(typeof first.promise.then, 'function')
  assert.equal(await machine.sendRealtime('c'), true)
  assert.equal(await first.promise, true)
})

test('sendRealtimeSeq after close returns seq 0 and settles false', async () => {
  const { machine } = makeMachine()
  machine.closeOutput()
  const result = machine.sendRealtimeSeq('late')
  assert.equal(result.seq, 0)
  assert.equal(await result.promise, false)
  assert.equal(await machine.sendRealtime('late'), false)
})

function settlePromise(rounds = 8) {
  let promise = Promise.resolve()
  for (let i = 0; i < rounds; i += 1) promise = promise.then(() => {})
  return promise
}
