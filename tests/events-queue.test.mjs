import test from 'node:test'
import assert from 'node:assert/strict'
import { createEventQueue } from '../dist/events/queue.js'

const tick = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve() }

test('queue is FIFO: push order is delivery order; a parked next() is woken by push', async () => {
  const queue = createEventQueue()
  queue.push({ type: 'marker', marker: 'a' })
  queue.push({ type: 'marker', marker: 'b' })
  assert.deepEqual(await queue.next(), { type: 'marker', marker: 'a' })
  assert.deepEqual(await queue.next(), { type: 'marker', marker: 'b' })
  const parked = queue.next() // queue is empty now: parks
  queue.push({ type: 'marker', marker: 'c' })
  assert.deepEqual(await parked, { type: 'marker', marker: 'c' })
})

test('next() parks until a push wakes it (notify style, no polling)', async () => {
  const queue = createEventQueue()
  const parked = queue.next()
  let resolved = false
  void parked.then(() => { resolved = true })
  await tick()
  assert.equal(resolved, false)
  queue.push({ type: 'tick', kind: 'flush', id: 1 })
  assert.deepEqual(await parked, { type: 'tick', kind: 'flush', id: 1 })
  assert.equal(resolved, true)
})

test('close wakes a parked next() with null (loop exit signal)', async () => {
  const queue = createEventQueue()
  const parked = queue.next()
  queue.close()
  assert.equal(await parked, null)
  assert.equal(await queue.next(), null)
  assert.equal(queue.closed, true)
})

test('close drops queued events and returns them for the shutdown warn', async () => {
  const queue = createEventQueue()
  queue.push({ type: 'marker', marker: 'x' })
  queue.push({ type: 'marker', marker: 'y' })
  const dropped = queue.close()
  assert.deepEqual(dropped, [{ type: 'marker', marker: 'x' }, { type: 'marker', marker: 'y' }])
  assert.equal(await queue.next(), null)
})

test('push after close is a silent no-op (late input contract)', async () => {
  const queue = createEventQueue()
  queue.close()
  queue.push({ type: 'inbound', text: 'late' })
  assert.equal(await queue.next(), null)
})

test('push wakes exactly one parked waiter; the other stays parked', async () => {
  const queue = createEventQueue()
  const first = queue.next()
  const second = queue.next()
  queue.push({ type: 'marker', marker: 'w' })
  assert.deepEqual(await first, { type: 'marker', marker: 'w' })
  let secondResolved = false
  void second.then(() => { secondResolved = true })
  await tick()
  assert.equal(secondResolved, false)
  queue.close()
  assert.equal(await second, null)
})

test('close wakes all parked waiters with null', async () => {
  const queue = createEventQueue()
  const first = queue.next()
  const second = queue.next()
  queue.close()
  assert.equal(await first, null)
  assert.equal(await second, null)
})

test('close is idempotent; second close returns no events', () => {
  const queue = createEventQueue()
  queue.push({ type: 'marker', marker: 'm' })
  assert.equal(queue.close().length, 1)
  assert.deepEqual(queue.close(), [])
})
