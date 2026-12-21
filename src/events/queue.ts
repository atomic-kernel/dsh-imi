// 单一 FIFO 事件队列（design §1/§4）：notify 式异步队列——push 唤醒等待中的取数
// promise，无轮询、无 sleep；无上限、无优先级、无背压、无过滤（过滤在各 handler 做）。
//
// 事件形状（discriminated by `type`，见 docs/impl/m1-event-queue.md §3）：
//   { type: 'inbound', bubble, quote }            backend input 回调（quote 缺省归一为 []，部件不做任何加工）
//   { type: 'host', name, args, wake? }           宿主监听（M3 生产：machine.wire；
//                                                 wake 为 agent/status 的 directWake 入队快照）
//   { type: 'tick', kind, id? }                   timer 到点（M3 生产：machine 工具窗/flush）
//   { type: 'sent', seq, ok }                     send actor 完成结果
//   { type: 'marker', marker }                    内部标记（交互提升）
// 队列不校验形状：生产者按文档构造，消费端 dispatch 负责解释。
//
// 关闭语义：close 后剩余事件被丢弃（返回给调用者 warn 总数）；等待中的 next() 以
// null 唤醒（null 是循环退出信号，事件对象永不为 null）；close 后 push 静默 no-op
// （迟到事件不抛、不 warn——shutdown 后的迟到 input 合同就是 no-op）。

import type { Bubble } from '../backends.js'

/** 内部标记（PromoteInteraction 交互提升——请求到达只登记，提示投递在 loop 消费标记时发生）。 */
export type MarkerKind = 'PromoteInteraction'

/** timer 到点（M3：machine 工具窗 / fifo flush）。 */
export type TickKind = 'tool' | 'flush'

/**
 * 核心事件（discriminated by `type`；design §2 五类事件源）：
 *   inbound backend input 回调；host 宿主监听（wake = agent/status 的
 *   directWake 入队快照）；tick timer 到点；sent send actor 完成结果；
 *   marker 内部标记（PromoteInteraction 交互提升）。
 * 队列不校验形状：生产者按文档构造，消费端 dispatch 负责解释。
 */
export type CoreEvent =
  | { type: 'inbound'; bubble: Bubble; quote: Bubble }
  | { type: 'host'; name: string; args: unknown[]; wake?: string | null }
  | { type: 'tick'; kind: TickKind; id?: number }
  | { type: 'sent'; seq: number; ok: boolean }
  | { type: 'marker'; marker: MarkerKind }

/** 单一 FIFO 事件队列句柄。 */
export interface EventQueue {
  push(event: CoreEvent): void
  next(): Promise<CoreEvent | null>
  close(): CoreEvent[]
  readonly closed: boolean
}

/** 各事件源的成员类型（消费端 dispatch/handler 直接引用）。 */
export type InboundEvent = Extract<CoreEvent, { type: 'inbound' }>
export type HostEvent = Extract<CoreEvent, { type: 'host' }>
export type TickEvent = Extract<CoreEvent, { type: 'tick' }>
export type SentEvent = Extract<CoreEvent, { type: 'sent' }>
export type MarkerEvent = Extract<CoreEvent, { type: 'marker' }>

export function createEventQueue(): EventQueue {
  const events: CoreEvent[] = []
  const waiters: Array<(event: CoreEvent | null) => void> = []
  let closed = false

  function push(event: CoreEvent) {
    if (closed) return
    const wake = waiters.shift()
    if (wake !== undefined) wake(event)
    else events.push(event)
  }

  function next(): Promise<CoreEvent | null> {
    const head = events.shift()
    if (head !== undefined) return Promise.resolve(head)
    if (closed) return Promise.resolve(null)
    return new Promise<CoreEvent | null>((resolve) => { waiters.push(resolve) })
  }

  /** Close: drop queued events (returned for the shutdown warn) and wake waiters with null. */
  function close() {
    if (closed) return []
    closed = true
    const dropped = events.splice(0)
    for (const wake of waiters.splice(0)) wake(null)
    return dropped
  }

  return { push, next, close, get closed() { return closed } }
}
