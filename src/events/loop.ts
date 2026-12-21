// 单串行处理循环（design §4）：常驻 async 任务，逐事件 dispatch + catch 隔离。
//
// 循环是核心唯一状态变更者：一次取一个事件，处理到完成。handler 同步或 async 均可
// （async 仅用于宿主调用 await，纪律 3）。逐事件 catch：一个坏事件不杀死循环——
// warn 一条 + 向 send actor 补一条通用错误提示（ERROR_TEXT 语义：一次失败最多一条
// 可见提示）。错误提示走 send actor 而非事件队列：错误处理本身也是输出，不能在
// dispatch 栈内同步改状态（监听器只入队纪律），也不该产生反馈循环（错误入队 →
// 错误 handler 失败 → 再入队……）。
//
// dispatch 返回 Promise 时由循环 await；dispatch 同步抛错被 catch 隔离。
// 分发表（lifecycle dispatchEvent，M3 落地）：
//   inbound → input.handleInput(bubble, quote)
//   host    → machine.handleHostEvent(event)
//   marker  → interactions.pump（PromoteInteraction 交互提升）
//   sent    → machine.onSent(seq, ok) + interactions.onSent
//   tick    → machine.handleTick(event)
//
// 启动即运行：loop 启动后 backend.start 才被调用（lifecycle 装配）；早到入站只是
// 排在队列头按序处理（取代 startup gate，backend-contract §0）。
//
// shutdown：队列 close → 循环取到 null 退出；loop 的 promise 在退出一刻 resolve，
// 供调用方（lifecycle）await 无在途 handler（多等一轮微任务，设计允许——事件队列
// shutdown 语义不变，只是退出确认变精确）。

import { ERROR_TEXT } from '../output/texts.js'
import type { CoreEvent, EventQueue } from './queue.js'
import type { Logger } from '../host.js'

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface EventLoopDeps {
  queue: EventQueue
  dispatch: (event: CoreEvent) => unknown
  notifyError: (text: string) => void
  logger: Logger
}

export interface EventLoop {
  loop: () => Promise<void>
  isRunning: () => boolean
}

export function createEventLoop({ queue, dispatch, notifyError, logger }: EventLoopDeps): EventLoop {
  if (queue === null || typeof queue !== 'object' || typeof queue.next !== 'function') {
    throw new Error('createEventLoop: missing queue')
  }
  if (typeof dispatch !== 'function') throw new Error('createEventLoop: missing dispatch')
  if (typeof notifyError !== 'function') throw new Error('createEventLoop: missing notifyError')
  if (logger === null || logger === undefined || typeof logger.warn !== 'function') {
    throw new Error('createEventLoop: missing logger')
  }

  let running = false

  function warn(message: string, detail?: unknown) {
    try {
      logger.warn(detail === undefined ? message : `${message}: ${detail}`)
    } catch {
      // Logging must not break the loop.
    }
  }

  /** Start the resident loop. Double-start throws synchronously (a bug in the owner). */
  function loop(): Promise<void> {
    if (running) throw new Error('createEventLoop: loop already running')
    running = true
    return run()
  }

  async function run(): Promise<void> {
    try {
      for (;;) {
        const event = await queue.next()
        if (event === null) break
        try {
          await dispatch(event)
        } catch (error) {
          warn('dsh-imi: event loop dispatch failed', reasonOf(error))
          notifyError(ERROR_TEXT)
        }
      }
    } finally {
      running = false
    }
  }

  return { loop, isRunning: () => running }
}
