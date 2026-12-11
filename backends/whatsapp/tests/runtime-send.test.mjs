import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCOUNT,
  createFakeScheduler,
  createFakeSessionFactory,
  makeRuntimeFixture,
  selfMessage,
  tick,
  waitFor,
} from './helpers.mjs'

async function readyRuntime(options = {}) {
  const fixture = makeRuntimeFixture(options)
  await fixture.runtime.start()
  const session = fixture.sessions[0]
  session.open()
  await tick()
  session.emitMessage(selfMessage('input'))
  await tick()
  return { ...fixture, session }
}

function deferredSend() {
  let resolvePending
  const pending = new Promise((resolve) => { resolvePending = resolve })
  return { pending, resolve: (id = 'LATE') => resolvePending({ key: { id } }) }
}

test('send requires output/ready; empty text false; no output false', async () => {
  const fx = makeRuntimeFixture()
  assert.equal(await fx.runtime.send('x'), false)
  await fx.runtime.start()
  assert.equal(await fx.runtime.send('x'), false)
  const session = fx.sessions[0]
  session.open()
  await tick()
  assert.equal(await fx.runtime.send(''), false)
  session.emitMessage(selfMessage('input'))
  await tick()
  assert.equal(await fx.runtime.send('ok'), true)
  await fx.runtime.stop()
})

test('segments 4000 UTF-16 losslessly and keeps serial call order', async () => {
  const fx = await readyRuntime()
  const long = `${'x'.repeat(4000)}${'y'.repeat(4000)}tail`
  assert.equal(await fx.runtime.send(long), true)
  assert.equal(fx.session.sent.length, 3)
  assert.equal(fx.session.sent.map((entry) => entry.text).join(''), long)
  assert.ok(fx.session.sent.every((entry) => entry.text.length <= 4000))

  for (const text of ['A', 'B', 'C']) {
    assert.equal(await fx.runtime.send(text), true)
  }
  const tail = fx.session.sent.slice(-3).map((entry) => entry.text)
  assert.deepEqual(tail, ['A', 'B', 'C'])
  await fx.runtime.stop()
})

test('sendText rejection returns false without retry', async () => {
  const fake = createFakeSessionFactory({
    sendImpl: async () => { throw Object.assign(new Error('boom'), { code: 'SEND_FAILED' }) },
  })
  const fx = await readyRuntime({ fakeFactory: fake })
  assert.equal(await fx.runtime.send('x'), false)
  assert.equal(fx.session.sent.length, 1)
  await fx.runtime.stop()
})

test('current item timeout: damage before settle, close, settle false, no next send', async () => {
  const fake = createFakeSessionFactory({
    sendImpl: () => new Promise(() => {}),
  })
  const scheduler = createFakeScheduler()
  const fx = await readyRuntime({
    fakeFactory: fake,
    scheduler,
    config: { sendTimeoutMs: 1000 },
  })
  const generationBefore = fx.runtime.debugState().generation
  const a = fx.runtime.send('A')
  await waitFor(() => fx.session.sent.length === 1)
  const timers = scheduler.timers.filter((timer) => timer.ms === 1000)
  assert.equal(timers.length, 1)
  scheduler.run(timers[0])
  assert.equal(await a, false)
  await waitFor(() => fx.session.closeCalls >= 1)
  assert.equal(fx.session.sent.length, 1)
  assert.equal(fx.session.sent[0].text, 'A')
  assert.equal(fx.runtime.debugState().generation, generationBefore + 1)
  assert.equal(fx.runtime.debugState().ready, false)
  await fx.runtime.stop()
})

test('stop cancels an in-flight send and a later send is refused', async () => {
  const fake = createFakeSessionFactory({ sendImpl: () => new Promise(() => {}) })
  const fx = await readyRuntime({ fakeFactory: fake, config: { sendTimeoutMs: 1000 } })
  const a = fx.runtime.send('A')
  await waitFor(() => fx.session.sent.length === 1)
  await fx.runtime.stop()
  assert.equal(await a, false)
  assert.equal(fx.session.closeCalls >= 1, true)
  assert.equal(await fx.runtime.send('after'), false)
})

test('an in-flight send settles true and a following send proceeds', async () => {
  const deferred = deferredSend()
  const fake = createFakeSessionFactory({
    sendImpl: (_session, { text }) => (text === 'A' ? deferred.pending : Promise.resolve({ key: { id: text } })),
  })
  const fx = await readyRuntime({ fakeFactory: fake })
  const a = fx.runtime.send('A')
  await waitFor(() => fx.session.sent.length === 1)
  deferred.resolve('A')
  assert.equal(await a, true)
  assert.equal(await fx.runtime.send('B'), true)
  assert.deepEqual(fx.session.sent.map((entry) => entry.text), ['A', 'B'])
  await fx.runtime.stop()
})

test('double damage is idempotent: one close, generation +1, one reconnect timer', async () => {
  const fake = createFakeSessionFactory({ sendImpl: () => new Promise(() => {}) })
  const scheduler = createFakeScheduler()
  const fx = await readyRuntime({ fakeFactory: fake, scheduler, config: { sendTimeoutMs: 1000 } })
  const generationBefore = fx.runtime.debugState().generation
  const a = fx.runtime.send('A')
  await waitFor(() => fx.session.sent.length === 1)
  const timer = scheduler.timers.find((entry) => entry.ms === 1000)
  scheduler.run(timer)
  assert.equal(await a, false)
  timer.fn() // second invocation of the same deadline callback
  await waitFor(() => fx.session.closeCalls >= 1)
  assert.equal(fx.session.closeCalls, 1)
  assert.equal(fx.runtime.debugState().generation, generationBefore + 1)
  await waitFor(() => scheduler.timers.some((entry) => entry.ms === 1))
  assert.equal(scheduler.timers.filter((entry) => entry.ms === 1).length, 1)
  await fx.runtime.stop()
})

test('R3: success clears timer before settle; late timer callback does not damage', async () => {
  const fake = createFakeSessionFactory({ sendImpl: async () => ({ key: { id: 'OK' } }) })
  const scheduler = createFakeScheduler()
  const fx = await readyRuntime({ fakeFactory: fake, scheduler, config: { sendTimeoutMs: 1000 } })
  const generationBefore = fx.runtime.debugState().generation
  const a = fx.runtime.send('A')
  const timer = scheduler.timers.find((entry) => entry.ms === 1000)
  assert.equal(await a, true)
  assert.ok(timer.cleared)
  timer.fn()
  await tick()
  assert.equal(fx.session.closeCalls, 0)
  assert.equal(fx.runtime.debugState().generation, generationBefore)
  await fx.runtime.stop()
})

test('old dispatch after damage/reconnect does not send on the new session', async () => {
  const deferred = deferredSend()
  const fake = createFakeSessionFactory({ sendImpl: () => deferred.pending })
  const scheduler = createFakeScheduler()
  const fx = await readyRuntime({ fakeFactory: fake, scheduler, config: { sendTimeoutMs: 1000 } })
  const a = fx.runtime.send('A')
  await waitFor(() => fx.session.sent.length === 1)
  const timer = scheduler.timers.find((entry) => entry.ms === 1000)
  scheduler.run(timer)
  assert.equal(await a, false)
  await waitFor(() => scheduler.timers.some((entry) => entry.ms === 1))
  scheduler.run(scheduler.timers.find((entry) => entry.ms === 1))
  await waitFor(() => fx.sessions.length === 2)
  const second = fx.sessions[1]
  second.open()
  await tick()
  deferred.resolve('LATE')
  await tick()
  assert.equal(fx.sessions[0].sent.length, 1)
  assert.equal(second.sent.length, 0)
  await fx.runtime.stop()
})
