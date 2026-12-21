// Offline lib tests: bubble recorder.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createBubbleLog } from './bubbles.js'

test('records in order and exposes texts/entries/count/last', () => {
  const log = createBubbleLog()
  log.record('one')
  log.record('two')

  assert.deepEqual(log.texts, ['one', 'two'])
  assert.equal(log.count, 2)
  assert.equal(log.last(), 'two')
  assert.equal(log.entries[0].at > 0, true)
  assert.equal(Object.isFrozen(log.entries), true)
})

test('find/has/filter/countOf accept predicates and "includes" strings', () => {
  const log = createBubbleLog()
  log.record('ctx 1k/64k (2%) · running · 1 tps · ttft 0.1s')
  log.record('[状态变更] idle')

  assert.equal(log.find('idle'), '[状态变更] idle')
  assert.equal(log.has(text => text.includes('tps')), true)
  assert.equal(log.has('nope'), false)
  assert.deepEqual(log.filter('ctx'), ['ctx 1k/64k (2%) · running · 1 tps · ttft 0.1s'])
  assert.equal(log.countOf('idle'), 1)
  assert.equal(log.find(text => text.includes('missing')), undefined)
  // @ts-expect-error a number is neither a predicate nor an "includes" string
  assert.throws(() => log.find(42), /predicate function or an/u)
})

test('waitFor resolves with the matched text once it appears', async () => {
  const log = createBubbleLog()
  const waiting = log.waitFor('done')
  setTimeout(() => log.record('half'), 10)
  setTimeout(() => log.record('done'), 30)

  assert.equal(await waiting, 'done')
})

test('waitFor timeout error dumps the bubbles received so far', async () => {
  const log = createBubbleLog()
  log.record('a')
  log.record('b')

  await assert.rejects(
    log.waitFor('never', { timeoutMs: 50 }),
    error => {
      const failure = error as Error
      assert.match(failure.message, /timed out/u)
      assert.match(failure.message, /bubbles so far: 2/u)
      assert.match(failure.message, /\[-1\] b/u)
      return true
    },
  )
})

test('waitFor rejects when the predicate throws', async () => {
  const log = createBubbleLog()
  log.record('seed')
  await assert.rejects(
    log.waitFor(() => { throw new Error('boom') }, { timeoutMs: 50 }),
    /boom/u,
  )
})
