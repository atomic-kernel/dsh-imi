import test from 'node:test'
import assert from 'node:assert/strict'
import { createSendChain } from '../src/output/send-chain.mjs'
import { FAIL_TEXT } from '../src/output/texts.mjs'

const logger = { warn() {} }
const tick = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve() }

test('send chain is a single consumer preserving enqueue order', async () => {
  const calls = []
  const resolvers = []
  const chain = createSendChain({
    logger,
    send: (text) => {
      calls.push(text)
      return new Promise((resolve) => resolvers.push(resolve))
    },
  })
  const first = chain.enqueue('a')
  const second = chain.enqueue('b')
  await tick()
  assert.deepEqual(calls, ['a'])
  resolvers[0](true)
  await tick()
  assert.deepEqual(calls, ['a', 'b'])
  resolvers[1](true)
  assert.equal(await first, true)
  assert.equal(await second, true)
})

test('false send inserts one FAIL_TEXT right after the failed message', async () => {
  const calls = []
  const chain = createSendChain({
    logger,
    send: async (text) => { calls.push(text); return text === FAIL_TEXT },
  })
  assert.equal(await chain.enqueue('a'), false)
  await tick()
  assert.deepEqual(calls, ['a', FAIL_TEXT])
})

test('FAIL_TEXT failure is logged without recursion', async () => {
  const calls = []
  const chain = createSendChain({
    logger,
    send: async (text) => { calls.push(text); return false },
  })
  await chain.enqueue('a')
  await tick()
  assert.deepEqual(calls, ['a', FAIL_TEXT])
})

test('throwing send is treated as false and compensated', async () => {
  const calls = []
  const chain = createSendChain({
    logger,
    send: async (text) => {
      calls.push(text)
      if (text === 'a') throw new Error('boom')
      return true
    },
  })
  assert.equal(await chain.enqueue('a'), false)
  await tick()
  assert.deepEqual(calls, ['a', FAIL_TEXT])
})

test('close resolves queued items false and keeps in-flight result', async () => {
  const calls = []
  const resolvers = []
  const chain = createSendChain({
    logger,
    send: (text) => {
      calls.push(text)
      return new Promise((resolve) => resolvers.push(resolve))
    },
  })
  const first = chain.enqueue('a')
  const second = chain.enqueue('b')
  await tick()
  chain.close()
  assert.equal(await second, false)
  resolvers[0](true)
  assert.equal(await first, true)
  assert.equal(chain.closed, true)
  assert.deepEqual(calls, ['a'])
  assert.equal(await chain.enqueue('c'), false)
})
