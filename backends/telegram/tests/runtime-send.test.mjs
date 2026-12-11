import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BOT,
  botCommandEntity,
  createClock,
  groupUpdate,
  privateUpdate,
  startFixture,
  waitFor,
} from './helpers.mjs'

async function seed(fixture, update = privateUpdate({ updateId: 1, messageId: 100 })) {
  fixture.api.pushUpdates([update])
  await waitFor(() => fixture.core.length >= 1)
}

function sentTexts(fixture) {
  return fixture.api.state.sendCalls.map((call) => call.text)
}

test('send: no output point and invalid payloads return false', async (t) => {
  const fixture = await startFixture(t)
  assert.equal(await fixture.runtime.send('before input'), false)

  await seed(fixture)
  assert.equal(await fixture.runtime.send(123), false)
  assert.equal(await fixture.runtime.send(''), false)
  assert.equal(await fixture.runtime.send('   '), false)
  assert.equal(await fixture.runtime.send('ok'), true)
  assert.deepEqual(sentTexts(fixture), ['ok'])
})

test('send: lossless segmentation and serial call order with continuity', async (t) => {
  const fixture = await startFixture(t, {
    config: { sendTimeoutMs: 500, sendLimitPerMinute: 30 },
  })
  await seed(fixture)

  const first = 'x'.repeat(9_000)
  assert.equal(await fixture.runtime.send(first), true)
  assert.equal(await fixture.runtime.send('second'), true)

  const texts = sentTexts(fixture)
  assert.equal(texts.length, 4)
  assert.equal(texts.slice(0, 3).join(''), first)
  assert.equal(texts[3], 'second')
  for (const text of texts) assert.ok(text.length <= 4000)
  for (let index = 0; index < texts.length - 1; index += 1) {
    assert.equal(fixture.api.state.sendCalls[index].chatId, 500)
  }
})

test('send: outboundQuote none sends no reply; last-input replies on the first chunk only', async (t) => {
  const none = await startFixture(t, { config: { outboundQuote: 'none' } })
  await seed(none, privateUpdate({ updateId: 1, messageId: 77 }))
  assert.equal(await none.runtime.send('one'), true)
  assert.equal(Object.hasOwn(none.api.state.sendCalls[0], 'replyToMessageId'), false)

  const quoted = await startFixture(t, {
    config: { outboundQuote: 'last-input', sendTimeoutMs: 500, sendLimitPerMinute: 30 },
  })
  await seed(quoted, privateUpdate({ updateId: 1, messageId: 77 }))
  assert.equal(await quoted.runtime.send('x'.repeat(8_000)), true)
  const calls = quoted.api.state.sendCalls
  assert.equal(calls.length, 2)
  assert.equal(calls[0].replyToMessageId, 77)
  assert.equal(Object.hasOwn(calls[1], 'replyToMessageId'), false)

  quoted.api.pushUpdates([privateUpdate({ updateId: 2, messageId: 88, text: 'move' })])
  await waitFor(() => quoted.core.length === 2)
  assert.equal(await quoted.runtime.send('after move'), true)
  assert.equal(quoted.api.state.sendCalls.at(-1).replyToMessageId, 88)
})

test('send: every topic chunk carries the thread id', async (t) => {
  const fixture = await startFixture(t, {
    config: { sendTimeoutMs: 500, sendLimitPerMinute: 30 },
  })
  await seed(fixture, groupUpdate({
    updateId: 1,
    messageId: 10,
    chatId: -100777,
    message: { message_thread_id: 12 },
  }))
  assert.equal(await fixture.runtime.send('y'.repeat(8_100)), true)
  const calls = fixture.api.state.sendCalls
  assert.equal(calls.length, 3)
  for (const call of calls) {
    assert.equal(call.chatId, -100777)
    assert.equal(call.messageThreadId, 12)
  }
})

test('send: per-chat budget waits within the send deadline', async (t) => {
  const clock = createClock(0)
  const fixture = await startFixture(t, {
    clock,
    config: { sendLimitPerMinute: 1, sendTimeoutMs: 120_000 },
  })
  await seed(fixture)

  assert.equal(await fixture.runtime.send('first'), true)
  assert.equal(await fixture.runtime.send('second'), true)
  assert.deepEqual(clock.sleeps, [60_000])
  assert.deepEqual(sentTexts(fixture), ['first', 'second'])
})

test('send: a budget wait that cannot fit the deadline returns false', async (t) => {
  const clock = createClock(0)
  const fixture = await startFixture(t, {
    clock,
    config: { sendLimitPerMinute: 1, sendTimeoutMs: 1_000 },
  })
  await seed(fixture)

  assert.equal(await fixture.runtime.send('first'), true)
  assert.equal(await fixture.runtime.send('second'), false)
  assert.deepEqual(clock.sleeps, [])
  assert.deepEqual(sentTexts(fixture), ['first'])
})

test('send: 429 retry_after is retried within the deadline', async (t) => {
  const clock = createClock(0)
  let calls = 0
  const fixture = await startFixture(t, {
    clock,
    config: { sendTimeoutMs: 5_000 },
    apiOptions: {
      onSend() {
        calls += 1
        if (calls === 1) {
          return Promise.reject(Object.assign(new Error('rate limited'), {
            code: 'RATE_LIMITED',
            status: 429,
            retryAfter: 1,
          }))
        }
        return Promise.resolve({ message_id: calls })
      },
    },
  })
  await seed(fixture)

  assert.equal(await fixture.runtime.send('hello'), true)
  assert.deepEqual(clock.sleeps, [1_000])
  assert.equal(fixture.api.state.sendCalls.length, 2)
  assert.deepEqual(sentTexts(fixture), ['hello', 'hello'])
})

test('send: 429 waiting past the deadline fails without another call', async (t) => {
  const clock = createClock(0)
  const fixture = await startFixture(t, {
    clock,
    config: { sendTimeoutMs: 5_000 },
    apiOptions: {
      onSend() {
        return Promise.reject(Object.assign(new Error('rate limited'), {
          code: 'RATE_LIMITED',
          retryAfter: 100,
        }))
      },
    },
  })
  await seed(fixture)

  assert.equal(await fixture.runtime.send('hello'), false)
  assert.deepEqual(clock.sleeps, [])
  assert.equal(fixture.api.state.sendCalls.length, 1)
})

test('send: 429 retries are finite', async (t) => {
  const clock = createClock(0)
  const fixture = await startFixture(t, {
    clock,
    config: { sendTimeoutMs: 5_000 },
    runtimeOptions: { maxRateLimitRetries: 2 },
    apiOptions: {
      onSend() {
        return Promise.reject(Object.assign(new Error('rate limited'), {
          code: 'RATE_LIMITED',
          retryAfter: 0,
        }))
      },
    },
  })
  await seed(fixture)

  assert.equal(await fixture.runtime.send('hello'), false)
  assert.equal(fixture.api.state.sendCalls.length, 3)
  assert.deepEqual(clock.sleeps, [0, 0])
})

test('send: other errors return false and the next send proceeds', async (t) => {
  let calls = 0
  const fixture = await startFixture(t, {
    config: { sendTimeoutMs: 500 },
    apiOptions: {
      onSend() {
        calls += 1
        if (calls === 1) {
          return Promise.reject(Object.assign(new Error('forbidden'), { code: 'FORBIDDEN' }))
        }
        return Promise.resolve({ message_id: calls })
      },
    },
  })
  await seed(fixture)

  assert.equal(await fixture.runtime.send('first'), false)
  assert.equal(await fixture.runtime.send('second'), true)
  assert.deepEqual(sentTexts(fixture), ['first', 'second'])
  assert.ok(fixture.logger.entries.some((entry) => entry.args[0].includes('send failed')))
})

test('send: a hung API call resolves false at sendTimeoutMs', async (t) => {
  const fixture = await startFixture(t, {
    config: { sendTimeoutMs: 20, sendLimitPerMinute: 30 },
    apiOptions: {
      onSend({ signal }) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }))
          }, { once: true })
        })
      },
    },
  })
  await seed(fixture)

  const started = Date.now()
  assert.equal(await fixture.runtime.send('hang'), false)
  assert.ok(Date.now() - started < 1_000)
  assert.ok(fixture.logger.entries.some((entry) => entry.args[0].includes('timed out')))
})

test('send: serial sends snapshot the pinned target at call time', async (t) => {
  let releaseFirst
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve
  })
  const fixture = await startFixture(t, {
    config: { outboundQuote: 'last-input', sendTimeoutMs: 1_000, sendLimitPerMinute: 30 },
    apiOptions: {
      onSend({ text }) {
        if (text === 'first') return firstGate.then(() => ({ message_id: 1 }))
        return Promise.resolve({ message_id: 2 })
      },
    },
  })
  await seed(fixture, privateUpdate({ updateId: 1, messageId: 10, chatId: 500 }))

  const first = fixture.runtime.send('first') // in flight to the pinned chat 500
  await waitFor(() => fixture.api.state.sendCalls.length === 1)

  // A command from another window re-pins while the send is in flight: the
  // in-flight target snapshot stays the old window, and the receipt queues on
  // the shared serial chain.
  const commandText = `/set-window-here@${BOT.username}`
  fixture.api.pushUpdates([groupUpdate({
    updateId: 2,
    messageId: 20,
    chatId: -100900,
    text: commandText,
    entities: [botCommandEntity(commandText)],
    message: { message_thread_id: 7 },
  })])
  await waitFor(() => fixture.logger.entries.some(
    (entry) => entry.args[0].includes('window pinned by command'),
  ))
  releaseFirst()
  assert.equal(await first, true)

  await waitFor(() => fixture.api.state.sendCalls.length === 2)
  const receipt = fixture.api.state.sendCalls[1]
  assert.equal(receipt.chatId, -100900)
  assert.equal(receipt.messageThreadId, 7)
  assert.equal(receipt.text, '[窗口] 已固定在此处。')
  assert.equal(receipt.replyToMessageId, 20) // the receipt may quote the command

  assert.equal(await fixture.runtime.send('second'), true)
  const last = fixture.api.state.sendCalls.at(-1)
  assert.equal(last.chatId, -100900)
  assert.equal(last.messageThreadId, 7)
  assert.equal(last.text, 'second')
  assert.equal(Object.hasOwn(last, 'replyToMessageId'), false) // command is not the anchor
})

test('send: stop settles pending sends false and blocks later sends', async (t) => {
  const fixture = await startFixture(t, {
    config: { sendTimeoutMs: 5_000 },
    apiOptions: {
      onSend({ signal }) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }))
          }, { once: true })
        })
      },
    },
  })
  await seed(fixture)

  const pending = fixture.runtime.send('pending')
  await waitFor(() => fixture.api.state.sendCalls.length === 1)
  await fixture.runtime.stop()
  assert.equal(await pending, false)
  assert.equal(fixture.api.state.aborted, true)
  assert.equal(fixture.state.state.flushCalls, 1)
  assert.equal(await fixture.runtime.send('after stop'), false)
})
