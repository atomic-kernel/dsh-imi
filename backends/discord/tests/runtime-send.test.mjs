import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BOT,
  CHANNEL,
  createClock,
  createFakeApi,
  createFakeScheduler,
  dmMessage,
  makeRuntime,
  tick,
} from './helpers.mjs'

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

async function withOutput({ config, api, clock, scheduler } = {}) {
  const fixture = makeRuntime({ config, api, clock, scheduler })
  await fixture.runtime.start()
  fixture.gateway.emitReady(BOT)
  fixture.gateway.emitMessage(dmMessage({
    id: '900000000000000100',
    channelId: CHANNEL,
    content: 'question',
  }))
  return fixture
}

function contents(api) {
  return api.state.createCalls.map((call) => call.content)
}

test('send: no output/not started/stopped/invalid text return false', async () => {
  const empty = makeRuntime()
  assert.equal(await empty.runtime.send('x'), false)

  const fixture = await withOutput()
  assert.equal(await fixture.runtime.send(123), false)
  assert.equal(await fixture.runtime.send(''), false)
  assert.equal(await fixture.runtime.send('   '), false)
  assert.equal(await fixture.runtime.send('ok'), true)

  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send('after stop'), false)
})

test('send: 1900 UTF-16 lossless segmentation', async () => {
  const fixture = await withOutput()
  const input = 'x'.repeat(4_000)
  assert.equal(await fixture.runtime.send(input), true)
  const chunks = contents(fixture.api)
  assert.equal(chunks.length, 3)
  assert.equal(chunks.join(''), input)
  for (const chunk of chunks) assert.ok(chunk.length <= 1_900)
  await fixture.runtime.stop()
})

test('send: serial calls preserve call order and keep chunks contiguous', async () => {
  const firstGate = deferred()
  const api = createFakeApi({
    onCreateMessage: (_params, state) => {
      if (state.createCalls.length === 1) return firstGate.promise
      return { id: `sent-${state.createCalls.length}` }
    },
  })
  const fixture = await withOutput({ api })

  const first = fixture.runtime.send('a'.repeat(2_000))
  await tick()
  assert.equal(api.state.createCalls.length, 1)

  firstGate.resolve({ id: 'sent-1' })
  assert.equal(await first, true)
  assert.equal(await fixture.runtime.send('second'), true)

  const chunks = contents(api)
  assert.deepEqual(chunks, ['a'.repeat(1_900), 'a'.repeat(100), 'second'])
  await fixture.runtime.stop()
})

test('send: a send issued while another is in flight is not the contract (serial only)', async () => {
  // Serial contract: the core awaits the previous send before issuing the
  // next. This test keeps the old scenario shape only to document that the
  // in-flight send settles first; no queueing behavior is asserted.
  const gate = deferred()
  const api = createFakeApi({
    onCreateMessage: (_params, state) => {
      if (state.createCalls.length === 1) return gate.promise
      return { id: `sent-${state.createCalls.length}` }
    },
  })
  const fixture = await withOutput({ api })
  const first = fixture.runtime.send('first')
  await tick()
  gate.resolve({ id: 'sent-1' })
  assert.equal(await first, true)
  assert.equal(await fixture.runtime.send('second'), true)
  assert.deepEqual(contents(api), ['first', 'second'])
  await fixture.runtime.stop()
})

test('send: a deadline-settled send resolves false while the API call is hung', async () => {
  const scheduler = createFakeScheduler()
  const clock = createClock()
  const api = createFakeApi({
    onCreateMessage: () => new Promise(() => {}),
  })
  const fixture = await withOutput({
    api,
    scheduler,
    clock,
    config: { sendTimeoutMs: 100 },
  })

  const first = fixture.runtime.send('first')
  await tick()

  // The scheduled timer belongs to the item's deadline.
  assert.equal(scheduler.runLast(), true)
  assert.equal(await first, false)
  assert.equal(api.state.createCalls.length, 1)
  await fixture.runtime.stop()
})

test('send: 429 retries the same chunk once and then succeeds', async () => {
  const clock = createClock()
  let calls = 0
  const api = createFakeApi({
    onCreateMessage: () => {
      calls += 1
      if (calls === 1) {
        throw Object.assign(new Error('rate limited'), {
          code: 'RATE_LIMITED',
          status: 429,
          retryAfterMs: 50,
        })
      }
      return { id: 'sent-1' }
    },
  })
  const fixture = await withOutput({
    api,
    clock,
    config: { sendTimeoutMs: 500 },
  })

  assert.equal(await fixture.runtime.send('hello'), true)
  assert.equal(calls, 2)
  assert.deepEqual(clock.sleeps, [50])
  await fixture.runtime.stop()
})

test('send: a second 429 for the same chunk fails', async () => {
  let calls = 0
  const api = createFakeApi({
    onCreateMessage: () => {
      calls += 1
      throw Object.assign(new Error('rate limited'), {
        code: 'RATE_LIMITED',
        status: 429,
        retryAfterMs: 1,
      })
    },
  })
  const fixture = await withOutput({ api })
  assert.equal(await fixture.runtime.send('hello'), false)
  assert.equal(calls, 2)
  await fixture.runtime.stop()
})

test('send: a 429 wait beyond the deadline fails without retrying', async () => {
  const clock = createClock()
  let calls = 0
  const api = createFakeApi({
    onCreateMessage: () => {
      calls += 1
      throw Object.assign(new Error('rate limited'), {
        code: 'RATE_LIMITED',
        status: 429,
        retryAfterMs: 1_000,
      })
    },
  })
  const fixture = await withOutput({
    api,
    clock,
    config: { sendTimeoutMs: 100 },
  })
  assert.equal(await fixture.runtime.send('hello'), false)
  assert.equal(calls, 1)
  assert.deepEqual(clock.sleeps, [])
  await fixture.runtime.stop()
})

test('send: non-429 failures return false without retrying or leaking content', async () => {
  const cases = [
    { code: 'UNAUTHORIZED', status: 401 },
    { code: 'FORBIDDEN', status: 403, providerCode: 50013 },
    { code: 'NOT_FOUND', status: 404, providerCode: 10003 },
    { code: 'SERVER_ERROR', status: 500 },
    { code: 'NETWORK' },
  ]
  for (const spec of cases) {
    const secretText = 'do not log this message'
    const api = createFakeApi({
      onCreateMessage: () => { throw Object.assign(new Error('failure'), spec) },
    })
    const fixture = await withOutput({ api })
    assert.equal(await fixture.runtime.send(secretText), false, spec.code)
    assert.equal(api.state.createCalls.length, 1)
    assert.equal(JSON.stringify(fixture.logger.entries).includes(secretText), false)
    assert.equal(JSON.stringify(fixture.logger.entries).includes('TESTTOKEN'), false)
    await fixture.runtime.stop()
  }
})

test('send: deadline timer aborts and resolves false', async () => {
  const scheduler = createFakeScheduler()
  const clock = createClock()
  const api = createFakeApi({ onCreateMessage: () => new Promise(() => {}) })
  const fixture = await withOutput({
    api,
    scheduler,
    clock,
    config: { sendTimeoutMs: 100 },
  })

  const pending = fixture.runtime.send('x')
  await tick()
  assert.equal(scheduler.size, 1)
  scheduler.runNext()
  assert.equal(await pending, false)
  await fixture.runtime.stop()
})

test('send: stop aborts the current send and rejects later sends', async () => {
  let calls = 0
  const api = createFakeApi({
    onCreateMessage: () => {
      calls += 1
      return new Promise(() => {})
    },
  })
  const fixture = await withOutput({ api })
  const first = fixture.runtime.send('first')
  await tick()
  assert.equal(calls, 1)
  await fixture.runtime.stop()
  assert.equal(await first, false)
  assert.equal(await fixture.runtime.send('second'), false)
  assert.equal(calls, 1)
})

test('send: outboundQuote none/last-input and first physical bubble only', async () => {
  const noneApi = createFakeApi()
  const none = await withOutput({ api: noneApi })
  await none.runtime.send('hello')
  assert.equal(noneApi.state.createCalls[0].replyToMessageId, undefined)
  await none.runtime.stop()

  const quoteApi = createFakeApi()
  const quote = await withOutput({
    api: quoteApi,
    config: { outboundQuote: 'last-input' },
  })
  await quote.runtime.send('a'.repeat(2_000))
  const calls = quoteApi.state.createCalls
  assert.equal(calls.length, 2)
  assert.equal(calls[0].replyToMessageId, '900000000000000100')
  assert.equal(calls[1].replyToMessageId, undefined)
  await quote.runtime.stop()
})

test('send: a sequence of serial calls is fully delivered in call order', async () => {
  const fixture = await withOutput()
  const texts = ['one', 'two', 'three', 'four', 'five']
  for (const text of texts) {
    assert.equal(await fixture.runtime.send(text), true)
  }
  assert.deepEqual(contents(fixture.api), texts)
  await fixture.runtime.stop()
})
