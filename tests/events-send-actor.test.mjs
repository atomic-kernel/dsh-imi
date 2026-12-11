import test from 'node:test'
import assert from 'node:assert/strict'
import { createSendActor } from '../dist/events/send-actor.js'
import { FAIL_TEXT } from '../dist/output/texts.js'

const logger = { warn() {} }
const tick = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve() }

function makeActorHarness({ send } = {}) {
  const events = []
  const actor = createSendActor({
    logger,
    send,
    pushEvent: (event) => events.push(event),
  })
  return { actor, events }
}

test('send actor is a single consumer preserving enqueue order and reporting Sent per seq', async () => {
  const calls = []
  const resolvers = []
  const h = makeActorHarness({
    send: (text) => {
      calls.push(text)
      return new Promise((resolve) => resolvers.push(resolve))
    },
  })
  const first = h.actor.enqueue('a')
  const second = h.actor.enqueue('b')
  await tick()
  assert.deepEqual(calls, ['a'])
  resolvers[0](true)
  await tick()
  assert.deepEqual(calls, ['a', 'b'])
  resolvers[1](true)
  assert.equal(await first.promise, true)
  assert.equal(await second.promise, true)
  assert.deepEqual(h.events, [
    { type: 'sent', seq: 1, ok: true },
    { type: 'sent', seq: 2, ok: true },
  ])
  assert.equal(first.seq, 1)
  assert.equal(second.seq, 2)
})

test('false send inserts one FAIL_TEXT right after the failed message; no event for the bubble', async () => {
  const calls = []
  const h = makeActorHarness({
    send: async (text) => { calls.push(text); return text === FAIL_TEXT },
  })
  const result = h.actor.enqueue('a')
  assert.equal(await result.promise, false)
  await tick()
  assert.deepEqual(calls, ['a', FAIL_TEXT])
  assert.deepEqual(h.events, [{ type: 'sent', seq: 1, ok: false }])
})

test('FAIL_TEXT failure is logged without recursion', async () => {
  const calls = []
  const h = makeActorHarness({
    send: async (text) => { calls.push(text); return false },
  })
  await h.actor.enqueue('a').promise
  await tick()
  assert.deepEqual(calls, ['a', FAIL_TEXT])
  // Only one event: the failed original. The compensation bubble has no seq.
  assert.deepEqual(h.events, [{ type: 'sent', seq: 1, ok: false }])
})

test('throwing send is treated as false and compensated', async () => {
  const calls = []
  const h = makeActorHarness({
    send: async (text) => {
      calls.push(text)
      if (text === 'a') throw new Error('boom')
      return true
    },
  })
  const result = h.actor.enqueue('a')
  assert.equal(await result.promise, false)
  await tick()
  assert.deepEqual(calls, ['a', FAIL_TEXT])
  assert.deepEqual(h.events, [{ type: 'sent', seq: 1, ok: false }])
})

test('compensation bubble goes ahead of a message enqueued after the failed one', async () => {
  const calls = []
  const h = makeActorHarness({
    send: async (text) => { calls.push(text); return text !== 'a' },
  })
  const first = h.actor.enqueue('a')
  const second = h.actor.enqueue('b')
  assert.equal(await first.promise, false)
  assert.equal(await second.promise, true)
  await tick()
  assert.deepEqual(calls, ['a', FAIL_TEXT, 'b'])
  assert.deepEqual(h.events, [
    { type: 'sent', seq: 1, ok: false },
    { type: 'sent', seq: 2, ok: true },
  ])
})

test('close settles queued items false and reports their Sent events; in-flight keeps its result', async () => {
  const calls = []
  const resolvers = []
  const h = makeActorHarness({
    send: (text) => {
      calls.push(text)
      return new Promise((resolve) => resolvers.push(resolve))
    },
  })
  const first = h.actor.enqueue('a')
  const second = h.actor.enqueue('b')
  await tick()
  h.actor.close()
  assert.equal(await second.promise, false)
  assert.deepEqual(h.events, [{ type: 'sent', seq: 2, ok: false }])
  resolvers[0](true)
  assert.equal(await first.promise, true)
  assert.deepEqual(h.events, [
    { type: 'sent', seq: 2, ok: false },
    { type: 'sent', seq: 1, ok: true },
  ])
  assert.equal(h.actor.closed, true)
  assert.deepEqual(calls, ['a'])
  const after = h.actor.enqueue('c')
  assert.equal(after.seq, 0)
  assert.equal(await after.promise, false)
  assert.equal(h.events.length, 2)
})

test('constructor fail-fast: missing send/pushEvent/logger', () => {
  assert.throws(() => createSendActor({ pushEvent: () => {}, logger }), /missing send/)
  assert.throws(() => createSendActor({ send: () => {}, logger }), /missing pushEvent/)
  assert.throws(() => createSendActor({ send: () => {}, pushEvent: () => {}, logger: {} }), /missing logger/)
})
