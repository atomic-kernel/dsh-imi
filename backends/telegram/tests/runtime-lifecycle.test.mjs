import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createClock,
  createFakeApi,
  makeFixture,
  memoryState,
  startFixture,
  waitFor,
} from './helpers.mjs'

test('runtime lifecycle: starts, initializes cursor from the latest update and flushes on stop', async (t) => {
  const api = createFakeApi({
    initial: [{ update_id: 40 }, { update_id: 41 }],
  })
  const fixture = makeFixture({ api })
  await fixture.runtime.start()

  assert.equal(api.state.getMeCalls, 1)
  assert.equal(api.state.webhookCalls, 1)
  assert.deepEqual(api.state.getUpdatesCalls[0], { offset: -1, timeout: 0 })
  assert.equal(fixture.state.state.cursor, 42)
  assert.deepEqual(fixture.state.state.saves[0], { cursor: 42, seen: [] })
  assert.ok(fixture.logger.entries.some(
    (entry) => entry.args[0].startsWith('[dsh-imi:backend:telegram] started'),
  ))
  for (const entry of fixture.logger.entries) {
    assert.equal(entry.args.join(' ').includes('TESTTOKEN'), false)
  }

  await fixture.runtime.stop()
  assert.equal(fixture.state.state.flushCalls, 1)
  assert.equal(api.state.aborted, true)
})

test('runtime lifecycle: an empty chat starts polling from cursor 0', async () => {
  const api = createFakeApi({ initial: [] })
  const fixture = makeFixture({ api })
  await fixture.runtime.start()
  assert.equal(fixture.state.state.cursor, 0)
  await waitFor(() => api.state.getUpdatesCalls.length >= 2)
  assert.equal(api.state.getUpdatesCalls[1].offset, 0)
  await fixture.runtime.stop()
})

test('runtime lifecycle: a saved cursor skips the initial offset=-1 probe', async () => {
  const api = createFakeApi()
  const fixture = makeFixture({
    api,
    stateOptions: { cursor: 100, seen: [99] },
  })
  await fixture.runtime.start()
  await waitFor(() => api.state.getUpdatesCalls.length >= 1)
  assert.equal(api.state.getUpdatesCalls[0].offset, 100)
  assert.equal(
    api.state.getUpdatesCalls.some((call) => call.offset === -1),
    false,
  )
  await fixture.runtime.stop()
})

test('runtime lifecycle: a configured webhook fails start and never polls', async () => {
  const api = createFakeApi({ webhook: { url: 'https://example.invalid/hook' } })
  const fixture = makeFixture({ api })
  await assert.rejects(fixture.runtime.start(), (error) => {
    assert.match(error.message, /webhook/)
    assert.match(error.message, /remove/)
    return true
  })
  assert.equal(api.state.getUpdatesCalls.length, 0)
  assert.equal(fixture.state.state.loadCalls, 0)
  assert.equal(fixture.state.state.flushCalls, 1)
  assert.ok(fixture.logger.entries.some((entry) => entry.level === 'error'))
  await fixture.runtime.stop()
})

test('runtime lifecycle: getMe must return a bot identity', async () => {
  const api = createFakeApi({ bot: { id: 123, is_bot: false } })
  const fixture = makeFixture({ api })
  await assert.rejects(fixture.runtime.start(), /bot identity/)
  assert.equal(api.state.webhookCalls, 0)
  await fixture.runtime.stop()
})

test('runtime lifecycle: webhook lookup errors fail start', async () => {
  const api = createFakeApi({ webhookError: new Error('lookup failed') })
  const fixture = makeFixture({ api })
  await assert.rejects(fixture.runtime.start(), /lookup failed/)
  assert.equal(api.state.getUpdatesCalls.length, 0)
  await fixture.runtime.stop()
})

test('runtime lifecycle: start twice and start after stop are rejected', async (t) => {
  const fixture = await startFixture(t)
  await assert.rejects(fixture.runtime.start(), /already started/)
  await fixture.runtime.stop()
  await assert.rejects(fixture.runtime.start(), /already stopped/)
})

test('runtime lifecycle: stop before start is safe and later sends stay false', async () => {
  const fixture = makeFixture({ api: createFakeApi(), state: memoryState() })
  await fixture.runtime.stop()
  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send('hello'), false)
  await assert.rejects(fixture.runtime.start(), /already stopped/)
})

test('runtime lifecycle: getUpdates errors are retried with injected sleep', async (t) => {
  let calls = 0
  const clock = createClock(0)
  const api = createFakeApi({
    onUpdates: async ({ signal }) => {
      calls += 1
      if (calls === 1) {
        throw Object.assign(new Error('network down'), { code: 'NETWORK_ERROR' })
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }))
        }, { once: true })
      })
    },
  })
  const fixture = await startFixture(t, {
    api,
    clock,
    stateOptions: { cursor: 1 },
    runtimeOptions: { retryBaseMs: 10, retryMaxMs: 10 },
  })
  await waitFor(() => clock.sleeps.length >= 1)
  assert.deepEqual(clock.sleeps, [10])
  await waitFor(() => api.state.getUpdatesCalls.length >= 2)
  assert.ok(fixture.logger.entries.some((entry) => entry.args[0].includes('getUpdates failed')))
})
