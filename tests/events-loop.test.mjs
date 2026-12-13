import test from 'node:test'
import assert from 'node:assert/strict'
import { createEventQueue } from '../dist/events/queue.js'
import { createEventLoop } from '../dist/events/loop.js'

const tick = async (rounds = 10) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve() }

function makeLogger() {
  const warnings = []
  return { warnings, logger: { warn: (message) => warnings.push(String(message)) } }
}

function makeLoopHarness(options = {}) {
  const { warnings, logger } = makeLogger()
  const queue = createEventQueue()
  const seen = []
  const errors = []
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
  h.queue.push({ type: 'marker', marker: 'a' })
  h.queue.push({ type: 'marker', marker: 'b' })
  await tick()
  assert.deepEqual(h.seen, [{ type: 'marker', marker: 'a' }, { type: 'marker', marker: 'b' }])
  h.queue.close()
  await done
  assert.equal(h.loop.isRunning(), false)
})

test('a throwing handler is isolated: warn + one ERROR_TEXT bubble, loop continues', async () => {
  const h = makeLoopHarness({
    dispatch: (event) => {
      if (event.marker === 'boom') throw new Error('dispatch boom')
    },
  })
  const done = h.loop.loop()
  h.queue.push({ type: 'marker', marker: 'boom' })
  h.queue.push({ type: 'marker', marker: 'after' })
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
      if (event.marker === 'boom') throw new Error('async boom')
    },
  })
  const done = h.loop.loop()
  h.queue.push({ type: 'marker', marker: 'boom' })
  h.queue.push({ type: 'marker', marker: 'after' })
  await tick()
  h.queue.close()
  await done
  assert.equal(h.seen.length, 2)
  assert.match(h.warnings.join('\n'), /dispatch failed: async boom/)
  assert.deepEqual(h.errors, ['[ERROR] dsh-imi内部异常'])
})

test('loop awaits async handlers: next event is not dispatched before settle', async () => {
  const order = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = makeLoopHarness({
    dispatch: async (event) => {
      if (event.marker === 'slow') {
        order.push('slow:start')
        await gate
        order.push('slow:end')
        return
      }
      order.push(`fast:${event.marker}`)
    },
  })
  const done = h.loop.loop()
  h.queue.push({ type: 'marker', marker: 'slow' })
  h.queue.push({ type: 'marker', marker: 'next' })
  await tick()
  assert.deepEqual(order, ['slow:start'])
  release()
  await tick()
  assert.deepEqual(order, ['slow:start', 'slow:end', 'fast:next'])
  h.queue.close()
  await done
})

test('loop finishes the in-flight handler after close, then exits', async () => {
  const order = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = makeLoopHarness({
    dispatch: async (event) => {
      order.push(`start:${event.marker}`)
      await gate
      order.push(`end:${event.marker}`)
    },
  })
  const done = h.loop.loop()
  h.queue.push({ type: 'marker', marker: 'one' })
  h.queue.push({ type: 'marker', marker: 'two' }) // dropped at close
  await tick()
  const dropped = h.queue.close()
  assert.equal(dropped.length, 1)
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
  assert.throws(() => createEventLoop({ queue, dispatch: () => {}, notifyError: () => {}, logger: null }), /missing logger/)
  assert.throws(() => createEventLoop({ queue, dispatch: null, notifyError: () => {}, logger }), /missing dispatch/)
  assert.throws(() => createEventLoop({ queue, dispatch: () => {}, notifyError: null, logger }), /missing notifyError/)
  assert.throws(() => createEventLoop({ queue: {}, dispatch: () => {}, notifyError: () => {}, logger }), /missing queue/)
})
