import test from 'node:test'
import assert from 'node:assert/strict'

import { createRuntime } from '../src/runtime.mjs'
import {
  FakeClient,
  createFixture,
  deferred,
  makeConfig,
  silentLogger,
  singleFrame,
  startReady,
  waitFor,
} from './helpers.mjs'

function coreInput(core) {
  return (text) => {
    core.push(text)
  }
}

test('lifecycle: start returns before authentication and send waits for ready', async () => {
  const fixture = createFixture()
  await fixture.runtime.start()
  assert.equal(fixture.client.connectCalls, 1)
  assert.equal(await fixture.runtime.send('before auth'), false)
  await assert.rejects(fixture.runtime.start(), /already started/)

  fixture.client.emit('authenticated')
  // Ready but no output point yet.
  assert.equal(await fixture.runtime.send('no output'), false)

  fixture.client.emit('message', singleFrame())
  assert.equal(fixture.core.length, 1)
  assert.equal(await fixture.runtime.send('ready'), true)
  await fixture.runtime.stop()
})

test('lifecycle: authentication arrives in the background after start', async () => {
  const fixture = createFixture()
  await fixture.runtime.start()
  fixture.client.emit('authenticated')
  fixture.client.emit('message', singleFrame({ text: 'seed' }))
  assert.deepEqual(fixture.core, ['seed'])
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.deepEqual(fixture.client.sent[0], {
    chatId: 'u1',
    body: { msgtype: 'markdown', markdown: { content: 'reply' } },
  })
  await fixture.runtime.stop()
})

test('lifecycle: network errors do not reject start and only update logs', async () => {
  const client = new FakeClient()
  client.connect = () => {
    client.emit('error', Object.assign(new Error('network down'), { code: 'ECONNRESET' }))
    client.emit('disconnected')
    client.emit('reconnecting', 2)
    return client
  }
  const fixture = createFixture({ client })
  await fixture.runtime.start()
  assert.equal(await fixture.runtime.send('not ready'), false)
  const text = JSON.stringify(fixture.logger.entries)
  assert.match(text, /ECONNRESET/)
  assert.equal(text.includes('network down'), false)
  await fixture.runtime.stop()
})

test('lifecycle: terminal auth error does not reject an already returned start', async () => {
  const client = new FakeClient()
  client.connect = () => {
    client.emit('error', Object.assign(new Error('auth failed'), {
      code: 'WS_AUTH_FAILURE_EXHAUSTED',
    }))
    return client
  }
  const fixture = createFixture({ client })
  await fixture.runtime.start()
  assert.equal(await fixture.runtime.send('not ready'), false)
  assert.match(JSON.stringify(fixture.logger.entries), /WS_AUTH_FAILURE_EXHAUSTED/)
  await fixture.runtime.stop()
})

test('lifecycle: stop interrupts a pending createClient and start cleans up', async () => {
  const gate = deferred()
  const logger = silentLogger()
  const runtime = createRuntime({
    config: makeConfig(),
    logger,
    sendInput: () => {},
    createClient: () => gate.promise,
  })

  const starting = runtime.start()
  await runtime.stop()
  const client = new FakeClient()
  gate.resolve(client)

  await assert.rejects(starting, /stopped/i)
  assert.equal(client.disconnectCalls, 1)
  assert.equal(client.removed, true)
  assert.equal(await runtime.send('after stop'), false)
})

test('lifecycle: a synchronous connect throw fails start and cleans the client', async () => {
  const client = new FakeClient()
  client.connect = () => {
    throw new Error('connect boom')
  }
  const fixture = createFixture({ client })

  await assert.rejects(fixture.runtime.start(), /connect boom/)
  assert.equal(client.disconnectCalls, 1)
  assert.equal(client.removed, true)
  assert.equal(await fixture.runtime.send('after failure'), false)
  await fixture.runtime.stop()
})

test('lifecycle: stop is idempotent and start after stop is rejected', async () => {
  const fixture = createFixture()
  await fixture.runtime.start()
  await fixture.runtime.stop()
  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send('after stop'), false)
  await assert.rejects(fixture.runtime.start(), /already stopped/)
})

test('lifecycle: disconnected/reconnecting/authenticated drive send availability', async () => {
  const fixture = createFixture()
  await fixture.runtime.start()
  fixture.client.emit('authenticated')
  fixture.client.emit('message', singleFrame())

  assert.equal(await fixture.runtime.send('one'), true)
  fixture.client.emit('disconnected')
  assert.equal(await fixture.runtime.send('two'), false)
  fixture.client.emit('reconnecting', 3)
  assert.equal(await fixture.runtime.send('three'), false)
  fixture.client.emit('authenticated')
  assert.equal(await fixture.runtime.send('four'), true)
  await fixture.runtime.stop()
})

test('lifecycle: terminal reconnect error stops sends and does not reconnect', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame())
  assert.equal(await fixture.runtime.send('before error'), true)

  fixture.client.emit('error', Object.assign(new Error('reconnect exhausted'), {
    code: 'WS_RECONNECT_EXHAUSTED',
  }))
  assert.equal(await fixture.runtime.send('after error'), false)
  assert.equal(fixture.client.connectCalls, 1)
  assert.match(JSON.stringify(fixture.logger.entries), /WS_RECONNECT_EXHAUSTED/)
  await fixture.runtime.stop()
})

test('lifecycle: kicked event clears ready without reconnect', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame())
  fixture.client.emit('event.disconnected_event')
  assert.equal(await fixture.runtime.send('after kick'), false)
  assert.equal(fixture.client.connectCalls, 1)
  assert.match(JSON.stringify(fixture.logger.entries), /connection replaced/)
  await fixture.runtime.stop()
})

test('lifecycle: stale client events after stop do not reach core', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame({ msgid: 'm1' }))
  assert.equal(fixture.core.length, 1)

  await fixture.runtime.stop()
  fixture.client.emit('authenticated')
  fixture.client.emit('message', singleFrame({ msgid: 'm2', text: 'late' }))
  assert.equal(fixture.core.length, 1)
  assert.equal(await fixture.runtime.send('late'), false)
})

test('lifecycle: logs never contain secret, bot id, body, chat id or msgid', async () => {
  const secret = 'SUPER-SECRET-VALUE'
  const botId = 'BOT-ID-VALUE'
  const logger = silentLogger()
  const core = []
  const fixture = createFixture({
    config: { botId, secret },
    logger,
    sendInput: coreInput(core),
  })
  await fixture.runtime.start()
  fixture.client.emit('authenticated')
  fixture.client.emit('message', singleFrame({
    msgid: 'MSG-ID-VALUE',
    userid: 'SENDER-ID-VALUE',
    text: 'MESSAGE-BODY-VALUE',
    body: { chatid: 'CHAT-ID-VALUE' },
  }))
  fixture.client.emit('error', Object.assign(new Error('LEAK-SECRET-VALUE'), {
    code: 'ECONNRESET',
  }))
  await fixture.runtime.stop()

  const text = JSON.stringify(logger.entries)
  for (const value of [secret, botId, 'MESSAGE-BODY-VALUE', 'CHAT-ID-VALUE', 'SENDER-ID-VALUE', 'MSG-ID-VALUE', 'LEAK-SECRET-VALUE']) {
    assert.equal(text.includes(value), false, `log leaked ${value}`)
  }
})

test('lifecycle: ordinary Authentication failed errors log auth-failed without message', async () => {
  const client = new FakeClient()
  client.connect = () => {
    client.emit('error', new Error('Authentication failed: raw-secret-ish'))
    return client
  }
  const fixture = createFixture({ client })
  await fixture.runtime.start()
  const text = JSON.stringify(fixture.logger.entries)
  assert.match(text, /auth-failed/)
  assert.equal(text.includes('Authentication failed'), false)
  assert.equal(text.includes('raw-secret-ish'), false)
  await fixture.runtime.stop()
})

test('lifecycle: runtime.start has a starting guard', async () => {
  const gate = deferred()
  const runtime = createRuntime({
    config: makeConfig(),
    logger: silentLogger(),
    sendInput: () => {},
    createClient: () => gate.promise,
  })

  const first = runtime.start()
  await assert.rejects(runtime.start(), /already starting/)
  const client = new FakeClient()
  gate.resolve(client)
  await first
  assert.equal(client.connectCalls, 1)
  await runtime.stop()
})

test('lifecycle: runtime rejects a non-array allowedUsers (fail closed)', () => {
  for (const allowedUsers of [null, 'u1', {}, 1]) {
    assert.throws(() => createRuntime({
      config: makeConfig({ allowedUsers }),
      logger: silentLogger(),
      sendInput: () => {},
      createClient: async () => new FakeClient(),
    }), /allowedUsers/)
  }
})

test('lifecycle: waitFor smoke and deferred helper are usable', async () => {
  let ready = false
  setTimeout(() => { ready = true }, 5)
  await waitFor(() => ready)
  const gate = deferred()
  gate.resolve(1)
  assert.equal(await gate.promise, 1)
})
