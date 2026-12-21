// M5（请求路径入队化）回归：宿主交互请求到达时只登记并入队 PromoteInteraction
// 标记；提示投递发生在 loop 消费标记时——排在所有更早入队的事件之后，
// 不得越过尚未消费的输出块（host 事件）。
//
// 场景（对应用户质疑的耦合问题）：host 先后 emit「输出块 host 事件」与「审批请求」。
// 旧实现（请求直调 enqueue→schedulePump→sendBubble）会立刻投递提示，
// 越过仍在队列里等待消费的 host 事件，用户先看到提示后看到正文——与旧架构
// （同步监听链，提示必然排在已被消费的块之后）行为不等价。
// 本用例驱动真实 queue + loop + machine 事件序，断言气泡顺序 == 因果顺序。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createEventQueue } from '../dist/src/events/queue.js'
import { createEventLoop } from '../dist/src/events/loop.js'
import type { Core } from '../src/output/machine.js'
import type { Logger } from '../src/host.js'
import type { Bubble } from '../src/backends.js'
import { bubbleToText } from '../dist/backends/shared/src/bubble.js'

// 最小 fake：收集「handler 执行序」；host 事件处理 = push 到 sent 数组。
type MachineStub = Pick<Core, 'handleHostEvent' | 'handleTick' | 'onSent'>
function makeMachineStub(log: string[]): MachineStub {
  return {
    handleHostEvent(event) {
      if (event.name === 'session/event') {
        // 载荷视图：args[1] 是 session/event 信封（data.type 之前先看信封 type）。
        log.push(`block:${((event.args[1] ?? {}) as { type?: string }).type}`)
        return undefined
      }
      log.push(`host:${event.name}`)
      return undefined
    },
    handleTick() { return undefined },
    onSent() { return undefined },
  }
}

test('审批提示排在更早入队的输出块之后（请求路径全序回归）', async () => {
  const events = createEventQueue()
  const log: string[] = []
  const machine = makeMachineStub(log)
  let promoted = false
  const interactions = {
    pump() { promoted = true; log.push('prompt:[审批] bash') },
  }
  const input = { handleInput: async (bubble: Bubble, _quote?: Bubble) => { log.push(`input:${bubbleToText(bubble)}`) } }

  const loop = createEventLoop({
    queue: events,
    dispatch: (event) => {
      switch (event.type) {
        case 'inbound': return input.handleInput(event.bubble, event.quote)
        case 'host': return machine.handleHostEvent(event)
        case 'tick': return machine.handleTick(event)
        case 'sent': return machine.onSent(event.seq, event.ok)
        case 'marker': {
          if (event.marker === 'PromoteInteraction') return interactions.pump()
          return undefined
        }
        default: return undefined
      }
    },
    notifyError: () => {},
    logger: { warn() {} } as unknown as Logger, // 假 logger：只有 warn（loop 只消费 warn）
  })
  const done = loop.loop()

  // 因果序：先入队输出块 host 事件，随后宿主发出审批请求（enqueue → Promote 标记）。
  events.push({ type: 'host', name: 'session/event', args: [null, { type: 'assistant/message' }] })
  // 模拟 interactions 的请求到达路径（enqueue 内部行为）：
  events.push({ type: 'marker', marker: 'PromoteInteraction' })

  await new Promise(resolve => setImmediate(resolve))
  assert.equal(promoted, true)
  // 提示投递发生在块消费之后：气泡顺序 == 因果顺序。
  assert.deepEqual(log, ['block:assistant/message', 'prompt:[审批] bash'])

  await events.close()
  await done
})
