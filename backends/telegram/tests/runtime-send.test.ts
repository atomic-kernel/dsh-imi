import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Bubble, BubblePart } from '../../../src/backends.js'
import type { MediaCall } from './helpers.js'
import { bubbleToText, textBubble } from '../../shared/src/bubble.js'

import { BOT_NAME, apiError, downloadBytes, fail, groupUpdate, hang, hangUntilAborted, mentionEntity, networkError, ok, privateUpdate, settle, startFixture, type TestHooks } from './helpers.js'

const say = textBubble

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
  assert.equal(await fx.runtime.send(say('first')), true)
  assert.equal(await fx.runtime.send(say('second')), true)
  assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), ['first', 'second'])
})

test('send: a long message is split losslessly and only its first chunk quotes the last input', async (t) => {
  const fx = await pinnedPrivate(t, { config: { outboundQuote: 'last-input' } })
  const text = `${'a'.repeat(3999)}\n${'b'.repeat(5001)}`
  assert.equal(await fx.runtime.send(say(text)), true)
  const calls = fx.api.state.sendCalls
  assert.equal(calls.map((call) => call.text).join(''), text)
  assert.deepEqual(calls.map((call) => call.text.length), [4000, 4000, 1001])
  assert.deepEqual(calls.map((call) => call.replyToMessageId), [50, null, null])
  assert.ok(calls.every((call) => call.chatId === 500 && call.messageThreadId === null))
})

test('send: an empty bubble sends nothing and reports success', async (t) => {
  const fx = await pinnedPrivate(t)
  assert.equal(await fx.runtime.send([]), true)
  assert.equal(await fx.runtime.send(say('')), true)
  assert.equal(fx.api.state.sendCalls.length, 0)
})

test('send: every chunk of a group reply goes to the pinned topic', async (t) => {
  const fx = await pinnedGroup(t)
  assert.equal(await fx.runtime.send(say('x'.repeat(4500))), true)
  assert.equal(fx.api.state.sendCalls.length, 2)
  assert.ok(fx.api.state.sendCalls.every((call) => call.chatId === -100500 && call.messageThreadId === 42))
})

// ---------------------------------------------------------------- 返回 false 的情形

test('send: false without an output point, before start, after stop, or for a non-array', async (t) => {
  const idle = await startFixture(t)
  assert.equal(await idle.runtime.send(say('x')), false)
  await idle.runtime.stop()
  assert.equal(await idle.runtime.send(say('x')), false)

  const fx = await pinnedPrivate(t)
  assert.equal(await fx.runtime.send('x' as unknown as Bubble), false)
  assert.equal(await fx.runtime.send(42 as unknown as Bubble), false)
  assert.equal(await fx.runtime.send(undefined as unknown as Bubble), false)
  assert.equal(fx.api.state.sendCalls.length, 0)

  const unstarted = (await import('../src/runtime.js')).createRuntime({
    config: { token: 'x', allowedUsers: [], outboundQuote: 'none' },
    logger: fx.logger,
    input: () => {},
    stage: async () => '',
    api: fx.api.api,
    clock: fx.clock,
  })
  assert.equal(await unstarted.send(say('x')), false)
})

test('send: platform failures return false without throwing and are logged', async (t) => {
  for (const action of [() => fail(400), () => fail(403), () => fail(500), () => networkError()]) {
    const fx = await pinnedPrivate(t, { apiOptions: { send: action } })
    assert.equal(await fx.runtime.send(say('x')), false)
    assert.equal(fx.api.state.sendCalls.length, 1)
    assert.ok(fx.logger.warns().some((message) => /send failed/.test(message)))
  }
})

test('send: a 429 is retried after retry_after plus a one-second margin', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: (_call, index) => (index === 0 ? fail(429, 3) : ok(_call, index)) } })
  const pending = fx.runtime.send(say('x'))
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
  assert.equal(await fx.runtime.send(say('x')), false)
  assert.equal(fx.api.state.sendCalls.length, 1)
  assert.ok(fx.logger.warns().some((message) => /rate limited; giving up because waiting 121000ms would exceed the deadline/.test(message)))
})

test('send: a 429 without retry_after is not retried', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: () => Promise.reject(apiError(429)) } })
  assert.equal(await fx.runtime.send(say('x')), false)
  assert.equal(fx.api.state.sendCalls.length, 1)
})

// ---------------------------------------------------------------- 发送节奏

test('send: private chats are not throttled and leave no pending timer', async (t) => {
  const fx = await pinnedPrivate(t)
  for (let index = 0; index < 20; index += 1) assert.equal(await fx.runtime.send(say(`m${index}`)), true)
  assert.equal(fx.api.state.sendCalls.length, 20)
  assert.equal(fx.clock.pending(), 0)
})

test('send: a group gets at most 15 messages per minute; later ones wait for a slot', async (t) => {
  const fx = await pinnedGroup(t)
  for (let index = 0; index < 15; index += 1) assert.equal(await fx.runtime.send(say(`m${index}`)), true)
  assert.equal(fx.api.state.sendCalls.length, 15)
  // The budget is full: a 16th message at the same instant cannot be delivered.
  assert.equal(await fx.runtime.send(say('m15')), false)
  assert.equal(fx.api.state.sendCalls.length, 15)
  assert.ok(fx.logger.warns().some((message) => /send budget for chat -100500 is exhausted/.test(message)))

  // Half a minute later there is a slot, after waiting for the oldest entry to expire.
  await fx.clock.advance(30_000)
  const pending = fx.runtime.send(say('m16'))
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 15)
  await fx.clock.advance(30_050)
  assert.equal(await pending, true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.text, 'm16')
})

test('send: a group message longer than 15 chunks stops at the 16th chunk', async (t) => {
  const fx = await pinnedGroup(t)
  assert.equal(await fx.runtime.send(say('x'.repeat(16 * 4000))), false)
  assert.equal(fx.api.state.sendCalls.length, 15)
  assert.ok(fx.api.state.sendCalls.every((call) => call.text.length === 4000))
})

// ---------------------------------------------------------------- 有限时间返回

test('send: a request that ignores aborting still ends at the deadline', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: () => hang() } })
  const pending = fx.runtime.send(say('x'))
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
  const pending = fx.runtime.send(say('x'))
  await settle()
  await fx.runtime.stop()
  assert.equal(await pending, false)
  assert.equal(fx.api.state.sendCalls[0]?.signal?.aborted, true)
  assert.equal(await fx.runtime.send(say('later')), false)
})

test('send: a hanging request that honours aborting is released by the deadline', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { send: (call) => hangUntilAborted(call.signal) } })
  const pending = fx.runtime.send(say('x'))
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
  const pending = fx.runtime.send(say('a'.repeat(5000)))
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 1)
  fx.api.push(privateUpdate({ updateId: 11, chatId: 600, messageId: 60, text: '/set-window-here' }))
  await settle()
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text]), [[500, 'a'.repeat(4000)], [600, '[窗口] 已固定在此处。']])
  release()
  assert.equal(await pending, true)
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text.length]), [[500, 4000], [600, 12], [500, 1000]])
  assert.equal(await fx.runtime.send(say('next')), true)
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
  const fx = await startFixture(t, { input: (bubble) => {
    if (inSend) duringSend.push(bubbleToText(bubble))
  } })
  fx.api.push(privateUpdate({ text: 'hello' }))
  await settle()
  inSend = true
  try {
    assert.equal(await fx.runtime.send(say('x')), true)
  } finally {
    inSend = false
  }
  assert.deepEqual(duringSend, [])
})

// ---------------------------------------------------------------- 媒体（§11.5）

const HELPERS_FILE = fileURLToPath(new URL('./helpers.ts', import.meta.url))
const IMAGE: BubblePart = { type: 'image', path: HELPERS_FILE, name: 'shot.png' }
const FILE: BubblePart = { type: 'file', path: HELPERS_FILE, name: 'report.pdf' }
const text = (value: string): BubblePart => ({ type: 'text', text: value })

/** Read an upload the way the platform would: through file.open(). */
async function drain(file: MediaCall['file']): Promise<{ bytes: number; chunks: number }> {
 let bytes = 0
 let chunks = 0
 for await (const chunk of file.open()) {
   chunks += 1
   bytes += chunk.byteLength
 }
 return { bytes, chunks }
}

test('send: text and media go out in order, a short text right after media becomes its caption', async (t) => {
 const fx = await pinnedPrivate(t)
 assert.equal(await fx.runtime.send([text('a'), IMAGE, text('b'), FILE, text('c')]), true)
 assert.deepEqual(fx.api.state.order, ['text', 'photo', 'document'])
 assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), ['a'])
 assert.deepEqual(fx.api.state.mediaCalls.map((call) => [call.kind, call.caption, call.chatId, call.messageThreadId, call.replyToMessageId]), [
   ['photo', 'b', 500, null, null],
   ['document', 'c', 500, null, null],
 ])
})

test('send: a text after media that exceeds the caption limit goes out on its own', async (t) => {
 const fx = await pinnedPrivate(t)
 const long = 'x'.repeat(1025)
 assert.equal(await fx.runtime.send([IMAGE, text(long)]), true)
 assert.deepEqual(fx.api.state.order, ['photo', 'text'])
 assert.equal(fx.api.state.mediaCalls[0]!.caption, undefined)
 assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), [long])
 // Exactly the limit is still a caption.
 assert.equal(await fx.runtime.send([IMAGE, text('y'.repeat(1024))]), true)
 assert.equal(fx.api.state.mediaCalls[1]!.caption, 'y'.repeat(1024))
 assert.equal(fx.api.state.sendCalls.length, 1)
})

test('send: reply_parameters ride on the first real message only', async (t) => {
 const fx = await pinnedPrivate(t, { config: { outboundQuote: 'last-input' } })
 assert.equal(await fx.runtime.send([text('a'), IMAGE, text('b'), FILE, text('c')]), true)
 assert.deepEqual(fx.api.state.sendCalls.map((call) => call.replyToMessageId), [50])
 assert.deepEqual(fx.api.state.mediaCalls.map((call) => call.replyToMessageId), [null, null])
})

test('send: media that come first carry the reply_parameters themselves', async (t) => {
 const fx = await pinnedPrivate(t, { config: { outboundQuote: 'last-input' } })
 assert.equal(await fx.runtime.send([IMAGE, text('b'), FILE, text('c')]), true)
 assert.deepEqual(fx.api.state.mediaCalls.map((call) => [call.kind, call.caption, call.replyToMessageId]), [['photo', 'b', 50], ['document', 'c', null]])
})

test('send: a media the platform refuses becomes a placeholder with its caption; the bubble still succeeds', async (t) => {
  const fx = await pinnedPrivate(t, { apiOptions: { sendMedia: () => fail(400) } })
  assert.equal(await fx.runtime.send([text('a'), IMAGE, text('b'), FILE, text('c')]), true)
  assert.deepEqual(fx.api.state.order, ['text', 'photo', 'text', 'document', 'text']) // each upload is attempted, then replaced in place
  assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), ['a', '[图片 未发送]\nb', '[文件 report.pdf 未发送]\nc'])
 assert.equal(fx.api.state.mediaCalls.length, 2)
 assert.ok(fx.logger.warns().some((message) => /send image .*helpers\.ts failed; sending a placeholder instead/.test(message)))
 assert.ok(fx.logger.warns().some((message) => /send file .*helpers\.ts failed; sending a placeholder instead/.test(message)))
})

test('send: a failed media after a text does not hand the reply to the placeholder', async (t) => {
 const fx = await pinnedPrivate(t, { config: { outboundQuote: 'last-input' }, apiOptions: { sendMedia: () => fail(400) } })
 assert.equal(await fx.runtime.send([text('a'), IMAGE, text('b')]), true)
 assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.text, call.replyToMessageId]), [['a', 50], ['[图片 未发送]\nb', null]])
})

test('send: a failed media before any text lets the placeholder carry the reply', async (t) => {
 const fx = await pinnedPrivate(t, { config: { outboundQuote: 'last-input' }, apiOptions: { sendMedia: () => fail(400) } })
 assert.equal(await fx.runtime.send([IMAGE, text('b')]), true)
 assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.text, call.replyToMessageId]), [['[图片 未发送]\nb', 50]])
})

test('send: an unreadable file becomes a placeholder without any request', async (t) => {
 const fx = await pinnedPrivate(t)
 assert.equal(await fx.runtime.send([{ type: 'file', path: '/nonexistent/dir/x.pdf', name: 'x.pdf' }]), true)
 assert.equal(fx.api.state.mediaCalls.length, 0)
 assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), ['[文件 x.pdf 未发送]'])
 assert.ok(fx.logger.warns().some((message) => /send file \/nonexistent\/dir\/x\.pdf failed \(ENOENT/.test(message)))
})

test('send: a placeholder that cannot be sent fails the bubble', async (t) => {
 const fx = await pinnedPrivate(t, { apiOptions: { sendMedia: () => fail(400), send: () => fail(500) } })
 assert.equal(await fx.runtime.send([IMAGE]), false)
 assert.equal(fx.api.state.sendCalls.length, 1)
})

test('send: a media 429 that cannot be waited out fails the bubble without a placeholder', async (t) => {
 const fx = await pinnedPrivate(t, { apiOptions: { sendMedia: () => fail(429, 120) } })
 assert.equal(await fx.runtime.send([IMAGE, text('b')]), false)
 assert.equal(fx.api.state.mediaCalls.length, 1)
 assert.equal(fx.api.state.sendCalls.length, 0)
})

test('send: the upload streams the file from disk with its stat size and a content type by extension', async (t) => {
 const size = (await stat(HELPERS_FILE)).size
 const reads: Array<{ bytes: number; chunks: number }> = []
 const fx = await pinnedPrivate(t, { apiOptions: { sendMedia: async (call, index) => {
   reads.push(await drain(call.file))
   return ok(call, index)
 } } })
 assert.equal(await fx.runtime.send([IMAGE, FILE, text('t')]), true)
 assert.deepEqual(fx.api.state.mediaCalls.map((call) => [call.kind, call.file.name, call.file.contentType, call.file.size]), [
   ['photo', 'shot.png', 'image/png', size],
   ['document', 'report.pdf', 'application/octet-stream', size],
 ])
 assert.deepEqual(reads, [{ bytes: size, chunks: 1 }, { bytes: size, chunks: 1 }])
})

test('send: a 429 on an upload is waited out and the file is sent again', async (t) => {
  let issued = () => {}
  const issuedP = new Promise<void>((resolve) => {
    issued = resolve
  })
  const fx = await pinnedPrivate(t, { apiOptions: { sendMedia: async (call, index) => {
    issued()
    if (index === 0) return fail(429, 3)
    assert.equal((await drain(call.file)).bytes, call.file.size)
    return ok(call, index)
  } } })
  const pending = fx.runtime.send([IMAGE, text('pic')])
  await issuedP // the upload is issued only after the real stat, which settle() does not guarantee under load
  await settle() // and the 429 answer is logged a few microtasks later
  assert.equal(fx.api.state.mediaCalls.length, 1)
 assert.ok(fx.logger.warns().some((message) => /rate limited; retrying in 4000ms/.test(message)))
 await fx.clock.advance(4000)
 assert.equal(await pending, true)
 assert.deepEqual(fx.api.state.mediaCalls.map((call) => call.caption), ['pic', 'pic'])
})

test('send: in a group every media message takes a budget slot, and waits for one like text does', async (t) => {
  const fx = await pinnedGroup(t)
  for (let index = 0; index < 14; index += 1) assert.equal(await fx.runtime.send(say(`m${index}`)), true)
  assert.equal(await fx.runtime.send([IMAGE, text('cap')]), true) // slot 15
  assert.equal(fx.api.state.mediaCalls.length, 1)
  // The budget is full: a media message has two minutes, so it waits for the oldest entry to expire instead of giving up.
  const pending = fx.runtime.send([IMAGE])
  await settle()
  assert.equal(fx.api.state.mediaCalls.length, 1)
  await fx.clock.advance(60_050)
  assert.equal(await pending, true)
  assert.equal(fx.api.state.mediaCalls.length, 2)
})

test('send: every media part adds a minute to the deadline', async (t) => {
  let issued = () => {}
  const issuedP = new Promise<void>((resolve) => {
    issued = resolve
  })
  const fx = await pinnedPrivate(t, { apiOptions: { sendMedia: (call) => {
    issued()
    return hangUntilAborted(call.signal)
  } } })
  const pending = fx.runtime.send([IMAGE])
  await issuedP
  await fx.clock.advance(60_000)
 assert.equal(fx.api.state.mediaCalls[0]?.signal?.aborted, false) // a text-only send would have given up here
 await fx.clock.advance(60_000)
 assert.equal(await pending, false)
 assert.equal(fx.api.state.mediaCalls[0]?.signal?.aborted, true)
 assert.ok(fx.logger.warns().some((message) => /send deadline of 120000ms exceeded; giving up/.test(message)))
})

test('send: stop aborts an in-flight upload', async (t) => {
  let issued = () => {}
  const issuedP = new Promise<void>((resolve) => {
    issued = resolve
  })
  const fx = await pinnedPrivate(t, { apiOptions: { sendMedia: (call) => {
    issued()
    return hangUntilAborted(call.signal)
  } } })
  const pending = fx.runtime.send([IMAGE])
  await issuedP
  await fx.runtime.stop()
assert.equal(await pending, false)
assert.equal(fx.api.state.mediaCalls[0]?.signal?.aborted, true)
  // gave-up（stop）不是占位：没有文字消息发出。
  assert.equal(fx.api.state.sendCalls.length, 0)
})
