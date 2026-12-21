// send actor（design §5）：独立单消费者任务，串行调用 backend send。
// 队列项是一个逻辑气泡（Bubble，backend-contract §1）；enqueue 顺序 = 气泡顺序不变；enqueue 返回序号、完成结果以 { type:'sent',
// seq, ok } 事件回队（promise 仅供测试/调试断言，业务逻辑不 await 它）。
//
// 失败补偿沿用旧语义：一次逻辑消息 send 返回 false/抛错后，把 FAIL_TEXT 插到
// actor 队首（失败消息之后的下一条发送）；补偿气泡自身失败只记日志，不递归。
// 补偿项不发事件、不占序号（seq: 0，无人等待它）。
//
// close：排队项以 false settle 并向队列回送 sent 事件（消费端按晚到结果处理）；
// 在途项的 settle 不受影响，其事件照常回送。close 后 enqueue 返回 0 且不产生
// 事件（序号 0 保留表示「未入队」）。
//
// 串行合同（backend-contract §1 send）：上一次 send settle 之后才发起下一次调用；
// 本 actor 是唯一调用方，pump 循环天然满足。

import { textBubble, type Bubble } from '../backends.js'
import type { CoreEvent } from './queue.js'
import type { Logger } from '../host.js'
import { FAIL_TEXT } from '../output/texts.js'

export interface SendActorDeps {
  send: (bubble: Bubble) => boolean | Promise<boolean>
  pushEvent: (event: CoreEvent) => void
  logger: Logger
}

interface QueueItem {
  seq: number
  bubble: Bubble
  resolve: (ok: boolean) => void
  failure: boolean
}

export interface SendActor {
  enqueue(bubble: Bubble): { seq: number; promise: Promise<boolean> }
  close(): void
  readonly closed: boolean
}

export function createSendActor({ send, pushEvent, logger }: SendActorDeps): SendActor {
  if (typeof send !== 'function') throw new Error('createSendActor: missing send')
  if (typeof pushEvent !== 'function') throw new Error('createSendActor: missing pushEvent')
  if (logger === null || logger === undefined || typeof logger.warn !== 'function') {
    throw new Error('createSendActor: missing logger')
  }

  const queue: QueueItem[] = []
  let pumping = false
  let closed = false
  let seq = 0

  function warn(message: string) {
    try {
      logger.warn(message)
    } catch {
      // Logging must not break the actor.
    }
  }

  function enqueue(bubble: Bubble): { seq: number; promise: Promise<boolean> } {
    if (closed) {
      warn('send actor: enqueue after close')
      return { seq: 0, promise: Promise.resolve(false) }
    }
    seq += 1
    const promise = new Promise<boolean>((resolve) => {
      queue.push({ seq, bubble, resolve, failure: false })
    })
    if (!pumping) void pump()
    return { seq, promise }
  }

  async function pump() {
    pumping = true
    try {
      while (queue.length > 0) {
        if (closed) {
          drainQueuedFalse()
          break
        }
        const item = queue.shift()
        if (item === undefined) break
        let ok = false
        try {
          ok = await send(item.bubble)
        } catch (error) {
          warn(`send actor: send threw: ${error instanceof Error ? error.message : String(error)}`)
        }
        item.resolve(ok)
        if (!item.failure) pushEvent({ type: 'sent', seq: item.seq, ok })
        if (!ok) {
          warn('send actor: send failed')
          if (!item.failure && !closed) {
            // 补偿气泡插队首：失败消息之后的下一条发送。
            queue.unshift({ seq: 0, bubble: textBubble(FAIL_TEXT), resolve: () => {}, failure: true })
          }
        }
      }
    } finally {
      pumping = false
    }
  }

  function drainQueuedFalse() {
    for (const item of queue) {
      item.resolve(false)
      if (item.failure) continue // 补偿项无事件（从未占序号）
      pushEvent({ type: 'sent', seq: item.seq, ok: false })
    }
    queue.length = 0
  }

  function close() {
    if (closed) return
    closed = true
    drainQueuedFalse()
  }

  return { enqueue, close, get closed() { return closed } }
}
