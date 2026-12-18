import assert from 'node:assert/strict'
import test from 'node:test'

import { BOT_NAME, apiError, fail, groupUpdate, hang, hangUntilAborted, mentionEntity, networkError, ok, privateUpdate, settle, startFixture, type TestHooks } from './helpers.js'

/** A started fixture pinned to private chat 500 (message id 50) by "hello". */
async function pinnedPrivate(t: TestHooks, options: Parameters<typeof startFixture>[1] = {}) {
  const fx = await startFixture(t, options)
  fx.api.push(privateUpdate({ updateId: 10, messageId: 50, text: 'hello' }))
  await settle()
  return fx
}

/** A started fixture pinned to supergroup -100500 (topic 42). */
async function pinnedGroup(t: TestHooks, options: Parameters<typeof startFixture>[1] = {}) {
  const fx = await startFixture(t, options)
  const body = `@${BOT_NAME} hi`
  fx.api.push(groupUpdate({ updateId: 10, messageId: 50, text: body, entities: [mentionEntity(body, BOT_NAME)], message: { is_topic_message: true, message_thread_id: 42 } }))
  await settle()
  return fx
}

// ---------------------------------------------------------------- 顺序与分段

test('send: logical messages go out in call order', async (t) => {
  const fx = await pinnedPrivate(t)
  assert.equal(await fx.runtime.send('first'), true)
  assert.equal(await fx.runtime.send('second'), true)
  assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), ['first', 'second'])
})

test('send: a long message is split losslessly and only its first chunk quotes the last input', async (t) => {
  const fx = await pinnedPrivate(t, { config: { outboundQuote: 'last-input' } })
  const text = `${'a'.repeat(3999)}\n${'b'.repeat(5001)}`
  assert.equal(await fx.runtime.send(text), true)
  const calls = fx.api.state.sendCalls
  assert.equal(calls.map((call) => call.text).join(''), text)
  assert.deepEqual(calls.map((call) => call.text.length), [4000, 4000, 1001])
  assert.deepEqual(calls.map((call) => call.replyToMessageId), [50, null, null])
  assert.ok(calls.every((call) => call.chatId === 500 && call.messageThreadId === null))
})

test('send: an empty string sends nothing and reports success', async (t) => {
  const fx = await pinnedPrivate(t)
  assert.equal(await fx.runtime.send(''), true)
  assert.equal(fx.api.state.sendCalls.length, 0)
})

test('send: every chunk of a group reply goes to the pinned topic', async (t) => {
  const fx = await pinnedGroup(t)
  assert.equal(await fx.runtime.send('x'.repeat(4500)), true)
  assert.equal(fx.api.state.sendCalls.length, 2)
  assert.ok(fx.api.state.sendCalls.every((call) => call.chatId === -100500 && call.messageThreadId === 42))
})

// ---------------------------------------------------------------- 返回 false 的情形

test('send: false without an output point, before start, after stop, or for a non-string', async (t) => {
  const idle = await startFixture(t)
  assert.equal(await idle.runtime.send('x'), false)
  await idle.runtime.stop()
  assert.equal(await idle.runtime.send('x'), false)

  const fx = await pinnedPrivate(t)
  assert.equal(await fx.runtime.send(42 as unknown as string), false)
  assert.equal(await fx.runtime.send(undefined as unknown as string), false)
  assert.equal(fx.api.state.sendCalls.length, 0)

  const unstarted = (await import('../src/runtime.js')).createRuntime({
    config: { token: 'x', allowedUsers: [], outboundQuote: 'none' },
    logger: fx.logger,
    input: () => {},
    api: fx.api.api,
    clock: fx.clock,
  })
  assert.equal(await unstarted.send('x'), false)
})

test('send: platform failures return false without throwing and are logged', async (t) => {
  for (const action of [() => fail(400), () => fail(403), () => fail(500), () => networkError()]) {
    const fx = await pinnedPrivate(t, { apiOptions: { send: action } })
    assert.equal(await fx.runtime.send('x'), false)
    assert.equal(fx.api.state.sendCalls.length, 1)
    assert.ok(fx.logger.warns().some((message) => /send failed/.test(message)))
  }
})

test('send: a 429 is retried after retry_after plus a one-second margin', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: (_call, index) => (index === 0 ? fail(429, 3) : ok(_call, index)) } })
  const pending = fx.runtime.send('x')
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 1)
  assert.ok(fx.logger.warns().some((message) => /rate limited; retrying in 4000ms/.test(message)))
  await fx.clock.advance(3999)
  assert.equal(fx.api.state.sendCalls.length, 1)
  await fx.clock.advance(1)
  assert.equal(await pending, true)
  assert.equal(fx.api.state.sendCalls.length, 2)
})

test('send: a 429 whose wait does not fit in the deadline fails without retrying', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: () => fail(429, 120) } })
  assert.equal(await fx.runtime.send('x'), false)
  assert.equal(fx.api.state.sendCalls.length, 1)
  assert.ok(fx.logger.warns().some((message) => /rate limited; giving up because waiting 121000ms would exceed the deadline/.test(message)))
})

test('send: a 429 without retry_after is not retried', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: () => Promise.reject(apiError(429)) } })
  assert.equal(await fx.runtime.send('x'), false)
  assert.equal(fx.api.state.sendCalls.length, 1)
})

// ---------------------------------------------------------------- 发送节奏

test('send: private chats are not throttled and leave no pending timer', async (t) => {
  const fx = await pinnedPrivate(t)
  for (let index = 0; index < 20; index += 1) assert.equal(await fx.runtime.send(`m${index}`), true)
  assert.equal(fx.api.state.sendCalls.length, 20)
  assert.equal(fx.clock.pending(), 0)
})

test('send: a group gets at most 15 messages per minute; later ones wait for a slot', async (t) => {
  const fx = await pinnedGroup(t)
  for (let index = 0; index < 15; index += 1) assert.equal(await fx.runtime.send(`m${index}`), true)
  assert.equal(fx.api.state.sendCalls.length, 15)
  // The budget is full: a 16th message at the same instant cannot be delivered.
  assert.equal(await fx.runtime.send('m15'), false)
  assert.equal(fx.api.state.sendCalls.length, 15)
  assert.ok(fx.logger.warns().some((message) => /send budget for chat -100500 is exhausted/.test(message)))

  // Half a minute later there is a slot, after waiting for the oldest entry to expire.
  await fx.clock.advance(30_000)
  const pending = fx.runtime.send('m16')
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 15)
  await fx.clock.advance(30_050)
  assert.equal(await pending, true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.text, 'm16')
})

test('send: a group message longer than 15 chunks stops at the 16th chunk', async (t) => {
  const fx = await pinnedGroup(t)
  assert.equal(await fx.runtime.send('x'.repeat(16 * 4000)), false)
  assert.equal(fx.api.state.sendCalls.length, 15)
  assert.ok(fx.api.state.sendCalls.every((call) => call.text.length === 4000))
})

// ---------------------------------------------------------------- 有限时间返回

test('send: a request that ignores aborting still ends at the deadline', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: () => hang() } })
  const pending = fx.runtime.send('x')
  await settle()
  await fx.clock.advance(59_999)
  assert.equal(fx.api.state.sendCalls[0]?.signal?.aborted, false)
  await fx.clock.advance(1)
  assert.equal(await pending, false)
  assert.equal(fx.api.state.sendCalls[0]?.signal?.aborted, true)
  assert.ok(fx.logger.warns().some((message) => /send deadline of 60000ms exceeded; giving up/.test(message)))
})

test('send: stop ends an in-flight send with false', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: () => hang() } })
  const pending = fx.runtime.send('x')
  await settle()
  await fx.runtime.stop()
  assert.equal(await pending, false)
  assert.equal(fx.api.state.sendCalls[0]?.signal?.aborted, true)
  assert.equal(await fx.runtime.send('later'), false)
})

test('send: a hanging request that honours aborting is released by the deadline', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: (call) => hangUntilAborted(call.signal) } })
  const pending = fx.runtime.send('x')
  await settle()
  await fx.clock.advance(60_000)
  assert.equal(await pending, false)
})

// ---------------------------------------------------------------- 窗口切换

test('send: re-pinning during an in-flight send keeps its chunks on the old target', async (t) => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const fx = await pinnedPrivate(t, { apiOptions: { send: async (call, index) => {
    if (index === 0) await gate
    return ok(call, index)
  } } })
  const pending = fx.runtime.send('a'.repeat(5000))
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 1)
  fx.api.push(privateUpdate({ updateId: 11, chatId: 600, messageId: 60, text: '/set-window-here' }))
  await settle()
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text]), [[500, 'a'.repeat(4000)], [600, '[窗口] 已固定在此处。']])
  release()
  assert.equal(await pending, true)
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text.length]), [[500, 4000], [600, 12], [500, 1000]])
  assert.equal(await fx.runtime.send('next'), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 600)
})

test('send: stop abandons an in-flight receipt', async (t) => {
  const fx = await startFixture(t, { apiOptions: { send: (call) => hangUntilAborted(call.signal) } })
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, messageId: 60, text: '/set-window-here' }))
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 1)
  await fx.runtime.stop()
  await settle()
  assert.equal(fx.api.state.sendCalls[0]?.signal?.aborted, true)
  assert.equal(fx.api.state.sendCalls.length, 1)
  assert.equal(fx.logger.warns().length, 0)
})

test('send: sending never calls input', async (t) => {
  let inSend = false
  const duringSend: string[] = []
  const fx = await startFixture(t, { input: (text) => {
    if (inSend) duringSend.push(text)
  } })
  fx.api.push(privateUpdate({ text: 'hello' }))
  await settle()
  inSend = true
  try {
    assert.equal(await fx.runtime.send('x'), true)
  } finally {
    inSend = false
  }
  assert.deepEqual(duringSend, [])
})
