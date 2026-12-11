import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SESSION_WEBHOOK,
  createClock,
  createFakeApi,
  createRuntimeFixture,
  waitFor,
} from './helpers.mjs'

function payload(overrides = {}) {
  return {
    msgId: 'msg-1',
    conversationType: '1',
    msgtype: 'text',
    senderStaffId: 'staff-1',
    senderId: 'user-1',
    chatbotUserId: 'bot-1',
    sessionWebhook: SESSION_WEBHOOK,
    sessionWebhookExpiredTime: Date.now() + 60_000,
    text: { content: 'hello' },
    ...overrides,
  }
}

async function startedFixture(options = {}) {
  const fixture = createRuntimeFixture(options)
  await fixture.runtime.start()
  await waitFor(
    () => fixture.logger.entries.some(([level, line]) => level === 'info' && line.includes('stream connected')),
    { label: 'stream connected' },
  )
  return fixture
}

function prime(fixture, overrides = {}) {
  fixture.client.emit(payload(overrides))
  assert.equal(fixture.inputs.length, 1, 'priming message should enter core')
}

test('runtime send: no output point returns false without sending', async () => {
  const fixture = await startedFixture()
  assert.equal(await fixture.runtime.send('hello'), false)
  assert.equal(fixture.api.calls.length, 0)
  await fixture.runtime.stop()
})

test('runtime send: sends text to the pinned window sessionWebhook', async () => {
  const fixture = await startedFixture()
  prime(fixture)
  assert.equal(await fixture.runtime.send('hello'), true)
  assert.equal(fixture.api.calls.length, 1)
  assert.equal(fixture.api.calls[0].sessionWebhook, SESSION_WEBHOOK)
  assert.equal(fixture.api.calls[0].text, 'hello')
  await fixture.runtime.stop()
})

test('runtime send: long text is segmented losslessly and in order', async () => {
  const fixture = await startedFixture()
  prime(fixture)
  const text = 'a'.repeat(9001)
  assert.equal(await fixture.runtime.send(text), true)
  assert.deepEqual(fixture.api.calls.map((call) => call.text.length), [4000, 4000, 1001])
  assert.equal(fixture.api.calls.map((call) => call.text).join(''), text)
  await fixture.runtime.stop()
})

test('runtime send: serial sends keep call order and contiguous chunks', async () => {
  const fixture = await startedFixture()
  prime(fixture)
  const long = 'a'.repeat(5000)
  assert.equal(await fixture.runtime.send(long), true)
  assert.equal(await fixture.runtime.send('B'), true)
  assert.equal(await fixture.runtime.send('C'), true)
  assert.deepEqual(fixture.api.calls.map((call) => call.text), [
    'a'.repeat(4000),
    'a'.repeat(1000),
    'B',
    'C',
  ])
  await fixture.runtime.stop()
})

test('runtime send: API failure returns false and does not throw', async () => {
  const api = createFakeApi({
    sendImpl: async () => { throw Object.assign(new Error('boom'), { code: 'NETWORK_ERROR' }) },
  })
  const fixture = await startedFixture({ api })
  prime(fixture)
  assert.equal(await fixture.runtime.send('hello'), false)
  assert.ok(fixture.logger.entries.some(([level, line]) => level === 'warn' && line.includes('send failed')))
  await fixture.runtime.stop()
})

test('runtime send: a known-expired webhook fails before any API call', async () => {
  const clock = createClock()
  const fixture = await startedFixture({ now: clock.now })
  prime(fixture, { sessionWebhookExpiredTime: clock.now() + 100 })
  clock.advance(101)
  assert.equal(await fixture.runtime.send('hello'), false)
  assert.equal(fixture.api.calls.length, 0)
  await fixture.runtime.stop()
})

test('runtime send: expiry mid-message stops the remaining chunks', async () => {
  const clock = createClock()
  const api = createFakeApi({
    sendImpl: async () => {
      clock.advance(60)
      return true
    },
  })
  const fixture = await startedFixture({ api, now: clock.now, sendTimeoutMs: 1000 })
  prime(fixture, { sessionWebhookExpiredTime: clock.now() + 50 })
  assert.equal(await fixture.runtime.send('a'.repeat(5000)), false)
  assert.equal(api.calls.length, 1)
  await fixture.runtime.stop()
})

test('runtime send: a hung API call times out to false', async () => {
  const api = createFakeApi({
    sendImpl: (options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }))
      })
    }),
  })
  const fixture = await startedFixture({ api, sendTimeoutMs: 20 })
  prime(fixture)
  const started = Date.now()
  assert.equal(await fixture.runtime.send('hello'), false)
  assert.ok(Date.now() - started < 1000)
  await fixture.runtime.stop()
})

test('runtime send: stop settles an in-flight send to false', async () => {
  const api = createFakeApi({
    sendImpl: (options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }))
      })
    }),
  })
  const fixture = await startedFixture({ api, sendTimeoutMs: 5000 })
  prime(fixture)
  const first = fixture.runtime.send('first')
  await waitFor(() => api.calls.length === 1, { label: 'first send started' })
  await fixture.runtime.stop()
  assert.equal(await first, false)
  assert.equal(await fixture.runtime.send('second'), false)
})

test('runtime send: whitespace-only text is rejected without calling the API', async () => {
  const fixture = await startedFixture()
  prime(fixture)
  assert.equal(await fixture.runtime.send('   \n\t'), false)
  assert.equal(fixture.api.calls.length, 0)
  await fixture.runtime.stop()
})

test('runtime send: sending never calls core input', async () => {
  const fixture = await startedFixture()
  prime(fixture)
  assert.equal(fixture.inputs.length, 1)
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.equal(fixture.inputs.length, 1)
  await fixture.runtime.stop()
})
