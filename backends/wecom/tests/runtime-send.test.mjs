import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createFixture,
  deferred,
  singleFrame,
  startReady,
  waitFor,
} from './helpers.mjs'

async function readyWithOutput(config = {}) {
  const fixture = createFixture({ config })
  await startReady(fixture)
  fixture.client.emit('message', singleFrame({ text: 'seed' }))
  return fixture
}

function sentTexts(client) {
  return client.sent.map((call) => call.body.markdown.content)
}

test('send: not ready, no output, stopped and invalid text return false', async () => {
  const fixture = createFixture()
  await fixture.runtime.start()
  assert.equal(await fixture.runtime.send('before auth'), false)

  fixture.client.emit('authenticated')
  assert.equal(await fixture.runtime.send('no output'), false)

  fixture.client.emit('message', singleFrame())
  assert.equal(await fixture.runtime.send('ok'), true)
  assert.equal(await fixture.runtime.send(123), false)
  assert.equal(await fixture.runtime.send(''), false)
  assert.equal(await fixture.runtime.send('   '), false)

  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send('after stop'), false)
})

test('send: markdown payload and conversation target', async () => {
  const fixture = await readyWithOutput()
  assert.equal(await fixture.runtime.send('hello'), true)
  assert.deepEqual(fixture.client.sent[0], {
    chatId: 'u1',
    body: { msgtype: 'markdown', markdown: { content: 'hello' } },
  })
  await fixture.runtime.stop()
})

test('send: lossless UTF-8 segmentation at 18000 bytes', async () => {
  const fixture = await readyWithOutput()
  const text = `${'中文😀'.repeat(3_000)}\nfooter`
  assert.equal(await fixture.runtime.send(text), true)

  const chunks = sentTexts(fixture.client)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0)
    assert.ok(Buffer.byteLength(chunk, 'utf8') <= 18_000)
  }
  assert.equal(chunks.at(-1).endsWith('footer'), true)
  for (const call of fixture.client.sent) assert.equal(call.chatId, 'u1')
  await fixture.runtime.stop()
})

test('send: serial calls keep call order and chunk continuity', async () => {
  const fixture = await readyWithOutput({ sendTimeoutMs: 2_000 })
  const gates = []
  fixture.client.sendHandler = () => {
    const gate = deferred()
    gates.push(gate)
    return gate.promise
  }

  const long = 'a'.repeat(18_001)
  const first = fixture.runtime.send(long)
  await waitFor(() => fixture.client.sent.length === 1)
  gates[0].resolve({ errcode: 0 })
  await waitFor(() => fixture.client.sent.length === 2)
  gates[1].resolve({ errcode: 0 })
  assert.equal(await first, true)

  fixture.client.sendHandler = () => Promise.resolve({ errcode: 0 })
  assert.equal(await fixture.runtime.send('B'), true)
  assert.equal(await fixture.runtime.send('C'), true)

  const chunks = sentTexts(fixture.client)
  assert.equal(chunks.length, 4)
  assert.equal(chunks.slice(0, 2).join(''), long)
  assert.equal(chunks[2], 'B')
  assert.equal(chunks[3], 'C')
  for (const call of fixture.client.sent) assert.equal(call.chatId, 'u1')
  await fixture.runtime.stop()
})

test('send: a late disconnect after the final ack does not turn success into false', async () => {
  const fixture = await readyWithOutput()
  fixture.client.sendHandler = () => {
    fixture.client.emit('disconnected')
    return Promise.resolve({ errcode: 0 })
  }
  assert.equal(await fixture.runtime.send('delivered'), true)
  await fixture.runtime.stop()
})

test('send: sequential sends are dispatched immediately after settle', async () => {
  const fixture = await readyWithOutput()
  for (let index = 0; index < 5; index += 1) {
    assert.equal(await fixture.runtime.send(`message-${index}`), true)
  }
  assert.deepEqual(sentTexts(fixture.client), [
    'message-0',
    'message-1',
    'message-2',
    'message-3',
    'message-4',
  ])
  await fixture.runtime.stop()
})

test('send: an in-flight send settles false at its deadline', async () => {
  const fixture = await readyWithOutput({ sendTimeoutMs: 30 })
  const gate = deferred()
  fixture.client.sendHandler = () => gate.promise

  const first = fixture.runtime.send('first')
  await waitFor(() => fixture.client.sent.length === 1)
  assert.equal(await first, false)
  gate.resolve({ errcode: 0 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(fixture.client.sent.length, 1)
  await fixture.runtime.stop()
})

test('send: stop in flight does not send later chunks', async () => {
  const fixture = await readyWithOutput({ sendTimeoutMs: 1_000 })
  const gate = deferred()
  fixture.client.sendHandler = () => gate.promise

  const pending = fixture.runtime.send('x'.repeat(18_001))
  await waitFor(() => fixture.client.sent.length === 1)
  await fixture.runtime.stop()
  assert.equal(await pending, false)

  gate.resolve({ errcode: 0 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(fixture.client.sent.length, 1)
  assert.equal(fixture.client.disconnectCalls, 1)
  await fixture.runtime.stop()
})

test('send: ack reject, resolved nonzero, and next send recovery', async () => {
  const fixture = await readyWithOutput()
  fixture.client.sendHandler = () => Promise.reject(
    Object.assign(new Error('ack failed'), { errcode: 45009 }),
  )
  assert.equal(await fixture.runtime.send('bad ack'), false)
  const logs = JSON.stringify(fixture.logger.entries)
  assert.match(logs, /45009/)
  assert.equal(logs.includes('ack failed'), false)

  fixture.client.sendHandler = () => Promise.resolve({ errcode: 48002 })
  assert.equal(await fixture.runtime.send('resolved nonzero'), false)

  fixture.client.sendHandler = null
  assert.equal(await fixture.runtime.send('recovered'), true)
  await fixture.runtime.stop()
})

test('send: synchronous SDK throw returns false and the next send proceeds', async () => {
  const fixture = await readyWithOutput()
  fixture.client.sendHandler = () => {
    throw new Error('sync boom')
  }
  assert.equal(await fixture.runtime.send('throws'), false)
  fixture.client.sendHandler = null
  assert.equal(await fixture.runtime.send('after throw'), true)
  assert.match(JSON.stringify(fixture.logger.entries), /send failed/)
  await fixture.runtime.stop()
})

test('send: deadline returns false without cancelling the in-flight SDK promise', async () => {
  const fixture = await readyWithOutput({ sendTimeoutMs: 30 })
  fixture.client.sendHandler = () => new Promise(() => {})
  assert.equal(await fixture.runtime.send('never resolves'), false)
  await fixture.runtime.stop()
})

test('send: disconnected state returns false without dispatching', async () => {
  const fixture = await readyWithOutput()
  fixture.client.emit('disconnected')
  assert.equal(await fixture.runtime.send('offline'), false)
  assert.equal(fixture.client.sent.length, 0)
  await fixture.runtime.stop()
})

test('send: logs do not contain secret, body, chat id or ack message', async () => {
  const fixture = await readyWithOutput()
  fixture.client.sendHandler = () => Promise.reject(
    Object.assign(new Error('SECRET-ACK-MESSAGE'), { errcode: 45009 }),
  )
  assert.equal(await fixture.runtime.send('SECRET-BODY-VALUE'), false)
  const text = JSON.stringify(fixture.logger.entries)
  for (const value of ['SECRET-ACK-MESSAGE', 'SECRET-BODY-VALUE', 'u1']) {
    assert.equal(text.includes(value), false)
  }
  await fixture.runtime.stop()
})
