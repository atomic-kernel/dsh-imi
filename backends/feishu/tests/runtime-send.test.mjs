import test from 'node:test'
import assert from 'node:assert/strict'

import {
  delay,
  emit,
  groupEvent,
  receiveEvent,
  startHarness,
  waitFor,
} from './helpers.mjs'

function emittedText(create) {
  return JSON.parse(create.data.content).text
}

test('send: no output point and empty payloads return false', async (t) => {
  const { runtime } = await startHarness(t)
  assert.equal(await runtime.send('before input'), false)
  assert.equal(await runtime.send(''), false)
  assert.equal(await runtime.send('   '), false)
  assert.equal(await runtime.send(123), false)
  assert.equal(await runtime.send('ok'), false)
})

test('send: plain create targets the last chat with Feishu text content', async (t) => {
  const { runtime, fake } = await startHarness(t)
  emit(fake, receiveEvent({ chatId: 'oc-target' }))
  assert.equal(await runtime.send('line "one"\nline two'), true)

  assert.equal(fake.state.creates.length, 1)
  const create = fake.state.creates[0]
  assert.deepEqual(create.params, { receive_id_type: 'chat_id' })
  assert.equal(create.data.receive_id, 'oc-target')
  assert.equal(create.data.msg_type, 'text')
  assert.deepEqual(JSON.parse(create.data.content), { text: 'line "one"\nline two' })
  assert.equal(fake.state.replies.length, 0)
})

test('send: outboundQuote last-input replies to the latest inbound and moves with it', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { outboundQuote: 'last-input' },
  })
  emit(fake, receiveEvent({ messageId: 'om-first' }))
  assert.equal(await runtime.send('one'), true)
  assert.equal(fake.state.replies[0].path.message_id, 'om-first')
  assert.equal(fake.state.replies[0].data.reply_in_thread, undefined)

  emit(fake, receiveEvent({ messageId: 'om-second', text: 'second input' }))
  assert.equal(await runtime.send('two'), true)
  assert.equal(fake.state.replies[1].path.message_id, 'om-second')
  assert.equal(fake.state.creates.length, 0)
})

test('send: topic output uses reply with reply_in_thread', async (t) => {
  const { runtime, fake } = await startHarness(t)
  emit(fake, groupEvent({ messageId: 'om-topic', chatId: 'oc-group', threadId: 'omt-1' }))
  assert.equal(await runtime.send('in topic'), true)

  assert.equal(fake.state.creates.length, 0)
  assert.equal(fake.state.replies.length, 1)
  const reply = fake.state.replies[0]
  assert.equal(reply.path.message_id, 'om-topic')
  assert.equal(reply.data.msg_type, 'text')
  assert.equal(reply.data.reply_in_thread, true)
  assert.deepEqual(JSON.parse(reply.data.content), { text: 'in topic' })
})

test('send: topic reply failure degrades to message.create', async (t) => {
  const { runtime, fake, logger } = await startHarness(t, {
    fakeOptions: {
      onReply: () => ({ code: 230002, msg: 'message not found' }),
    },
  })
  emit(fake, groupEvent({ messageId: 'om-topic', chatId: 'oc-group', threadId: 'omt-1' }))
  assert.equal(await runtime.send('fallback'), true)

  assert.equal(fake.state.replies.length, 1)
  assert.equal(fake.state.creates.length, 1)
  assert.equal(fake.state.creates[0].data.receive_id, 'oc-group')
  assert.equal(emittedText(fake.state.creates[0]), 'fallback')
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('falling back')))
})

test('send: last-input reply failure also degrades to create', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { outboundQuote: 'last-input' },
    fakeOptions: {
      onReply: () => Promise.reject(new Error('reply exploded')),
    },
  })
  emit(fake, receiveEvent({ messageId: 'om-in', chatId: 'oc-chat' }))
  assert.equal(await runtime.send('body'), true)
  assert.equal(fake.state.creates.length, 1)
  assert.equal(fake.state.creates[0].data.receive_id, 'oc-chat')
})

test('send: non-zero code returns false and is logged without message text', async (t) => {
  const { runtime, fake, logger } = await startHarness(t, {
    fakeOptions: {
      onCreate: () => ({ code: 99991663, msg: 'bot has no permission' }),
    },
  })
  emit(fake, receiveEvent())
  assert.equal(await runtime.send('secret message content'), false)
  assert.equal(fake.state.creates.length, 1)
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('99991663')))
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('bot has no permission')))
  assert.ok(!logger.entries.some((entry) => entry.args.join(' ').includes('secret message content')))
})

test('send: rate-limit codes retry once within the deadline', async (t) => {
  const sleeps = []
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 10_000 },
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    fakeOptions: {
      onCreate: (_args, index) => (index === 1
        ? { code: 230020, msg: 'rate limit' }
        : { code: 0, data: { message_id: 'ok' } }),
    },
  })
  emit(fake, receiveEvent())
  assert.equal(await runtime.send('hello'), true)
  assert.equal(fake.state.creates.length, 2)
  assert.ok(sleeps.length >= 1)
})

test('send: thrown rate-limit errors are retried once', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 10_000 },
    sleep: async () => {},
    fakeOptions: {
      onCreate: (_args, index) => {
        if (index === 1) {
          const error = new Error('Feishu rate limit (230020)')
          error.code = 230020
          throw error
        }
        return { code: 0, data: { message_id: 'ok' } }
      },
    },
  })
  emit(fake, receiveEvent())
  assert.equal(await runtime.send('hello'), true)
  assert.equal(fake.state.creates.length, 2)
})

test('send: rate-limit retry is exhausted after one retry', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 10_000 },
    sleep: async () => {},
    fakeOptions: {
      onCreate: () => ({ code: 230006, msg: 'system busy' }),
    },
  })
  emit(fake, receiveEvent())
  assert.equal(await runtime.send('hello'), false)
  assert.equal(fake.state.creates.length, 2)
})

test('send: other errors are not retried', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    fakeOptions: {
      onCreate: () => ({ code: 230002, msg: 'no such chat' }),
    },
  })
  emit(fake, receiveEvent())
  assert.equal(await runtime.send('hello'), false)
  assert.equal(fake.state.creates.length, 1)
})

test('send: thrown API errors return false', async (t) => {
  const { runtime, fake, logger } = await startHarness(t, {
    fakeOptions: {
      onCreate: () => Promise.reject(new Error('network down')),
    },
  })
  emit(fake, receiveEvent())
  assert.equal(await runtime.send('hello'), false)
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('network down')))
})

test('send: a hung call resolves false at sendTimeoutMs', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 20 },
    fakeOptions: {
      onCreate: () => new Promise(() => {}),
    },
  })
  emit(fake, receiveEvent())
  const started = Date.now()
  assert.equal(await runtime.send('hang'), false)
  assert.ok(Date.now() - started < 500)
})

test('send: long text is segmented losslessly and sent in call order', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 2_000 },
  })
  emit(fake, receiveEvent())

  const long = 'a'.repeat(9001)
  assert.equal(await runtime.send(long), true)
  assert.equal(await runtime.send('b'), true)

  assert.equal(fake.state.creates.length, 3)
  const chunks = fake.state.creates.map(emittedText)
  assert.equal(chunks[0] + chunks[1], long)
  assert.ok(chunks.slice(0, 2).every((chunk) => chunk.length <= 9000))
  assert.equal(chunks[2], 'b')
})

test('send: chunks of one logical message stay consecutive across serial calls', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 2_000 },
    fakeOptions: {
      onCreate: async (_args, index) => {
        if (index === 1) await delay(20)
        return { code: 0, data: { message_id: `m-${index}` } }
      },
    },
  })
  emit(fake, receiveEvent())

  const long = 'x'.repeat(9000 * 2 + 5)
  assert.equal(await runtime.send(long), true)
  assert.equal(await runtime.send('after'), true)

  const chunks = fake.state.creates.map(emittedText)
  assert.equal(chunks.length, 4)
  assert.equal(chunks[0] + chunks[1] + chunks[2], long)
  assert.equal(chunks[3], 'after')
})

test('send: sendIntervalMs throttles consecutive bubbles to the same chat only', async (t) => {
  async function run(event, texts) {
    let clock = 0
    const sleeps = []
    const harness = await startHarness(t, {
      config: { sendTimeoutMs: 10_000, sendIntervalMs: 250 },
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
    })
    emit(harness.fake, event)
    for (const text of texts) assert.equal(await harness.runtime.send(text), true)
    return sleeps
  }

  // Two fresh runtimes: each first input pins its own window, so both chats
  // remain valid output points (a single runtime would ignore the second chat).
  assert.deepEqual(await run(receiveEvent({ chatId: 'oc-a' }), ['one', 'two']), [250])
  assert.deepEqual(
    await run(groupEvent({ messageId: 'om-g', chatId: 'oc-b', text: '@_user_1 hi' }), ['other chat']),
    [],
  )
})

test('send: stop settles pending sends false and blocks later sends', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 10_000 },
    fakeOptions: {
      onCreate: () => new Promise(() => {}),
    },
  })
  emit(fake, receiveEvent())
  const active = runtime.send('active')
  await waitFor(() => fake.state.creates.length === 1)

  await runtime.stop()
  assert.equal(await active, false)
  assert.equal(await runtime.send('later'), false)
})

test('send: the next send proceeds after a failed logical message', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    fakeOptions: {
      onCreate: (_args, index) => (index === 1
        ? { code: 230002, msg: 'first failed' }
        : { code: 0, data: { message_id: 'ok' } }),
    },
  })
  emit(fake, receiveEvent())
  assert.equal(await runtime.send('first'), false)
  assert.equal(await runtime.send('second'), true)
  assert.deepEqual(fake.state.creates.map(emittedText), ['first', 'second'])
})
