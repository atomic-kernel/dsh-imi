import test from 'node:test'
import assert from 'node:assert/strict'

import { c2c, emitMessage, group, startRuntime, waitFor } from './helpers.mjs'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sentContents(fake) {
  return fake.state.sends.map((entry) => entry.content)
}

test('send: no output point returns false; only bootstrap/command move the window', async (t) => {
  const { runtime, fake, core } = await startRuntime(t)
  assert.equal(await runtime.send('before input'), false)

  emitMessage(fake, c2c({ messageId: 'm-c2c', senderId: 'user-1', content: 'hello' }))
  assert.equal(core.length, 1)
  assert.equal(await runtime.send('to c2c'), true)
  assert.deepEqual(fake.state.sends[0].target, {
    scope: 'c2c',
    targetId: 'user-1',
    msgId: 'm-c2c',
  })

  // Pinned to the DM now: a normal group message is another window and is
  // silently ignored (it never moves the output point).
  emitMessage(
    fake,
    group({
      messageId: 'm-group',
      senderId: 'user-2',
      groupOpenid: 'group-9',
      content: '<@!bot-1> hi',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  assert.equal(core.length, 1)

  // The command is the only way to re-pin; it replies first.
  emitMessage(
    fake,
    group({
      messageId: 'm-pin',
      senderId: 'user-2',
      groupOpenid: 'group-9',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  await waitFor(() => fake.state.sends.length === 2)
  assert.equal(fake.state.sends[1].content, '[窗口] 已固定在此处。')
  assert.equal(await runtime.send('to group'), true)
  assert.deepEqual(fake.state.sends[2].target, {
    scope: 'group',
    targetId: 'group-9',
    msgId: 'm-pin',
  })
})

test('send: lossless segmentation and serial call order with chunk continuity', async (t) => {
  const calls = []
  const { runtime, fake } = await startRuntime(t, {
    config: { sendTimeoutMs: 200 },
    onSend(_target, content) {
      calls.push(content)
      return delay(content.startsWith('a') ? 20 : 1).then(() => ({ id: 'ok' }))
    },
  })
  emitMessage(
    fake,
    group({
      messageId: 'm-seed',
      content: '<@!bot-1> seed',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )

  const long = 'a'.repeat(4501)
  assert.equal(await runtime.send(long), true)
  assert.equal(await runtime.send('b'), true)
  assert.equal(calls.length, 3)
  assert.equal(calls[0].length, 4500)
  assert.equal(calls[0] + calls[1], long)
  assert.equal(calls[2], 'b')
  assert.ok(fake.state.sends.every((entry) => entry.content.length <= 4500))
})

test('send: group passive replies use msgId until the 5-message budget runs out', async (t) => {
  const { runtime, fake } = await startRuntime(t)
  emitMessage(fake, group({ messageId: 'm-budget' }))
  for (let index = 0; index < 6; index += 1) {
    assert.equal(await runtime.send(`bubble-${index}`), true)
  }
  const targets = fake.state.sends.map((entry) => entry.target)
  assert.equal(targets.length, 6)
  for (const target of targets.slice(0, 5)) assert.equal(target.msgId, 'm-budget')
  assert.equal(targets[5].msgId, undefined)
})

test('send: passive budget applies per physical chunk inside one logical message', async (t) => {
  const { runtime, fake } = await startRuntime(t, {
    config: { sendTimeoutMs: 200 },
  })
  emitMessage(fake, group({ messageId: 'm-chunks' }))
  const text = 'x'.repeat(4500 * 5 + 10)
  assert.equal(await runtime.send(text), true)
  const targets = fake.state.sends.map((entry) => entry.target)
  assert.equal(targets.length, 6)
  for (const target of targets.slice(0, 5)) assert.equal(target.msgId, 'm-chunks')
  assert.equal(targets[5].msgId, undefined)
  assert.equal(fake.state.sends.map((entry) => entry.content).join(''), text)
})

test('send: c2c passive replies allow 4 bubbles then fall back to proactive', async (t) => {
  const { runtime, fake } = await startRuntime(t)
  emitMessage(fake, c2c({ messageId: 'm-c2c-budget' }))
  for (let index = 0; index < 5; index += 1) {
    assert.equal(await runtime.send(`bubble-${index}`), true)
  }
  const targets = fake.state.sends.map((entry) => entry.target)
  for (const target of targets.slice(0, 4)) assert.equal(target.msgId, 'm-c2c-budget')
  assert.equal(targets[4].msgId, undefined)
})

test('send: passive reply window expiry falls back to proactive', async (t) => {
  // One runtime per chat: the pin keeps c2c and group output points apart.
  let groupClock = 0
  const grouped = await startRuntime(t, { now: () => groupClock })
  emitMessage(grouped.fake, group({ messageId: 'm-window' }))
  groupClock = 5 * 60 * 1000 + 1
  assert.equal(await grouped.runtime.send('late group'), true)
  assert.equal(grouped.fake.state.sends[0].target.msgId, undefined)

  let dmClock = 0
  const direct = await startRuntime(t, { now: () => dmClock })
  emitMessage(direct.fake, c2c({ messageId: 'm-c2c-window' }))
  dmClock = 60 * 60 * 1000 + 1
  assert.equal(await direct.runtime.send('late c2c'), true)
  assert.equal(direct.fake.state.sends[0].target.msgId, undefined)
})

test('send: a proactive send failure returns false and is logged', async (t) => {
  const { runtime, fake, logger } = await startRuntime(t, {
    onSend(target) {
      if (!target.msgId) return Promise.reject(new Error('active quota denied'))
      return Promise.resolve({ id: 'ok' })
    },
  })
  emitMessage(fake, c2c({ messageId: 'm-active' }))
  for (let index = 0; index < 4; index += 1) {
    assert.equal(await runtime.send(`passive-${index}`), true)
  }
  assert.equal(await runtime.send('proactive'), false)
  assert.ok(logger.entries.some((entry) => entry.args[0].includes('send failed')))
})

test('send: deadline resolves a hung logical message as false', async (t) => {
  const { runtime, fake } = await startRuntime(t, {
    config: { sendTimeoutMs: 10 },
    onSend() {
      return new Promise(() => {})
    },
  })
  emitMessage(fake, c2c({ messageId: 'm-hang' }))
  const started = Date.now()
  assert.equal(await runtime.send('hang'), false)
  assert.ok(Date.now() - started < 300)
})

test('send: outboundQuote last-input still uses passive msgId (never disabled)', async (t) => {
  const { runtime, fake } = await startRuntime(t, {
    config: { outboundQuote: 'last-input' },
  })
  emitMessage(fake, c2c({ messageId: 'm-quote' }))
  assert.equal(await runtime.send('one'), true)
  assert.equal(await runtime.send('two'), true)
  assert.deepEqual(
    fake.state.sends.map((entry) => entry.target.msgId),
    ['m-quote', 'm-quote'],
  )
})

test('send: serial sends keep the pinned-window snapshot of their call time', async (t) => {
  let releaseFirst
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve
  })
  let call = 0
  const { runtime, fake } = await startRuntime(t, {
    config: { sendTimeoutMs: 500 },
    onSend() {
      call += 1
      if (call === 1) return firstGate.then(() => ({ id: 'first' }))
      return Promise.resolve({ id: 'rest' })
    },
  })

  emitMessage(fake, c2c({ messageId: 'm-first', senderId: 'user-1', content: 'hello' }))
  const first = runtime.send('first')
  await waitFor(() => fake.state.sends.length === 1)

  // Re-pin to the group while the first send is in flight; the receipt waits
  // for it and becomes the new window's first bubble.
  emitMessage(
    fake,
    group({
      messageId: 'm-pin',
      senderId: 'user-2',
      groupOpenid: 'group-2',
      content: '<@!bot-1> /set-window-here',
      mentions: [{ id: 'bot-1', is_you: true }],
    }),
  )
  releaseFirst()
  assert.equal(await first, true)
  await waitFor(() => fake.state.sends.length === 2)

  assert.equal(await runtime.send('second'), true)
  assert.deepEqual(fake.state.sends[0].target, {
    scope: 'c2c',
    targetId: 'user-1',
    msgId: 'm-first',
  })
  assert.deepEqual(fake.state.sends[1].target, {
    scope: 'group',
    targetId: 'group-2',
    msgId: 'm-pin',
  })
  assert.deepEqual(fake.state.sends[2].target, {
    scope: 'group',
    targetId: 'group-2',
    msgId: 'm-pin',
  })
})

test('send: stop settles pending sends false, unregisters handlers and blocks later sends', async (t) => {
  const { runtime, fake, core } = await startRuntime(t, {
    config: { sendTimeoutMs: 200 },
    onSend() {
      return new Promise(() => {})
    },
  })
  emitMessage(fake, c2c({ messageId: 'm-stop', content: 'hello' }))
  const pending = runtime.send('pending')
  await waitFor(() => fake.state.sends.length === 1)

  const messageHandler = fake.handlers.get('message')
  await runtime.stop()
  assert.equal(await pending, false)
  assert.equal(fake.state.stopped, true)
  assert.equal(fake.state.aborted, true)
  assert.equal(fake.handlers.has('message'), false)

  const before = core.length
  messageHandler({}, c2c({ messageId: 'after-stop', content: 'after' }))
  assert.equal(core.length, before)
  assert.equal(await runtime.send('later'), false)
})

test('send: non-string and whitespace-only payloads return false', async (t) => {
  const { runtime, fake } = await startRuntime(t)
  emitMessage(fake, c2c({ messageId: 'm-valid' }))
  assert.equal(await runtime.send(''), false)
  assert.equal(await runtime.send('   '), false)
  assert.equal(await runtime.send(123), false)
  assert.equal(await runtime.send('ok'), true)
  assert.deepEqual(sentContents(fake), ['ok'])
})

test('send: queue continues after a failed logical message', async (t) => {
  let call = 0
  const { runtime, fake } = await startRuntime(t, {
    onSend() {
      call += 1
      if (call === 1) return Promise.reject(new Error('first failed'))
      return Promise.resolve({ id: 'ok' })
    },
  })
  emitMessage(fake, c2c({ messageId: 'm-fail' }))
  assert.equal(await runtime.send('first'), false)
  assert.equal(await runtime.send('second'), true)
  assert.deepEqual(sentContents(fake), ['first', 'second'])
})
