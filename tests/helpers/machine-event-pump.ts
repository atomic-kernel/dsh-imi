// 单测/验收的 machine 事件泵（M3 接缝，见 docs/impl/m3-machine-events.md §7；
// M4 扩展 marker 分发与 interactions 的 Sent 消费）。
// 真实运行时事件由 lifecycle 的事件循环消费；单测与 L1/L2 验收没有循环，
// 用本泵在 pushEvent 接缝同步消费——等价于「loop 串行消费」且保持在
// listener/timer 回调的同一同步栈内完成，使「emit 后立即 inspect」的既有
// 断言模式零改动。
//
// 用法：const pump = createMachineEventPump(); createMachine({..., pushEvent: pump.push});
//       pump.attach(machine)          // machine 创建后绑定（output-only 场景）
//       pump.attach(machine, inters)  // 需要交互 Sent 消费的场景（M4）
//       push 早于 attach 只会发生在构造期间，而构造期间不会有事件。
//
// 分发与 lifecycle dispatchEvent 的 host/tick/sent/marker 四个 case 保持一致
// （两处小分发表以注释锚定，漂移由 foundation-lifecycle 的分发用例兜底）。
//
// 错误传播保持旧行为（直调等价）：drain 是同步函数、不吞错，handler 抛错沿
// ctx.dispatch / clock.advance 调用栈传播给测试调用方。

import type { CoreEvent } from '../../src/events/queue.js'
import type { Interactions } from '../../src/interactions/index.js'
import type { Core } from '../../src/output/machine.js'

export interface MachineEventPump {
   push: (event: CoreEvent) => void
   attach: (machine: Core, interactions?: Interactions | null) => void
}

export function createMachineEventPump(): MachineEventPump {
  let machine: Core | null = null
  let interactions: Interactions | null = null
  const events: CoreEvent[] = []
  let draining = false

  function dispatch(target: Core, bound: Interactions | null, event: CoreEvent): void {
    if (event.type === 'host') return target.handleHostEvent(event)
    if (event.type === 'tick') return target.handleTick(event)
    if (event.type === 'sent') {
      target.onSent(event.seq, event.ok)
      return bound === null ? undefined : bound.onSent(event.seq, event.ok)
    }
    if (event.type === 'marker') {
      if (event.marker === 'PromoteInteraction') {
        return bound === null ? undefined : bound.pump()
      }
      return undefined
    }
    return undefined
  }

  function drain(target: Core): void {
    draining = true
    try {
      for (;;) {
        const event = events.shift()
        if (event === undefined) break
        dispatch(target, interactions, event)
      }
    } finally {
      draining = false
    }
  }

  function push(event: CoreEvent): void {
    events.push(event)
    if (draining) return // 嵌套事件（handler 内再入队）由外层 FIFO 继续消费
    if (machine === null) throw new Error('machine event pump: machine not attached')
    drain(machine)
  }

  function attach(target: Core, boundInteractions: Interactions | null = null): void {
    machine = target
    interactions = boundInteractions
  }

  return { push, attach }
}
