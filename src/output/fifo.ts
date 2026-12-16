// FIFO 数组与 flush timer helper。timer 句柄在 machine.fifo.timer；clock 由 machine 注入。
// machine 参数是结构化窄视图（fifo 只读 fifo/deps.clock/deps.pushEvent），不 import machine 类型。

import type { CoreEvent } from '../events/queue.js'
import type { FifoEntry } from './blocks.js'
import type { Clock } from './machine.js'

export interface FifoState {
  items: FifoEntry[]
  timer: unknown
}

/** fifo 模块消费的 machine 局部视图。 */
export interface FifoMachineView {
  fifo: FifoState
  deps: {
    clock: Clock
    pushEvent: (event: CoreEvent) => void
  }
}

export function push(fifo: FifoState, item: FifoEntry): void {
  fifo.items.push(item)
}

export function isEmpty(fifo: FifoState): boolean {
  return fifo.items.length === 0
}

export function spliceAll(fifo: FifoState): FifoEntry[] {
  return fifo.items.splice(0)
}

export function cancelTimer(machine: FifoMachineView): void {
  if (machine.fifo.timer === null) return
  machine.deps.clock.clearTimeout(machine.fifo.timer)
  machine.fifo.timer = null
}

/** 已有 timer 不因新块重置；callback 用 handle 身份校验，旧 callback 只能 no-op。 */
export function ensureTimer(machine: FifoMachineView, sec: number): void {
  if (machine.fifo.timer !== null) return
  const handle = machine.deps.clock.setTimeout(() => {
    if (machine.fifo.timer !== handle) return
    // fire 点同步清槽（timer 记账，非核心状态；pump 才能设新 timer，旧语义时机
    // 不变）；flush 的执行改由 tick 事件消费时做（design §1 纪律 1 / §2：timer
    // 回调不调 handler、不改核心状态）。
    machine.fifo.timer = null
    machine.deps.pushEvent({ type: 'tick', kind: 'flush' })
  }, sec * 1000)
  machine.fifo.timer = handle
}
