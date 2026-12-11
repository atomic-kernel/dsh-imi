import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SESSION_WEBHOOK,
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

test('runtime inbound: ACK is sent before core input', async () => {
  const order = []
  let fixture
  fixture = await startedFixture({ sendInput: () => { order.push('core') } })
  const original = fixture.client.socketCallBackResponse.bind(fixture.client)
  fixture.client.socketCallBackResponse = (messageId, result) => {
    order.push('ack')
    original(messageId, result)
  }
  fixture.client.emit(payload())
  assert.deepEqual(order, ['ack', 'core'])
  assert.deepEqual(fixture.client.acks[0], {
    messageId: 'stream-msg-1',
    result: { success: true },
  })
  await fixture.runtime.stop()
})

test('runtime inbound: invalid JSON is ACKed and discarded', async () => {
  const fixture = await startedFixture()
  fixture.client.emit('{not json')
  await waitFor(() => fixture.client.acks.length === 1, { label: 'ACK for bad JSON' })
  assert.equal(fixture.inputs.length, 0)
  await fixture.runtime.stop()
})

test('runtime inbound: string and object callback data both work', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(JSON.stringify(payload({ msgId: 'msg-string' })))
  fixture.client.emit(payload({ msgId: 'msg-object' }))
  assert.deepEqual(fixture.inputs, ['hello', 'hello'])
  await fixture.runtime.stop()
})

test('runtime inbound: groups require isInAtList and strip the leading mention', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(payload({
    msgId: 'g-1',
    conversationType: '2',
    conversationId: 'group-1',
    isInAtList: false,
    text: { content: '@bot hi' },
  }))
  assert.equal(fixture.inputs.length, 0)

  fixture.client.emit(payload({
    msgId: 'g-2',
    conversationType: '2',
    conversationId: 'group-1',
    isInAtList: true,
    text: { content: '@bot hi' },
  }))
  assert.deepEqual(fixture.inputs, ['hi'])
  await fixture.runtime.stop()
})

test('runtime inbound: allowedUsers filters by senderStaffId or senderId', async () => {
  const fixture = await startedFixture({ allowedUsers: ['staff-1', 'fallback-user'] })
  fixture.client.emit(payload({ msgId: 'a-1', senderStaffId: 'staff-2', senderId: 'other' }))
  assert.equal(fixture.inputs.length, 0)

  fixture.client.emit(payload({ msgId: 'a-2', senderStaffId: undefined, senderId: 'fallback-user' }))
  assert.deepEqual(fixture.inputs, ['hello'])
  await fixture.runtime.stop()
})

test('runtime inbound: self messages are ignored', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(payload({ chatbotUserId: 'staff-1' }))
  assert.equal(fixture.inputs.length, 0)
  await fixture.runtime.stop()
})

test('runtime inbound: duplicate msgId is delivered once', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(payload({ msgId: 'dup-1' }))
  fixture.client.emit(payload({ msgId: 'dup-1' }))
  assert.deepEqual(fixture.inputs, ['hello'])
  assert.equal(fixture.client.acks.length, 2)
  await fixture.runtime.stop()
})

test('runtime inbound: quote JSON is assembled before core input', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(payload({
    text: {
      content: 'hello',
      isReplyMsg: true,
      repliedMsg: { msgType: 'text', content: JSON.stringify({ text: 'quoted body' }) },
    },
  }))
  assert.deepEqual(fixture.inputs, ['> quoted body\nhello'])
  await fixture.runtime.stop()
})

test('runtime inbound: the bootstrap pin target is visible before core input', async () => {
  let fixture
  let probe
  fixture = await startedFixture({
    sendInput: () => {
      probe = fixture.runtime.send('probe')
    },
  })
  fixture.client.emit(payload())
  assert.ok(probe, 'core input should have run')
  assert.equal(await probe, true)
  assert.equal(fixture.api.calls[0].text, 'probe')
  await fixture.runtime.stop()
})

test('runtime inbound: ACK failure is logged but processing continues', async () => {
  const fixture = await startedFixture({ ackThrows: true })
  fixture.client.emit(payload())
  assert.deepEqual(fixture.inputs, ['hello'])
  assert.ok(fixture.logger.entries.some(([level, line]) => level === 'warn' && line.includes('ack failed')))
  await fixture.runtime.stop()
})

test('runtime inbound: untrusted and expired webhooks are discarded', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(payload({ msgId: 'bad-url', sessionWebhook: 'http://evil.example/x' }))
  fixture.client.emit(payload({ msgId: 'expired', sessionWebhookExpiredTime: Date.now() - 1 }))
  assert.equal(fixture.inputs.length, 0)
  assert.equal(await fixture.runtime.send('x'), false)
  await fixture.runtime.stop()
})

test('runtime inbound: callbacks after stop are neither ACKed nor delivered', async () => {
  const fixture = await startedFixture()
  await fixture.runtime.stop()
  fixture.client.emit(payload({ msgId: 'after-stop' }))
  assert.equal(fixture.client.acks.length, 0)
  assert.equal(fixture.inputs.length, 0)
})
