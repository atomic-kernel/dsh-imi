// 单消费者发送链：唯一拥有内部队列/状态的子对象。
// 调用顺序 = 气泡顺序；失败补偿一条 FAIL_TEXT（failure 标记防递归）；close 后不再 send。

import { FAIL_TEXT } from './texts.mjs'

export function createSendChain({ send, logger }) {
  const queue = []
  let pumping = false
  let closed = false

  function enqueue(text) {
    if (closed) {
      logger.warn('send chain: enqueue after close')
      return Promise.resolve(false)
    }
    return new Promise((resolve) => {
      queue.push({ text, resolve })
      if (!pumping) void pump()
    })
  }

  async function pump() {
    pumping = true
    try {
      while (queue.length > 0) {
        if (closed) {
          for (const item of queue) item.resolve(false)
          queue.length = 0
          break
        }
        const item = queue.shift()
        let ok = false
        try {
          ok = await send(item.text)
        } catch (error) {
          logger.warn('send threw', { error })
        }
        item.resolve(ok)
        if (!ok) {
          logger.warn('send failed')
          if (!item.failure && !closed) {
            queue.unshift({ text: FAIL_TEXT, resolve: () => {}, failure: true })
          }
        }
      }
    } finally {
      pumping = false
    }
  }

  function close() {
    if (closed) return
    closed = true
    for (const item of queue) item.resolve(false) // in-flight 的 send 不受影响
    queue.length = 0
  }

  return { enqueue, close, get closed() { return closed } }
}
