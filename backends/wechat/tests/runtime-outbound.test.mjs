import test from 'node:test'
import assert from 'node:assert/strict'
import {
  codedError,
  delay,
  msgBatch,
  startHarness,
  textMessage,
  waitFor,
} from './helpers.mjs'

const SEED = msgBatch([textMessage({
  message_id: 'seed',
  from_user_id: 'u1',
  text: 'seed',
  context_token: 'ctx-seed',
})])

async function seededHarness(t, options = {}) {
  const harness = await startHarness(t, {
    batches: [SEED],
    ...options,
  })
  await waitFor(() => harness.core.length === 1)
  return harness
}

test('send: no output, empty text and non-string return false', async (t) => {
  const { runtime } = await startHarness(t, { batches: [] })
  assert.equal(await runtime.send('x'), false)
  assert.equal(await runtime.send(''), false)

  const seeded = await seededHarness(t)
  assert.equal(await seeded.runtime.send('   '), false)
  assert.equal(await seeded.runtime.send(123), false)
  assert.equal(seeded.scripted.sendCalls.length, 0)
})

test('send: 1800 segmentation, concurrency order and logical-message continuity', async (t) => {
  const calls = []
  const { runtime, scripted } = await seededHarness(t, {
    sendHandler: async (args, index) => {
      calls.push(args.text)
      await delay(index === 1 ? 20 : 1)
      return { ret: 0 }
    },
  })

  const longText = 'a'.repeat(1801)
  const first = runtime.send(longText)
  const second = runtime.send('b')
  const [firstOk, secondOk] = await Promise.all([first, second])

  assert.equal(firstOk, true)
  assert.equal(secondOk, true)
  assert.equal(calls.length, 3)
  assert.equal(calls[0] + calls[1], longText)
  assert.equal(calls[0].length, 1800)
  assert.equal(calls[1], 'a')
  assert.equal(calls[2], 'b')
  assert.ok(scripted.sendCalls.every((call) => call.toUserId === 'u1'))
  assert.equal(scripted.sendCalls[0].contextToken, 'ctx-seed')
})

test('send: final footer line is preserved and chunks stay within 1800', async (t) => {
  const footer = 'ctx 1k/64k (2%) · idle · 1 tps · ttft 0.1s'
  const text = `${'x'.repeat(1790)}\n${footer}`
  const { runtime, scripted } = await seededHarness(t)

  assert.equal(await runtime.send(text), true)
  const chunks = scripted.sendCalls.map((call) => call.text)
  assert.equal(chunks.join(''), text)
  assert.equal(chunks.at(-1), footer)
  assert.ok(chunks.every((chunk) => chunk.length <= 1800))
})

test('send: ret/errcode failures return false without retrying; later sends continue', async (t) => {
  let sends = 0
  const { runtime, scripted } = await seededHarness(t, {
    sendHandler: async () => {
      sends += 1
      return sends === 1 ? { ret: -2 } : { ret: 0 }
    },
  })

  assert.equal(await runtime.send('first'), false)
  assert.equal(scripted.sendCalls.length, 1, 'must not retry automatically')
  assert.equal(await runtime.send('second'), true)
  assert.equal(scripted.sendCalls.length, 2)
})

test('send: a failed first chunk stops the logical message; HTTP errors return false', async (t) => {
  let calls = 0
  const { runtime } = await seededHarness(t, {
    sendHandler: async (args) => {
      calls += 1
      if (args.text === 'bad' || args.text.startsWith('a')) throw codedError('HTTP_ERROR')
      return { ret: 0 }
    },
  })

  assert.equal(await runtime.send('bad'), false)
  assert.equal(await runtime.send('a'.repeat(1801)), false)
  assert.equal(calls, 2, 'the second chunk of the failed long message is not attempted')

  assert.equal(await runtime.send('good'), true)
})

test('send: sendTimeoutMs bounds a stuck send and returns false', async (t) => {
  const started = Date.now()
  const { runtime } = await seededHarness(t, {
    sendTimeoutMs: 20,
    sendHandler: (args) => new Promise((resolve, reject) => {
      args.signal.addEventListener('abort', () => {
        reject(codedError('ABORTED'))
      }, { once: true })
    }),
  })

  assert.equal(await runtime.send('slow'), false)
  assert.ok(Date.now() - started < 500)
})

test('stop: aborts in-flight send, settles queue as false and never calls core after stop', async (t) => {
  const { runtime, scripted, core } = await seededHarness(t, {
    sendHandler: (args) => new Promise((resolve, reject) => {
      args.signal.addEventListener('abort', () => {
        reject(codedError('ABORTED'))
      }, { once: true })
    }),
  })

  const pending = runtime.send('pending')
  await waitFor(() => scripted.sendCalls.length === 1)
  await runtime.stop()

  assert.equal(await pending, false)
  assert.equal(await runtime.send('after stop'), false)
  assert.equal(scripted.notifyStopCalls.length, 1)
  assert.equal(scripted.notifyStopCalls[0].token, 'tok-secret')
  assert.deepEqual(core, ['seed'])
  await delay(10)
  assert.deepEqual(core, ['seed'])
})
