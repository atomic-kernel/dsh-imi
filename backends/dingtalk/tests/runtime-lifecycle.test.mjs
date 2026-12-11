import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createRuntimeFixture,
  createUnhandledGuard,
  delay,
  entriesFor,
  silentLogger,
  throwingLogger,
  waitFor,
} from './helpers.mjs'
import { createRuntime } from '../src/runtime.mjs'

test('lifecycle: start returns before the network connect completes', async () => {
  const fixture = createRuntimeFixture({
    connectImpl: () => new Promise(() => {}),
    connectTimeoutMs: 20,
    stopWaitMs: 20,
  })
  const start = Date.now()
  await fixture.runtime.start()
  assert.ok(Date.now() - start < 500, 'start must not wait for connect')
  await waitFor(() => fixture.client.connectCalls === 1, { label: 'first connect attempt' })
  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send('x'), false)
})

test('lifecycle: listener registration happens before connect', async () => {
  const fixture = createRuntimeFixture()
  await fixture.runtime.start()
  await waitFor(() => fixture.client.connected, { label: 'connected' })
  const register = fixture.client.events.indexOf('register')
  const connect = fixture.client.events.indexOf('connect')
  assert.ok(register >= 0 && connect > register)
  await fixture.runtime.stop()
})

test('lifecycle: invalid stream factory/client shape fails start fast', async () => {
  const runtime = createRuntime({
    config: { clientId: 'id', clientSecret: 'secret' },
    logger: silentLogger(),
    sendInput: () => {},
    api: { async sendText() { return true } },
    streamFactory: async () => ({ client: {}, topic: 'topic' }),
  })
  await assert.rejects(runtime.start(), /invalid client/)
  await runtime.stop()
})

test('lifecycle: connect failure is retried in the background', async () => {
  let calls = 0
  const fixture = createRuntimeFixture({
    connectImpl: (client) => {
      calls += 1
      if (calls === 1) {
        return Promise.reject(Object.assign(new Error('no network'), { code: 'ECONNREFUSED' }))
      }
      client.open()
      return Promise.resolve()
    },
    retryDelaysMs: [1],
    recoveryPollMs: 5,
    connectTimeoutMs: 100,
  })
  await fixture.runtime.start()
  await waitFor(() => fixture.client.connected, { label: 'reconnected' })
  assert.ok(fixture.client.connectCalls >= 2)
  assert.ok(entriesFor(fixture.logger, 'warn').some((line) => line.includes('ECONNREFUSED')))
  assert.ok(entriesFor(fixture.logger, 'info').some((line) => line.includes('stream connected')))
  await fixture.runtime.stop()
})

test('lifecycle: a runtime SYSTEM disconnect triggers a reconnect', async () => {
  const fixture = createRuntimeFixture({ recoveryPollMs: 5, connectTimeoutMs: 100 })
  await fixture.runtime.start()
  await waitFor(
    () => entriesFor(fixture.logger, 'info').some((line) => line.includes('stream connected')),
    { label: 'initial connect (ready)' },
  )
  fixture.client.systemDisconnect()
  assert.equal(fixture.client.connected, false)
  await waitFor(() => fixture.client.connectCalls >= 2 && fixture.client.connected, {
    label: 'reconnect after SYSTEM disconnect',
  })
  assert.ok(entriesFor(fixture.logger, 'warn').some((line) => line.includes('reconnecting')))
  await fixture.runtime.stop()
})

test('lifecycle: 401 auth failure stops retrying, start already resolved', async () => {
  const fixture = createRuntimeFixture({
    connectImpl: () => Promise.reject(Object.assign(
      new Error('bad credentials'),
      { response: { status: 401 } },
    )),
    retryDelaysMs: [1],
    recoveryPollMs: 5,
  })
  await fixture.runtime.start()
  await waitFor(
    () => entriesFor(fixture.logger, 'error').some((line) => line.includes('authentication')),
    { label: 'auth error log' },
  )
  const calls = fixture.client.connectCalls
  await delay(30)
  assert.equal(fixture.client.connectCalls, calls, 'auth failure must not retry')
  await fixture.runtime.stop()
})

test('lifecycle: connected=true with registered=false is not a gate', async () => {
  const fixture = createRuntimeFixture({
    connectImpl: (client) => {
      client.open()
      client.registered = false
      return Promise.resolve()
    },
  })
  await fixture.runtime.start()
  await waitFor(() => fixture.client.connected, { label: 'connected' })
  await delay(20)
  assert.equal(fixture.client.connectCalls, 1, 'half-registered socket must not trigger reconnect')
  await fixture.runtime.stop()
})

test('lifecycle: stop cancels the retry sleep and leaves no reconnect', async () => {
  const fixture = createRuntimeFixture({
    connectImpl: () => Promise.reject(Object.assign(new Error('down'), { code: 'ECONNREFUSED' })),
    retryDelaysMs: [1000],
    recoveryPollMs: 1000,
    stopWaitMs: 50,
  })
  await fixture.runtime.start()
  await waitFor(() => fixture.client.connectCalls === 1, { label: 'first failed attempt' })
  const calls = fixture.client.connectCalls
  const started = Date.now()
  await fixture.runtime.stop()
  assert.ok(Date.now() - started < 500, 'stop must abort the backoff sleep')
  await delay(30)
  assert.equal(fixture.client.connectCalls, calls, 'no connect after stop')
})

test('lifecycle: connect timeout cleans up a late-settling connect', async () => {
  const guard = createUnhandledGuard()
  try {
    let calls = 0
    const fixture = createRuntimeFixture({
      connectImpl: (client) => {
        calls += 1
        if (calls > 1) return new Promise(() => {})
        return new Promise((resolve) => {
          setTimeout(() => {
            client.open()
            resolve()
          }, 60)
        })
      },
      connectTimeoutMs: 15,
      retryDelaysMs: [500],
      recoveryPollMs: 100,
      stopWaitMs: 20,
    })
    await fixture.runtime.start()
    await waitFor(() => fixture.client.connectCalls === 1, { label: 'first attempt' })
    // The connect resolves after the attempt was abandoned: it must be cleaned
    // up with exactly one disconnect, and no retry starts before the backoff.
    await waitFor(() => fixture.client.disconnectCalls >= 1, { label: 'late cleanup' })
    assert.equal(fixture.client.connectCalls, 1)
    assert.equal(fixture.client.connected, false)
    await delay(20)
    assert.equal(fixture.client.disconnectCalls, 1, 'late cleanup must run exactly once')
    assert.deepEqual(guard.errors, [])
    await fixture.runtime.stop()
  } finally {
    guard.stop()
  }
})

test('lifecycle: stop during a hanging connect returns and does not throw', async () => {
  const guard = createUnhandledGuard()
  try {
    const fixture = createRuntimeFixture({
      connectImpl: () => new Promise(() => {}),
      connectTimeoutMs: 10_000,
      stopWaitMs: 30,
    })
    await fixture.runtime.start()
    await waitFor(() => fixture.client.connectCalls === 1, { label: 'hanging connect' })
    const started = Date.now()
    await fixture.runtime.stop()
    assert.ok(Date.now() - started < 1000, 'stop must not wait for the hanging SDK connect')
    await delay(20)
    assert.deepEqual(guard.errors, [])
  } finally {
    guard.stop()
  }
})

test('lifecycle: stop is idempotent and send is false before start/after stop', async () => {
  const fixture = createRuntimeFixture()
  assert.equal(await fixture.runtime.send('before'), false)
  await fixture.runtime.start()
  await waitFor(() => fixture.client.connected, { label: 'connected' })
  await fixture.runtime.stop()
  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send('after'), false)
})

test('lifecycle: a throwing logger does not break start/stop', async () => {
  const fixture = createRuntimeFixture({ logger: throwingLogger() })
  await fixture.runtime.start()
  await waitFor(() => fixture.client.connected, { label: 'connected despite throwing logger' })
  await fixture.runtime.stop()
})
