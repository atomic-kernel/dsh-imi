import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFakeScheduler,
  createFakeSessionFactory,
  makeRuntimeFixture,
  selfMessage,
  silentLogger,
  tick,
  waitFor,
  USER,
} from './helpers.mjs'

test('start returns before open; ready/send update from the open callback', async () => {
  const fx = makeRuntimeFixture()
  const started = Date.now()
  await fx.runtime.start()
  assert.ok(Date.now() - started < 500)
  assert.equal(fx.sessions.length, 1)
  assert.equal(fx.sessions[0].startCalls, 1)
  assert.equal(fx.runtime.debugState().ready, false)
  assert.equal(await fx.runtime.send('x'), false)
  fx.sessions[0].open()
  await tick()
  assert.equal(fx.runtime.debugState().ready, true)
  fx.sessions[0].emitMessage(selfMessage('in'))
  await tick()
  assert.equal(await fx.runtime.send('out'), true)
  await fx.runtime.stop()
})

test('start failure closes the created session and leaves no reconnect timer', async () => {
  const fake = createFakeSessionFactory({ startError: Object.assign(new Error('nope'), { code: 'START_FAILED', fatal: true }) })
  const scheduler = createFakeScheduler()
  const fx = makeRuntimeFixture({ fakeFactory: fake, scheduler })
  await assert.rejects(() => fx.runtime.start(), /nope|START_FAILED/)
  assert.equal(fx.sessions.length, 1)
  assert.equal(fx.sessions[0].closeCalls, 1)
  assert.equal(scheduler.timers.some((timer) => timer.ms === 1), false)
})

test('fatal close after start is background: failPending, send false, no reconnect', async () => {
  const fake = createFakeSessionFactory({ sendImpl: () => new Promise(() => {}) })
  const scheduler = createFakeScheduler()
  const fx = makeRuntimeFixture({ fakeFactory: fake, scheduler, config: { sendTimeoutMs: 1000 } })
  await fx.runtime.start()
  const session = fx.sessions[0]
  session.open()
  session.emitMessage(selfMessage('input'))
  await tick()
  const pending = fx.runtime.send('A')
  await waitFor(() => session.sent.length === 1)
  session.emitClose({ fatal: true, code: 'LOGGED_OUT', statusCode: 401 })
  assert.equal(await pending, false)
  assert.equal(await fx.runtime.send('after'), false)
  await waitFor(() => session.closeCalls >= 1)
  assert.equal(scheduler.timers.some((timer) => timer.ms === 1), false)
  await fx.runtime.stop()
})

test('R1: old session open/message/close are ignored after a new session exists', async () => {
  const fake = createFakeSessionFactory({ sendImpl: () => new Promise(() => {}) })
  const scheduler = createFakeScheduler()
  const fx = makeRuntimeFixture({ fakeFactory: fake, scheduler, config: { sendTimeoutMs: 1000 } })
  await fx.runtime.start()
  const first = fx.sessions[0]
  first.open()
  first.emitMessage(selfMessage('input'))
  await tick()
  const pending = fx.runtime.send('A')
  await waitFor(() => first.sent.length === 1)
  scheduler.run(scheduler.timers.find((timer) => timer.ms === 1000))
  assert.equal(await pending, false)
  await waitFor(() => scheduler.timers.some((timer) => timer.ms === 1))
  scheduler.run(scheduler.timers.find((timer) => timer.ms === 1))
  await waitFor(() => fx.sessions.length === 2)
  const second = fx.sessions[1]
  second.open()
  await tick()

  const coreBefore = fx.core.length
  first.open(USER)
  first.emitMessage(selfMessage('stale'))
  first.emitClose({ fatal: false, code: 'CONNECTION_CLOSED', statusCode: 500 })
  await tick()
  assert.equal(fx.core.length, coreBefore)
  assert.equal(fx.sessions.length, 2)
  assert.equal(fx.runtime.debugState().ready, true)
  await fx.runtime.stop()
})

test('R6: a throwing session.close still schedules reconnect', async () => {
  const fake = createFakeSessionFactory({
    closeImpl: async () => { throw Object.assign(new Error('close failed'), { code: 'CLOSE_FAILED' }) },
  })
  const scheduler = createFakeScheduler()
  const fx = makeRuntimeFixture({ fakeFactory: fake, scheduler })
  await fx.runtime.start()
  const first = fx.sessions[0]
  first.open()
  first.emitClose({ fatal: false, code: 'CONNECTION_CLOSED', statusCode: 500 })
  await waitFor(() => scheduler.timers.some((timer) => timer.ms === 1))
  scheduler.run(scheduler.timers.find((timer) => timer.ms === 1))
  await waitFor(() => fx.sessions.length === 2)
  fx.sessions[1].open()
  await tick()
  assert.equal(fx.runtime.debugState().ready, true)
  await fx.runtime.stop()
})

test('R8: stop during a pending damage close does not reconnect afterwards', async () => {
  const fake = createFakeSessionFactory({
    sendImpl: () => new Promise(() => {}),
    closeDeferred: true,
  })
  const scheduler = createFakeScheduler()
  const fx = makeRuntimeFixture({ fakeFactory: fake, scheduler, config: { sendTimeoutMs: 1000 } })
  await fx.runtime.start()
  const session = fx.sessions[0]
  session.open()
  session.emitMessage(selfMessage('input'))
  await tick()
  const pending = fx.runtime.send('A')
  await waitFor(() => session.sent.length === 1)
  scheduler.run(scheduler.timers.find((timer) => timer.ms === 1000))
  assert.equal(await pending, false)
  const stopping = fx.runtime.stop()
  session.resolveClose()
  await stopping
  await tick()
  scheduler.runAll()
  assert.equal(fx.sessions.length, 1)
  assert.equal(fx.runtime.debugState().ready, false)
})

test('accessMode open/allowlist emit startup warnings without PII', async () => {
  const openLogger = silentLogger()
  const openFx = makeRuntimeFixture({ logger: openLogger, config: { accessMode: 'open' } })
  await openFx.runtime.start()
  assert.ok(openLogger.entries.some((entry) => entry.level === 'warn' && /open/.test(entry.args[0])))
  await openFx.runtime.stop()

  const allowLogger = silentLogger()
  const allowFx = makeRuntimeFixture({
    logger: allowLogger,
    config: { accessMode: 'allowlist', allowedUsers: ['5550001111@s.whatsapp.net'] },
  })
  await allowFx.runtime.start()
  assert.ok(allowLogger.entries.some((entry) => entry.level === 'warn' && /allowlist/.test(entry.args[0])))
  await allowFx.runtime.stop()
})

test('B1/NB1/NB2: transient reconnect start failure schedules the next attempt; third succeeds', async () => {
  const fake = createFakeSessionFactory({
    startError: (_session, index) => (index === 1
      ? Object.assign(new Error('transient start'), { code: 'START_FAILED', fatal: false })
      : null),
  })
  const scheduler = createFakeScheduler()
  const fx = makeRuntimeFixture({ fakeFactory: fake, scheduler })
  await fx.runtime.start()
  const first = fx.sessions[0]
  first.open()
  await tick()

  first.emitClose({ fatal: false, code: 'CONNECTION_CLOSED', statusCode: 500 })
  const nextReconnect = () => scheduler.timers.find((timer) => timer.ms <= 2)
  await waitFor(() => Boolean(nextReconnect()))
  scheduler.run(nextReconnect())
  await waitFor(() => fx.sessions.length === 2)
  await tick()

  assert.equal(fx.runtime.debugState().ready, false)
  assert.equal(await fx.runtime.send('after failed reconnect'), false)

  await waitFor(() => Boolean(nextReconnect()))
  scheduler.run(nextReconnect())
  await waitFor(() => fx.sessions.length === 3)
  const third = fx.sessions[2]
  third.open()
  await tick()
  assert.equal(fx.runtime.debugState().ready, true)
  third.emitMessage(selfMessage('in'))
  await tick()
  assert.equal(await fx.runtime.send('out'), true)
  await fx.runtime.stop()
})

test('NB1: start that opens then fails leaves ready=false and no current session', async () => {
  const transient = Object.assign(new Error('transient after open'), {
    code: 'START_FAILED',
    fatal: false,
  })
  const fake = createFakeSessionFactory({
    onStart: (session, index, options) => {
      if (index === 1) {
        options.onOpen(USER)
        throw transient
      }
    },
  })
  const scheduler = createFakeScheduler()
  const fx = makeRuntimeFixture({ fakeFactory: fake, scheduler })
  await fx.runtime.start()
  const first = fx.sessions[0]
  first.open()
  await tick()
  first.emitClose({ fatal: false, code: 'CONNECTION_CLOSED', statusCode: 500 })
  await waitFor(() => scheduler.timers.some((timer) => timer.ms === 1))
  scheduler.run(scheduler.timers.find((timer) => timer.ms === 1))
  await waitFor(() => fx.sessions.length === 2)
  await tick()
  assert.equal(fx.runtime.debugState().ready, false)
  assert.equal(await fx.runtime.send('x'), false)
  await fx.runtime.stop()
})
