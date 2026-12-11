import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BOT,
  CHANNEL,
  OTHER_USER,
  USER,
  createFakeApi,
  dmMessage,
  guildMessage,
  makeRuntime,
  tick,
} from './helpers.mjs'

async function started(options = {}) {
  const fixture = makeRuntime(options)
  await fixture.runtime.start()
  fixture.gateway.emitReady(BOT)
  return fixture
}

test('runtime inbound: output point is updated before core can send a reply', async () => {
  const api = createFakeApi()
  let fixture
  let reply = null
  const sendInput = (text) => {
    fixture.core.push(text)
    reply = fixture.runtime.send('reply')
  }
  fixture = makeRuntime({ api, sendInput })
  await fixture.runtime.start()
  fixture.gateway.emitReady(BOT)
  fixture.gateway.emitMessage(dmMessage({ content: 'question' }))

  assert.equal(fixture.core.length, 1)
  assert.equal(await reply, true)
  assert.equal(api.state.createCalls.length, 1)
  assert.equal(api.state.createCalls[0].channelId, CHANNEL)
  assert.equal(api.state.createCalls[0].content, 'reply')
  await fixture.runtime.stop()
})

test('runtime inbound: one bubble calls core exactly once, multiline is not split', async () => {
  const fixture = await started()
  fixture.gateway.emitMessage(dmMessage({ content: 'line1\nline2\nline3' }))
  assert.deepEqual(fixture.core, ['line1\nline2\nline3'])
  await fixture.runtime.stop()
})

test('runtime inbound: duplicate message ids are dropped by the LRU', async () => {
  const fixture = await started()
  const message = dmMessage({ id: '900000000000000020' })
  fixture.gateway.emitMessage(message)
  fixture.gateway.emitMessage(message)
  assert.equal(fixture.core.length, 1)
  await fixture.runtime.stop()
})

test('runtime inbound: not started and stopped runtimes do not call core', async () => {
  const fixture = makeRuntime()
  fixture.runtime.handleMessageCreate(dmMessage())
  assert.equal(fixture.core.length, 0)

  await fixture.runtime.start()
  fixture.gateway.emitReady(BOT)
  fixture.gateway.emitMessage(dmMessage({ id: '900000000000000030' }))
  assert.equal(fixture.core.length, 1)

  await fixture.runtime.stop()
  fixture.runtime.handleMessageCreate(dmMessage({ id: '900000000000000031' }))
  assert.equal(fixture.core.length, 1)
})

test('runtime inbound: allowedUsers and guild mention filtering', async () => {
  const fixture = await started({ config: { allowedUsers: [USER] } })
  fixture.gateway.emitMessage(guildMessage())
  fixture.gateway.emitMessage(guildMessage({
    id: '900000000000000040',
    authorId: OTHER_USER,
  }))
  assert.equal(fixture.core.length, 1)
  await fixture.runtime.stop()
})

test('runtime inbound: core sync throw and promise rejection are swallowed', async () => {
  const throwing = await started({
    sendInput: () => { throw new Error('sync boom') },
  })
  throwing.gateway.emitMessage(dmMessage({ id: '900000000000000050' }))
  assert.ok(throwing.logger.entries.some((entry) => entry.level === 'warn'))
  await throwing.runtime.stop()

  const rejecting = await started({
    sendInput: async () => { throw new Error('async boom') },
  })
  rejecting.gateway.emitMessage(dmMessage({ id: '900000000000000051' }))
  await tick()
  assert.ok(rejecting.logger.entries.some(
    (entry) => entry.level === 'warn' && String(entry.args[0]).includes('core input failed'),
  ))
  await rejecting.runtime.stop()
})

test('runtime inbound: the first valid input pins the window; later chats are ignored', async () => {
  const api = createFakeApi()
  const fixture = makeRuntime({ api })
  await fixture.runtime.start()
  fixture.gateway.emitReady(BOT)

  fixture.gateway.emitMessage(dmMessage({
    id: '900000000000000060',
    channelId: '111111111111111111',
  }))
  assert.equal(fixture.core.length, 1)

  const firstSend = fixture.runtime.send('first')
  await firstSend
  const firstCall = api.state.createCalls[0]
  assert.equal(firstCall.channelId, '111111111111111111')

  // A normal message from another chat is silently ignored: the output point
  // is the pinned window, not the last input.
  fixture.gateway.emitMessage(dmMessage({
    id: '900000000000000061',
    channelId: '222222222222222222',
  }))
  assert.equal(fixture.core.length, 1)
  await fixture.runtime.send('second')
  assert.equal(api.state.createCalls[1].channelId, '111111111111111111')
  await fixture.runtime.stop()
})

test('runtime inbound: botId-null defensive drop logs only once', async () => {
  const fixture = makeRuntime()
  await fixture.runtime.start()
  fixture.gateway.emitMessage(dmMessage({ id: '900000000000000070' }))
  fixture.gateway.emitMessage(dmMessage({ id: '900000000000000071' }))
  assert.equal(fixture.core.length, 0)
  const warnings = fixture.logger.entries.filter(
    (entry) => String(entry.args[0]).includes('before Gateway READY'),
  )
  assert.equal(warnings.length, 1)
  await fixture.runtime.stop()
})
