import assert from 'node:assert/strict'
import test from 'node:test'

import { textBubble } from '../../shared/src/bubble.js'
import { BOT_ID, apiError, dmMessage, makeFixture, settle } from './helpers.js'

test('start verifies the token once, then hands the handlers to the gateway and starts it', async (t) => {
  const fixture = makeFixture()
  await fixture.runtime.start()
  t.after(() => fixture.runtime.stop())
  assert.equal(fixture.api.state.getMeCalls, 1)
  assert.equal(fixture.gateway.state.started, true)
  fixture.gateway.message(dmMessage({ id: '1' }))
  assert.deepEqual(fixture.inputs, [], 'handlers are registered but READY has not arrived')
  fixture.gateway.ready()
  fixture.gateway.message(dmMessage({ id: '2' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['hello'])
})

test('a rejected token (401) fails the start; the gateway is never started', async () => {
  const fixture = makeFixture({ apiOptions: { getMe: () => Promise.reject(apiError(401)) } })
  await assert.rejects(fixture.runtime.start(), /the bot token was rejected \(401\); check the environment variable that holds it/)
  assert.equal(fixture.gateway.state.started, false)
})

test('a token that is not a bot account fails the start', async () => {
  const fixture = makeFixture({ apiOptions: { getMe: () => Promise.resolve({ id: '1', username: 'u', bot: false }) } })
  await assert.rejects(fixture.runtime.start(), /does not belong to a bot account/)
  assert.equal(fixture.gateway.state.started, false)
})

test('a network error while verifying the token only warns and the start continues', async () => {
  const fixture = makeFixture({ apiOptions: { getMe: () => Promise.reject(apiError(undefined, {}, 'discord getMe network request failed')) } })
  await fixture.runtime.start()
  assert.equal(fixture.gateway.state.started, true)
  assert.match(fixture.logger.warns().join('\n'), /could not verify the bot token \(discord getMe network request failed\)/)
  await fixture.runtime.stop()
})

test('stop during getMe: the gateway is not started once getMe returns', async () => {
  let release: () => void = () => {}
  const fixture = makeFixture({
    apiOptions: { getMe: () => new Promise((resolve) => { release = () => resolve({ id: BOT_ID, bot: true }) }) },
  })
  const starting = fixture.runtime.start()
  await settle()
  await fixture.runtime.stop()
  release()
  await starting
  assert.equal(fixture.gateway.state.started, false)
})

test('start is refused twice and after stop; stop is idempotent', async () => {
  const fixture = makeFixture()
  await fixture.runtime.start()
  await assert.rejects(fixture.runtime.start(), /already started/)
  await fixture.runtime.stop()
  await fixture.runtime.stop()
  assert.equal(fixture.gateway.state.stopped, 1)
  await assert.rejects(fixture.runtime.start(), /already stopped/)
})

test('after stop no message reaches input, even after a late READY', async () => {
  const fixture = makeFixture()
  await fixture.runtime.start()
  fixture.gateway.ready()
  await fixture.runtime.stop()
  fixture.gateway.message(dmMessage({ id: '1' }))
  fixture.gateway.ready()
  fixture.gateway.message(dmMessage({ id: '2' }))
  assert.deepEqual(fixture.inputs, [])
  assert.equal(await fixture.runtime.send(textBubble('x')), false)
})

test('the bot id comes from READY; a READY without one is warned about once until a later READY supplies it', async (t) => {
  const fixture = makeFixture()
  await fixture.runtime.start()
  t.after(() => fixture.runtime.stop())
  fixture.gateway.ready({ username: 'no-id' })
  fixture.gateway.ready({ username: 'still-no-id' })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.logger.warns().filter((line) => /did not include a bot user id/.test(line)).length, 1)

  fixture.gateway.ready()
  fixture.gateway.message(dmMessage({ id: '2', userId: BOT_ID }))
  await settle()
  assert.deepEqual(fixture.inputs, [], "the bot's own message is never input")
  fixture.gateway.message(dmMessage({ id: '3' }))
  await settle()
  assert.deepEqual(fixture.inputs, ['hello'])
})
