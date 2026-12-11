import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createFakeApi,
  deferred,
  eventEnvelope,
  startReadyRuntime,
  tick,
} from './helpers.mjs'

let sequence = 0

async function readyWithDm(options = {}) {
  const ctx = await startReadyRuntime(options)
  sequence += 1
  ctx.socket.emitMessage(eventEnvelope({
    eventId: `Ev-send-${sequence}`,
    event: { text: 'question' },
  }))
  await tick()
  return ctx
}

test('runtime send: no output, empty text and stopped runtime return false', async () => {
  const { runtime } = await startReadyRuntime()
  assert.equal(await runtime.send('hello'), false)
  assert.equal(await runtime.send(''), false)
  await runtime.stop()
  assert.equal(await runtime.send('hello'), false)
})

test('runtime send: whitespace-only text returns false', async () => {
  const { runtime } = await readyWithDm()
  assert.equal(await runtime.send('   '), false)
  await runtime.stop()
})

test('runtime send: one message posts a single plain-text chunk', async () => {
  const { runtime, calls } = await readyWithDm()
  assert.equal(await runtime.send('hello'), true)
  assert.equal(calls.post.length, 1)
  assert.equal(calls.post[0].channelId, 'D123')
  assert.equal(calls.post[0].text, 'hello')
  assert.equal(calls.post[0].threadTs, null)
  await runtime.stop()
})

test('runtime send: outbound control tokens are literalized before sending', async () => {
  const { runtime, calls } = await readyWithDm()
  assert.equal(await runtime.send('<@U999> <!channel> hi'), true)
  assert.equal(calls.post[0].text, '@U999 @channel hi')
  await runtime.stop()
})

test('runtime send: long text is segmented in order and losslessly', async () => {
  const { runtime, calls } = await readyWithDm()
  const text = `${'a'.repeat(2_500)}\n${'b'.repeat(2_000)}`
  assert.equal(await runtime.send(text), true)
  assert.ok(calls.post.length >= 2)
  assert.equal(calls.post.map((call) => call.text).join(''), text)
  for (const call of calls.post) assert.ok(call.text.length <= 4_000)
  assert.equal(new Set(calls.post.map((call) => call.threadTs)).size, 1)
  await runtime.stop()
})

test('runtime send: serial sends preserve call order and one message stays contiguous', async () => {
  const { runtime, calls } = await readyWithDm()
  const long = 'x'.repeat(4_500)
  assert.equal(await runtime.send(long), true)
  assert.equal(await runtime.send('B'), true)

  const texts = calls.post.map((call) => call.text)
  assert.equal(texts.join(''), `${long}B`)
  assert.equal(texts.at(-1), 'B')
  assert.ok(texts.slice(0, -1).every((text) => text.length <= 4_000))
  await runtime.stop()
})

test('runtime send: a failed chunk makes the logical message false, later sends continue', async () => {
  let count = 0
  const fakeApi = createFakeApi({
    postImpl: () => {
      count += 1
      if (count === 2) {
        throw Object.assign(new Error('failure'), { code: 'API_ERROR', status: 500 })
      }
      return { ok: true }
    },
  })
  const { runtime, calls } = await readyWithDm({ fakeApi })

  assert.equal(await runtime.send('x'.repeat(5_000)), false)
  assert.equal(await runtime.send('after'), true)
  assert.equal(calls.post.length, 3)
  assert.equal(calls.post[2].text, 'after')
  await runtime.stop()
})

test('runtime send: 429 retries once inside the deadline', async () => {
  let count = 0
  const fakeApi = createFakeApi({
    postImpl: () => {
      count += 1
      if (count === 1) {
        throw Object.assign(new Error('rate'), { code: 'RATE_LIMITED', retryAfter: 0.01 })
      }
      return { ok: true }
    },
  })
  const { runtime, calls, clock } = await readyWithDm({ fakeApi })

  assert.equal(await runtime.send('hello'), true)
  assert.equal(calls.post.length, 2)
  assert.deepEqual(clock.sleeps, [10])
  await runtime.stop()
})

test('runtime send: second 429 returns false', async () => {
  const fakeApi = createFakeApi({
    postImpl: () => {
      throw Object.assign(new Error('rate'), { code: 'RATE_LIMITED', retryAfter: 0.001 })
    },
  })
  const { runtime, calls, clock } = await readyWithDm({ fakeApi })

  assert.equal(await runtime.send('hello'), false)
  assert.equal(calls.post.length, 2)
  assert.deepEqual(clock.sleeps, [1])
  await runtime.stop()
})

test('runtime send: 429 wait beyond the deadline fails without sleeping', async () => {
  const fakeApi = createFakeApi({
    postImpl: () => {
      throw Object.assign(new Error('rate'), { code: 'RATE_LIMITED', retryAfter: 2 })
    },
  })
  const { runtime, calls, clock } = await readyWithDm({
    fakeApi,
    config: { sendTimeoutMs: 100 },
  })

  assert.equal(await runtime.send('hello'), false)
  assert.equal(calls.post.length, 1)
  assert.deepEqual(clock.sleeps, [])
  await runtime.stop()
})

test('runtime send: deadline timer settles a pending send as false', async () => {
  const pending = deferred()
  const fakeApi = createFakeApi({ postImpl: () => pending.promise })
  const { runtime, timers } = await readyWithDm({ fakeApi })

  const sending = runtime.send('hello')
  await tick()
  assert.ok(timers.size() > 0)
  timers.fireAll()
  assert.equal(await sending, false)
  await runtime.stop()
})

test('runtime send: stop settles the current send as false and blocks later sends', async () => {
  const pending = deferred()
  const fakeApi = createFakeApi({ postImpl: () => pending.promise })
  const { runtime } = await readyWithDm({ fakeApi })

  const first = runtime.send('first')
  await tick()
  await runtime.stop()

  assert.equal(await first, false)
  assert.equal(await runtime.send('later'), false)
})

test('runtime send: target is snapshotted from the pinned window', async () => {
  const { runtime, socket, calls } = await startReadyRuntime()
  socket.emitMessage(eventEnvelope({
    eventId: 'Ev-target-1',
    event: { channel: 'D111', text: 'one' },
  }))
  await tick()

  // The first send snapshots the pinned window D111. While it is in flight a
  // command re-pins the window to D222: the in-flight send still targets D111,
  // the receipt and later sends target D222.
  const first = runtime.send('first')
  socket.emitMessage(eventEnvelope({
    eventId: 'Ev-target-2',
    event: { channel: 'D222', text: '/set-window-here' },
  }))
  await tick()
  assert.equal(await first, true)

  const second = runtime.send('second')
  await second

  assert.equal(calls.post[0].channelId, 'D111')
  assert.equal(calls.post[0].text, 'first')
  assert.equal(calls.post.at(-1).channelId, 'D222')
  assert.equal(calls.post.at(-1).text, 'second')
  await runtime.stop()
})

test('runtime send: channel app_mention replies use the message ts as thread_ts', async () => {
  const { runtime, socket, calls } = await startReadyRuntime()
  socket.emitMessage(eventEnvelope({
    eventId: 'Ev-thread',
    event: {
      type: 'app_mention',
      channel_type: undefined,
      channel: 'C123',
      ts: '123.456',
      text: '<@UBOT> hi',
    },
  }))
  await tick()

  assert.equal(await runtime.send('answer'), true)
  assert.equal(calls.post[0].channelId, 'C123')
  assert.equal(calls.post[0].threadTs, '123.456')
  await runtime.stop()
})

test('runtime send: a deadline-settled send resolves false', async () => {
  const pending = deferred()
  const fakeApi = createFakeApi({ postImpl: () => pending.promise })
  const { runtime, calls, timers } = await readyWithDm({ fakeApi })

  const first = runtime.send('first')
  await tick()
  assert.ok(timers.size() >= 1)
  timers.fireAll()

  assert.equal(await first, false)
  assert.equal(calls.post.length, 1)
  await runtime.stop()
})
