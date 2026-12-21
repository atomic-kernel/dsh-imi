import test from 'node:test'
import assert from 'node:assert/strict'
import { createEventQueue } from '../dist/src/events/queue.js'
import { createEventLoop } from '../dist/src/events/loop.js'
import type { CoreEvent } from '../src/events/queue.js'
import type { Logger } from '../src/host.js'

// 队列/循环不校验 marker 种类（CoreEvent 的 MarkerKind 只列生产种类）：测试用任意标记，这里一次 cast。
const markerEvent = (marker: string): CoreEvent => ({ type: 'marker', marker }) as CoreEvent

const tick = async (rounds = 10) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve() }

function makeLogger() {
  const warnings: string[] = []
  // 假 logger：只有 warn（loop 只消费 warn）。
  return { warnings, logger: { warn: (message: string) => warnings.push(String(message)) } as unknown as Logger }
}

/** 用例注入的 dispatch（seen 为 harness 已收集的事件）。 */
type HarnessDispatch = (event: CoreEvent, seen: CoreEvent[]) => unknown

/** CoreEvent 的 marker 名（非 marker 事件为 undefined；本文件只 push marker）。 */
const markerOf = (event: CoreEvent): string | undefined => (event.type === 'marker' ? event.marker : undefined)

function makeLoopHarness(options: { dispatch?: HarnessDispatch } = {}) {
  const { warnings, logger } = makeLogger()
  const queue = createEventQueue()
  const seen: CoreEvent[] = []
  const errors: string[] = []
  const loop = createEventLoop({
    queue,
    logger,
    dispatch: (event) => {
      seen.push(event)
      return options.dispatch?.(event, seen)
    },
    notifyError: (text) => errors.push(text),
  })
  return { loop, queue, seen, errors, warnings }
}

test('loop processes events one by one in FIFO order and exits on close', async () => {
  const h = makeLoopHarness()
  const done = h.loop.loop()
  h.queue.push(markerEvent('a'))
  h.queue.push(markerEvent('b'))
  await tick()
  assert.deepEqual(h.seen, [{ type: 'marker', marker: 'a' }, { type: 'marker', marker: 'b' }])
  h.queue.close()
  await done
  assert.equal(h.loop.isRunning(), false)
})

test('a throwing handler is isolated: warn + one ERROR_TEXT bubble, loop continues', async () => {
  const h = makeLoopHarness({
    dispatch: (event) => {
      if (markerOf(event) === 'boom') throw new Error('dispatch boom')
    },
  })
  const done = h.loop.loop()
  h.queue.push(markerEvent('boom'))
  h.queue.push(markerEvent('after'))
  await tick()
  h.queue.close()
  await done
  assert.equal(h.seen.length, 2)
  assert.match(h.warnings.join('\n'), /dispatch failed: dispatch boom/)
  assert.deepEqual(h.errors, ['[ERROR] dsh-imi内部异常'])
})

test('a rejecting async handler is isolated the same way', async () => {
  const h = makeLoopHarness({
    dispatch: async (event) => {
      if (markerOf(event) === 'boom') throw new Error('async boom')
    },
  })
  const done = h.loop.loop()
  h.queue.push(markerEvent('boom'))
  h.queue.push(markerEvent('after'))
  await tick()
  h.queue.close()
  await done
  assert.equal(h.seen.length, 2)
  assert.match(h.warnings.join('\n'), /dispatch failed: async boom/)
  assert.deepEqual(h.errors, ['[ERROR] dsh-imi内部异常'])
})

test('loop awaits async handlers: next event is not dispatched before settle', async () => {
  const order: string[] = []
  let release: ((value?: unknown) => void) | undefined
  const gate = new Promise((resolve) => { release = resolve })
  const h = makeLoopHarness({
    dispatch: async (event) => {
      if (markerOf(event) === 'slow') {
        order.push('slow:start')
        await gate
        order.push('slow:end')
        return
      }
      order.push(`fast:${markerOf(event)}`)
    },
  })
  const done = h.loop.loop()
  h.queue.push(markerEvent('slow'))
  h.queue.push(markerEvent('next'))
  await tick()
  assert.deepEqual(order, ['slow:start'])
  assert.ok(release) // gate executor 已同步赋值
  release()
  await tick()
  assert.deepEqual(order, ['slow:start', 'slow:end', 'fast:next'])
  h.queue.close()
  await done
})

test('loop finishes the in-flight handler after close, then exits', async () => {
  const order: string[] = []
  let release: ((value?: unknown) => void) | undefined
  const gate = new Promise((resolve) => { release = resolve })
  const h = makeLoopHarness({
    dispatch: async (event) => {
      order.push(`start:${markerOf(event)}`)
      await gate
      order.push(`end:${markerOf(event)}`)
    },
  })
  const done = h.loop.loop()
  h.queue.push(markerEvent('one'))
  h.queue.push(markerEvent('two')) // dropped at close
  await tick()
  const dropped = h.queue.close()
  assert.equal(dropped.length, 1)
  assert.ok(release) // gate executor 已同步赋值
  release()
  await done
  assert.deepEqual(order, ['start:one', 'end:one'])
})

test('loop() cannot be started twice while running', async () => {
  const h = makeLoopHarness()
  const done = h.loop.loop()
  assert.throws(() => h.loop.loop(), /already running/)
  h.queue.close()
  await done
  // After exit it can run again (fresh start).
  const again = h.loop.loop()
  h.queue.close()
  await again
})

test('constructor fail-fast: missing queue/dispatch/notifyError/logger', () => {
  const { logger } = makeLogger()
  const queue = createEventQueue()
  // @ts-expect-error 故意传 null logger，验证 fail-fast
  assert.throws(() => createEventLoop({ queue, dispatch: () => {}, notifyError: () => {}, logger: null }), /missing logger/)
  // @ts-expect-error 故意传 null dispatch，验证 fail-fast
  assert.throws(() => createEventLoop({ queue, dispatch: null, notifyError: () => {}, logger }), /missing dispatch/)
  // @ts-expect-error 故意传 null notifyError，验证 fail-fast
  assert.throws(() => createEventLoop({ queue, dispatch: () => {}, notifyError: null, logger }), /missing notifyError/)
  // @ts-expect-error 故意传缺 next 的 queue，验证 fail-fast
  assert.throws(() => createEventLoop({ queue: {}, dispatch: () => {}, notifyError: () => {}, logger }), /missing queue/)
})
