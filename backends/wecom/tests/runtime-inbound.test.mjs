import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createFixture,
  groupFrame,
  silentLogger,
  singleFrame,
  startReady,
} from './helpers.mjs'

async function readyFixture(options = {}) {
  const fixture = await startReady(createFixture(options))
  return fixture
}

test('inbound: single text enters core once and reply goes to sender', async () => {
  const fixture = await readyFixture()
  fixture.client.emit('message', singleFrame({ text: 'hello' }))
  assert.deepEqual(fixture.core, ['hello'])
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.equal(fixture.client.sent[0].chatId, 'u1')
  assert.deepEqual(fixture.client.sent[0].body, {
    msgtype: 'markdown',
    markdown: { content: 'reply' },
  })
  await fixture.runtime.stop()
})

test('inbound: group text replies to chatid', async () => {
  const fixture = await readyFixture()
  fixture.client.emit('message', groupFrame({ chatid: 'group-1', text: '@机器人 hi' }))
  assert.deepEqual(fixture.core, ['hi'])
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.equal(fixture.client.sent[0].chatId, 'group-1')
  await fixture.runtime.stop()
})

test('inbound: allowedUsers rejects without pinning the window', async () => {
  const fixture = await readyFixture({ config: { allowedUsers: ['allowed'] } })
  fixture.client.emit('message', singleFrame({ userid: 'allowed', text: 'first' }))
  assert.deepEqual(fixture.core, ['first'])

  fixture.client.emit('message', singleFrame({ msgid: 'm2', userid: 'blocked', text: 'second' }))
  assert.deepEqual(fixture.core, ['first'])
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.equal(fixture.client.sent[0].chatId, 'allowed')
  await fixture.runtime.stop()
})

test('inbound: duplicate msgid is ignored', async () => {
  const fixture = await readyFixture()
  const frame = singleFrame({ msgid: 'same', text: 'once' })
  fixture.client.emit('message', frame)
  fixture.client.emit('message', structuredClone(frame))
  assert.deepEqual(fixture.core, ['once'])
  await fixture.runtime.stop()
})

test('inbound: quote is prepended as > lines', async () => {
  const fixture = await readyFixture()
  fixture.client.emit('message', singleFrame({
    text: 'body',
    body: {
      quote: { msgtype: 'text', text: { content: 'quoted\r\nlines' } },
    },
  }))
  assert.deepEqual(fixture.core, ['> quoted\n> lines\nbody'])
  await fixture.runtime.stop()
})

test('inbound: group mention stripped before quote; quote @ preserved', async () => {
  const fixture = await readyFixture()
  fixture.client.emit('message', groupFrame({
    text: '@机器人 body',
    body: {
      quote: { msgtype: 'text', text: { content: '@alice quoted' } },
    },
  }))
  assert.deepEqual(fixture.core, ['> @alice quoted\nbody'])
  await fixture.runtime.stop()
})

test('inbound: mixed text+image sends text only; image-only is ignored', async () => {
  const fixture = await readyFixture()
  fixture.client.emit('message', singleFrame({
    msgid: 'mixed-1',
    body: {
      msgid: 'mixed-1',
      msgtype: 'mixed',
      text: undefined,
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: 'a' } },
          { msgtype: 'image', image: { url: 'x' } },
          { msgtype: 'text', text: { content: 'b' } },
        ],
      },
    },
  }))
  fixture.client.emit('message', singleFrame({
    msgid: 'mixed-2',
    body: {
      msgid: 'mixed-2',
      msgtype: 'mixed',
      text: undefined,
      mixed: { msg_item: [{ msgtype: 'image', image: { url: 'x' } }] },
    },
  }))
  assert.deepEqual(fixture.core, ['a\nb'])
  await fixture.runtime.stop()
})

test('inbound: non-text, event and malformed frames are ignored', async () => {
  const fixture = await readyFixture()
  const frames = [
    { cmd: 'aibot_event_callback', body: {} },
    { cmd: 'aibot_msg_callback', body: { msgid: 'x', chattype: 'single', from: { userid: 'u1' }, msgtype: 'image' } },
    singleFrame({ msgid: 'bad-chat', body: { chattype: 'channel' } }),
    null,
  ]
  for (const frame of frames) fixture.client.emit('message', frame)
  assert.deepEqual(fixture.core, [])
  await fixture.runtime.stop()
})

test('inbound: the pinned window is visible before core runs', async () => {
  let runtime
  const replies = []
  const fixture = createFixture({
    sendInput: (text) => {
      fixture.core.push(text)
      replies.push(runtime.send('reply'))
    },
  })
  runtime = fixture.runtime
  await runtime.start()
  fixture.client.emit('authenticated')
  fixture.client.emit('message', groupFrame({ chatid: 'group-1', text: '@机器人 seed' }))

  assert.equal(await replies[0], true)
  assert.equal(fixture.client.sent[0].chatId, 'group-1')
  await runtime.stop()
})

test('inbound: stop prevents later core calls', async () => {
  const fixture = await readyFixture()
  fixture.client.emit('message', singleFrame({ msgid: 'm1' }))
  assert.equal(fixture.core.length, 1)
  await fixture.runtime.stop()
  fixture.client.emit('message', singleFrame({ msgid: 'm2' }))
  assert.equal(fixture.core.length, 1)
})

test('inbound: core input throw/reject is logged and later messages still work', async () => {
  let calls = 0
  const fixture = createFixture({
    sendInput: () => {
      calls += 1
      if (calls === 1) throw new Error('core boom')
      if (calls === 2) return Promise.reject(new Error('core reject'))
    },
  })
  await fixture.runtime.start()
  fixture.client.emit('authenticated')
  fixture.client.emit('message', singleFrame({ msgid: 'm1', text: 'one' }))
  fixture.client.emit('message', singleFrame({ msgid: 'm2', text: 'two' }))
  fixture.client.emit('message', singleFrame({ msgid: 'm3', text: 'three' }))
  assert.equal(calls, 3)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const logs = JSON.stringify(fixture.logger.entries)
  assert.match(logs, /core input/)
  assert.equal(logs.includes('one'), false)
  await fixture.runtime.stop()
})

test('inbound: logs do not contain body, quote, chatId or sender', async () => {
  const logger = silentLogger()
  const fixture = createFixture({ logger })
  await fixture.runtime.start()
  fixture.client.emit('authenticated')
  fixture.client.emit('message', groupFrame({
    chatid: 'SECRET-CHAT-ID',
    userid: 'SECRET-SENDER-ID',
    text: '@机器人 SECRET-BODY',
    body: {
      quote: { msgtype: 'text', text: { content: 'SECRET-QUOTE' } },
    },
  }))
  await fixture.runtime.stop()
  const text = JSON.stringify(logger.entries)
  for (const value of ['SECRET-CHAT-ID', 'SECRET-SENDER-ID', 'SECRET-BODY', 'SECRET-QUOTE']) {
    assert.equal(text.includes(value), false, `log leaked ${value}`)
  }
})
