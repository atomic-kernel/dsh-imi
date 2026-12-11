import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../src/runtime.mjs'
import { delay, emitDm, emitGroup, emitReady, silentLogger } from './helpers.mjs'
import { createFakeClient } from './helpers.mjs'

async function setup({ onSend, sendDeadlineMs = 30_000, outboundQuote = 'none' } = {}) {
  const fake = createFakeClient({ onSend })
  const runtime = createRuntime({
    config: { allowedUsers: [], outboundQuote },
    logger: silentLogger(),
    sendInput: () => {},
    clientFactory: fake.factory,
    sendDeadlineMs,
  })
  await runtime.start()
  emitReady(fake)
  emitGroup(fake, { id: 'm1', text: '@dshbot seed', mentions: ['bot-1'] })
  return { runtime, fake }
}

function groupTexts(fake) {
  return fake.state.sends.filter((call) => call.kind === 'group').map((call) => call.text)
}

test('send: no output / empty / stopped return false', async () => {
  const fake = createFakeClient()
  const runtime = createRuntime({
    config: { allowedUsers: [], outboundQuote: 'none' },
    logger: silentLogger(),
    sendInput: () => {},
    clientFactory: fake.factory,
  })
  await runtime.start()
  assert.equal(await runtime.send('x'), false)
  emitReady(fake)
  assert.equal(await runtime.send('x'), false)
  emitGroup(fake)
  assert.equal(await runtime.send('   '), false)
  assert.equal(await runtime.send(123), false)
  assert.equal(await runtime.send('ok'), true)
  await runtime.stop()
  assert.equal(await runtime.send('after'), false)
})

test('segment: <=4000 one bubble; >4000 lossless; footer stays in last chunk', async () => {
  const { runtime, fake } = await setup()
  assert.equal(await runtime.send('a'.repeat(4000)), true)
  assert.equal(groupTexts(fake).length, 1)
  assert.equal(await runtime.send('b'.repeat(4001)), true)
  const chunks = groupTexts(fake).slice(1)
  assert.equal(chunks.length, 2)
  assert.equal(chunks.join(''), 'b'.repeat(4001))
  assert.ok(chunks.every((chunk) => chunk.length <= 4000))

  const footerText = 'x'.repeat(3990) + '\nctx 1k/64k (2%) · idle · 1 tps · ttft 0.1s'
  assert.equal(await runtime.send(footerText), true)
  const footerChunks = groupTexts(fake).slice(3)
  assert.equal(footerChunks.join(''), footerText)
  assert.ok(footerChunks.at(-1).endsWith('ttft 0.1s'))
})

test('segment: rev counterexample and edge vectors', async () => {
  const { runtime, fake } = await setup()
  const texts = [
    'a'.repeat(1999) + '\n' + 'F'.repeat(3001),
    'x'.repeat(3990) + '\nfooter',
    'a'.repeat(2000) + '\n' + 'F'.repeat(3999),
    'a'.repeat(2000) + '\n' + 'F'.repeat(4000),
    'a'.repeat(2000) + '\n' + 'F'.repeat(4001),
    'a'.repeat(4000) + '\n' + 'F'.repeat(4000),
    'x'.repeat(9001),
    '\n' + 'F'.repeat(5000),
  ]
  let expected = 0
  for (const text of texts) {
    const before = groupTexts(fake).length
    assert.equal(await runtime.send(text), true)
    const chunks = groupTexts(fake).slice(before)
    assert.equal(chunks.join(''), text)
    assert.ok(chunks.every((chunk) => chunk.length > 0 && chunk.length <= 4000))
    expected += 1
  }
  const first = groupTexts(fake).find((chunk) => chunk === 'F'.repeat(3001))
  assert.equal(first, 'F'.repeat(3001))
  assert.ok(expected > 0)
})

test('segment: surrogate pairs are never split', async () => {
  const { runtime, fake } = await setup()
  const text = 'x'.repeat(3999) + '😀' + 'y'.repeat(10)
  assert.equal(await runtime.send(text), true)
  const chunks = groupTexts(fake)
  assert.equal(chunks.join(''), text)
  assert.ok(!chunks.some((chunk) => /[\uD800-\uDBFF]$/.test(chunk)))
})

test('send: serial calls keep call order and chunk continuity', async () => {
  const calls = []
  const { runtime } = await setup({
    onSend(call) {
      calls.push(call.text)
      return delay(call.text.startsWith('a') ? 20 : 1).then(() => ({ id: 'x' }))
    },
  })
  const longA = 'a'.repeat(4001)
  assert.equal(await runtime.send(longA), true)
  assert.equal(await runtime.send('b'), true)
  assert.equal(calls.length, 3)
  assert.equal(calls[0] + calls[1], longA)
  assert.equal(calls[2], 'b')
})

test('send: first chunk failure stops the rest and returns false; queue continues', async () => {
  const calls = []
  const { runtime } = await setup({
    onSend(call) {
      calls.push(call.text)
      if (calls.length === 1) return Promise.reject(Object.assign(new Error('boom'), { code: 'TEXT_INVALID' }))
      return Promise.resolve({ id: 'x' })
    },
  })
  assert.equal(await runtime.send('x'.repeat(4001)), false)
  assert.equal(calls.length, 1)
  assert.equal(await runtime.send('next'), true)
  assert.equal(calls.at(-1), 'next')
})

test('send: sendDeadline stops a long multi-chunk message', async () => {
  const calls = []
  const { runtime } = await setup({
    sendDeadlineMs: 10,
    onSend(call) {
      calls.push(call.text)
      return delay(30).then(() => ({ id: 'x' }))
    },
  })
  assert.equal(await runtime.send('x'.repeat(4001)), false)
  assert.equal(calls.length, 1)
})

test('send: outboundQuote none/last-input, pin via command, anchor rules', async () => {
  const deferred = []
  const { runtime, fake } = await setup({
    outboundQuote: 'last-input',
    onSend(call) {
      return new Promise((resolve, reject) => deferred.push({ call, resolve, reject }))
    },
  })
  // setup() seeded g1 ('@dshbot seed', m1): window pinned to g1, anchor m1.
  const first = runtime.send('first')
  await delay(5)
  assert.equal(deferred.length, 1)
  assert.deepEqual(deferred[0].call, {
    kind: 'group', groupId: 'g1', text: 'first', replyTo: 'm1',
  })
  deferred[0].resolve({ id: 'x' })
  assert.equal(await first, true)

  // A DM from another window is silently ignored while the window is on g1.
  emitDm(fake, { message: { id: 'd1', senderId: 'u2', senderUsername: 'bob', text: 'move' } })
  const second = runtime.send('second')
  await delay(5)
  assert.equal(deferred.length, 2)
  assert.deepEqual(deferred[1].call, {
    kind: 'group', groupId: 'g1', text: 'second', replyTo: 'm1',
  })
  deferred[1].resolve({ id: 'x' })
  assert.equal(await second, true)

  // /set-window-here in the DM re-pins; the reply quotes the command message.
  emitDm(fake, { message: { id: 'd2', senderId: 'u2', senderUsername: 'bob', text: '/set-window-here' } })
  await delay(5)
  assert.equal(deferred.length, 3)
  assert.deepEqual(deferred[2].call, {
    kind: 'dm', conversationId: 'dm_1', text: '[窗口] 已固定在此处。', replyTo: 'd2',
  })
  deferred[2].resolve({ id: 'x' })

  // After re-pin: sends target the DM; the stale group anchor no longer quotes.
  const third = runtime.send('third')
  await delay(5)
  assert.equal(deferred.length, 4)
  assert.deepEqual(deferred[3].call, {
    kind: 'dm', conversationId: 'dm_1', text: 'third', replyTo: undefined,
  })
  deferred[3].resolve({ id: 'x' })
  assert.equal(await third, true)

  const none = await setup({ outboundQuote: 'none' })
  assert.equal(await none.runtime.send('plain'), true)
  assert.equal(none.fake.state.sends[0].replyTo, undefined)
})

test('stop settles pending sends as false and rejects later sends', async () => {
  const deferred = []
  const { runtime, fake } = await setup({
    onSend(call) {
      return new Promise((resolve, reject) => {
        deferred.push({ call, resolve, reject })
        fake.state.pending.push({ resolve, reject })
      })
    },
  })
  const pendingSend = runtime.send('pending')
  await delay(5)
  assert.equal(deferred.length, 1)
  await runtime.stop()
  assert.equal(await pendingSend, false)
  assert.equal(fake.state.stopped, true)
  assert.equal(await runtime.send('later'), false)
})
