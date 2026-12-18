import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { OTHER, OWNER, createTestRuntime, settle, userMessage } from './helpers.js'
import type { TestRuntime } from './helpers.js'

/** A started runtime: polling is pending, nothing is pinned yet. */
async function started(t: TestContext, options: Parameters<typeof createTestRuntime>[1] = {}): Promise<TestRuntime> {
  const harness = await createTestRuntime(t, options)
  await harness.runtime.start()
  return harness
}

/** Deliver messages to the pending poll and let the loop process them. */
async function deliver(harness: TestRuntime, ...messages: unknown[]): Promise<void> {
  harness.fake.push(messages)
  await settle()
}

test('inbound: a private text message reaches input once, verbatim, with an info log', async (t) => {
  const h = await started(t, )
  await deliver(h, userMessage({ text: '你好\n第二行' }))
  assert.deepEqual(h.inputs, ['你好\n第二行'])
  assert.equal(h.warn.length, 0)
  assert.match(h.info.at(-1)!, /accepted message from user owner@im\.wechat$/)
})

test('inbound: voice transcripts count as text; attachments are dropped; a message without text is ignored', async (t) => {
  const h = await started(t, )
  await deliver(h,
    userMessage({ text: undefined, voiceText: '语音转写内容' }),
    userMessage({ text: '看这张图', items: [{ type: 2, image_item: { media: {} } }] }),
    userMessage({ items: [{ type: 2, image_item: { media: {} } }, { type: 4, file_item: { file_name: 'a.txt' } }] }),
    userMessage({ text: undefined, voiceText: '  ' }),
    userMessage({ text: ' \n\t ' }),
    userMessage({ items: [] }),
    userMessage({ text: '最后一条' }),
  )
  assert.deepEqual(h.inputs, ['语音转写内容', '看这张图', '最后一条'])
})

test('inbound: the bot\'s own messages and malformed messages are ignored', async (t) => {
  const h = await started(t, )
  await deliver(h,
    userMessage({ text: 'bot echo', messageType: 2 }),
    userMessage({ text: 'bot as sender', from: 'bot@im.bot' }),
    { message_type: 1, item_list: [{ type: 1, text_item: { text: 'no sender' } }] },
    'not an object',
    null,
    userMessage({ text: 'ok' }),
  )
  assert.deepEqual(h.inputs, ['ok'])
})

test('inbound: messages from users outside allowedUsers are ignored with a warning naming the user', async (t) => {
  const h = await started(t, )
  await deliver(h, userMessage({ text: 'hi', from: OTHER }), userMessage({ text: 'hi', from: OWNER }))
  assert.deepEqual(h.inputs, ['hi'])
  assert.equal(h.warn.length, 1)
  assert.ok(h.warn[0]!.includes(OTHER))

  const open = await started(t, { allowedUsers: [OWNER, OTHER] })
  await deliver(open, userMessage({ text: 'hi', from: OTHER }))
  assert.deepEqual(open.inputs, ['hi'])
  assert.equal(open.warn.length, 0)
})

test('inbound: allowedUsers defaults to the account that scanned the QR code', async (t) => {
  const h = await started(t, { ownerUserId: 'scanner@im.wechat' })
  await deliver(h, userMessage({ text: 'a', from: 'scanner@im.wechat' }), userMessage({ text: 'b', from: OWNER }))
  assert.deepEqual(h.inputs, ['a'])
})

test('inbound: group messages are ignored, with one info line per process', async (t) => {
  const h = await started(t, )
  await deliver(h, userMessage({ text: '群里的消息', groupId: 'g-1', from: OWNER }), userMessage({ text: '又一个', groupId: 'g-2' }))
  await deliver(h, userMessage({ text: '私聊', from: OWNER }))
  assert.deepEqual(h.inputs, ['私聊'])
  assert.equal(h.info.filter((line) => line.includes('已忽略群聊消息')).length, 1)
})

test('inbound: a batch is processed in seq order, each message once, before any await', async (t) => {
  const h = await started(t, )
  h.fake.push([
    userMessage({ text: 'third', seq: 30 }),
    userMessage({ text: 'first', seq: 10 }),
    userMessage({ text: 'second', seq: 20 }),
  ])
  await settle(1)
  assert.deepEqual(h.inputs, ['first', 'second', 'third'])
})

test('inbound: a quoted message becomes a "> " block in front of the body; @ is kept', async (t) => {
  const h = await started(t, )
  await deliver(h, userMessage({ text: '请解释', refMsg: { message_item: { text_item: { text: '@bot 原文' } }, title: 't' } }))
  assert.deepEqual(h.inputs, ['> @bot 原文\n请解释'])
  await deliver(h, userMessage({ text: '引用图片', refMsg: { message_item: { type: 2 } } }))
  assert.deepEqual(h.inputs[1], '引用图片')
})

test('inbound: quoting a bot message by id resolves through the sent-text cache', async (t) => {
  const h = await started(t, )
  h.fake.setSend(async () => ({ messageId: '777' }))
  await deliver(h, userMessage({ text: '问题' }))
  await h.runtime.send('bot 的回答')
  await deliver(h, userMessage({ text: '这是什么意思', refMsg: { message_item: { msg_id: 777 } } }))
  assert.deepEqual(h.inputs, ['问题', '> bot 的回答\n这是什么意思'])
})

test('inbound: the first valid message pins the window; later messages from other chats are silently ignored', async (t) => {
  const h = await started(t, { allowedUsers: [OWNER, OTHER] })
  await deliver(h, userMessage({ text: 'hello', from: OWNER }))
  assert.equal(await h.runtime.send('reply'), true)
  assert.equal(h.fake.sent[0]!.toUserId, OWNER)

  await deliver(h, userMessage({ text: 'me too', from: OTHER }))
  assert.deepEqual(h.inputs, ['hello'])
  assert.equal(h.warn.length, 0)
  assert.equal(await h.runtime.send('still to owner'), true)
  assert.deepEqual(h.fake.sent.map((call) => call.toUserId), [OWNER, OWNER])
})

test('inbound: /set-window-here re-pins from any allowed chat, sends a receipt there, and later sends follow', async (t) => {
  const h = await started(t, { allowedUsers: [OWNER, OTHER] })
  await deliver(h, userMessage({ text: 'hello', from: OWNER, contextToken: 'ctx-owner' }))
  await deliver(h, userMessage({ text: ' /set-window-here ', from: OTHER, contextToken: 'ctx-other' }))
  assert.deepEqual(h.inputs, ['hello'], 'the command never reaches input')
  assert.deepEqual(h.fake.sent.map((call) => [call.toUserId, call.text, call.contextToken]), [[OTHER, '[窗口] 已固定在此处。', 'ctx-other']])
  assert.equal(await h.runtime.send('now to other'), true)
  assert.deepEqual(h.fake.sent.at(-1)!.toUserId, OTHER)
  assert.equal(h.fake.sent.at(-1)!.contextToken, 'ctx-other')

  await deliver(h, userMessage({ text: 'owner again', from: OWNER }))
  assert.deepEqual(h.inputs, ['hello'], 'the previous window stays silent')
})

test('inbound: the command is recognized exactly; arguments, a different case or extra lines go to input', async (t) => {
  const h = await started(t, )
  await deliver(h, userMessage({ text: '/set-window-here now' }))
  await deliver(h, userMessage({ text: '/Set-Window-Here' }))
  await deliver(h, userMessage({ text: '/set-window-here\nthanks' }))
  assert.deepEqual(h.inputs, ['/set-window-here now', '/Set-Window-Here', '/set-window-here\nthanks'])
  assert.equal(h.fake.sent.length, 0)

  await deliver(h, userMessage({ text: '/set-window-here', refMsg: { message_item: { text_item: { text: 'quoted' } } } }))
  assert.equal(h.fake.sent.length, 1, 'a quoted command is still the command')
})

test('inbound: repeating the command in the pinned window pins again and sends the receipt again', async (t) => {
  const h = await started(t, )
  await deliver(h, userMessage({ text: '/set-window-here' }))
  await deliver(h, userMessage({ text: '/set-window-here' }))
  assert.deepEqual(h.fake.sent.map((call) => call.text), ['[窗口] 已固定在此处。', '[窗口] 已固定在此处。'])
  assert.deepEqual(h.inputs, [])
})

test('inbound: a command from a user outside allowedUsers is ignored', async (t) => {
  const h = await started(t, )
  await deliver(h, userMessage({ text: '/set-window-here', from: OTHER }))
  assert.equal(h.fake.sent.length, 0)
  assert.equal(await h.runtime.send('no window yet'), false)
})

test('inbound: a message without text does not pin the window', async (t) => {
  const h = await started(t, )
  await deliver(h, userMessage({ items: [{ type: 2, image_item: {} }] }))
  assert.equal(await h.runtime.send('nobody pinned'), false)
})

test('inbound: input failures are logged and do not stop the rest of the batch', async (t) => {
  const accepted: string[] = []
  let calls = 0
  const h = await started(t, {
    input: (text) => {
      calls += 1
      if (calls === 1) throw new Error('sync boom')
      if (calls === 2) return Promise.reject(new Error('async boom'))
      accepted.push(text)
      return undefined
    },
  })
  h.fake.push([userMessage({ text: 'a' }), userMessage({ text: 'b' }), userMessage({ text: 'c' })])
  await settle()
  assert.deepEqual(h.inputs, ['a', 'b', 'c'], 'every message is still handed to input')
  assert.deepEqual(accepted, ['c'])
  assert.equal(h.warn.filter((line) => line.includes('boom')).length, 2)
})
