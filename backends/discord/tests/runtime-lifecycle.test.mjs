import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BOT,
  callableLogger,
  createFakeApi,
  createFakeGateway,
  dmMessage,
  guildMessage,
  makeRuntime,
  tick,
} from './helpers.mjs'

test('runtime lifecycle: start performs no API/network call and waits only for gateway start', async () => {
  const api = createFakeApi()
  const gateway = createFakeGateway()
  const fixture = makeRuntime({ api, gateway })

  await fixture.runtime.start()
  assert.equal(api.state.createCalls.length, 0)
  assert.equal(gateway.state.startCalls, 1)
  assert.equal(fixture.core.length, 0)

  // Before READY the bot id is unknown: inbound is dropped defensively.
  gateway.emitMessage(guildMessage())
  assert.equal(fixture.core.length, 0)

  gateway.emitReady(BOT)
  gateway.emitMessage(guildMessage())
  assert.equal(fixture.core.length, 1)
  assert.equal(fixture.core[0], 'hello')
  await fixture.runtime.stop()
})

test('runtime lifecycle: READY without a usable bot id keeps botId null', async () => {
  const fixture = makeRuntime()
  await fixture.runtime.start()
  fixture.gateway.emitReady({ id: '', username: 'bad' })
  fixture.gateway.emitMessage(dmMessage())
  assert.equal(fixture.core.length, 0)
  await fixture.runtime.stop()
})

test('runtime lifecycle: start-after-stop throws', async () => {
  const fixture = makeRuntime()
  await fixture.runtime.start()
  await fixture.runtime.stop()
  await assert.rejects(fixture.runtime.start(), /already stopped/)
})

test('runtime lifecycle: stop-during-start rejects start and cleans up', async () => {
  let releaseStart
  const startPromise = new Promise((resolve) => {
    releaseStart = resolve
  })
  const gateway = createFakeGateway({ start: () => startPromise })
  const fixture = makeRuntime({ gateway })

  const starting = fixture.runtime.start()
  await tick()
  await fixture.runtime.stop()
  releaseStart()

  await assert.rejects(starting, /stopped during start/)
  assert.equal(gateway.state.stopCalls, 1)
  fixture.gateway.emitMessage(dmMessage())
  assert.equal(fixture.core.length, 0)
})

test('runtime lifecycle: stop is idempotent', async () => {
  const gateway = createFakeGateway()
  const fixture = makeRuntime({ gateway })
  await fixture.runtime.start()
  await fixture.runtime.stop()
  await fixture.runtime.stop()
  assert.equal(gateway.state.stopCalls, 1)
})

test('runtime lifecycle: stop settles pending sends as false and blocks later sends', async () => {
  const api = createFakeApi({
    onCreateMessage: () => new Promise(() => {}),
  })
  const fixture = makeRuntime({ api })
  await fixture.runtime.start()
  fixture.gateway.emitReady(BOT)
  fixture.gateway.emitMessage(dmMessage({ id: '900000000000000010' }))

  const first = fixture.runtime.send('first')
  await tick()
  await fixture.runtime.stop()
  assert.equal(await first, false)
  assert.equal(await fixture.runtime.send('after stop'), false)
})

test('runtime lifecycle: gateway start failure rejects and does not mark started', async () => {
  const gateway = createFakeGateway({
    start: async () => { throw Object.assign(new Error('boom'), { code: 'BOOM' }) },
  })
  const fixture = makeRuntime({ gateway })
  await assert.rejects(fixture.runtime.start(), /boom/)
  assert.equal(fixture.core.length, 0)
  await fixture.runtime.stop()
})

test('runtime lifecycle: concurrent starts are guarded', async () => {
  let releaseStart
  const gateway = createFakeGateway({
    start: () => new Promise((resolve) => { releaseStart = resolve }),
  })
  const fixture = makeRuntime({ gateway })
  const first = fixture.runtime.start()
  await tick()
  await assert.rejects(fixture.runtime.start(), /already started/)
  releaseStart()
  await first
  await fixture.runtime.stop()
})

test('runtime lifecycle: accepts the callable DSH ctx.logger (typeof function)', async () => {
  const logger = callableLogger()
  const fixture = makeRuntime({ api: createFakeApi(), gateway: createFakeGateway(), logger })
  await fixture.runtime.start()
  await fixture.runtime.stop()
  assert.equal(typeof logger, 'function')
  assert.ok(logger.entries.some((entry) => entry.level === 'info'))
})
