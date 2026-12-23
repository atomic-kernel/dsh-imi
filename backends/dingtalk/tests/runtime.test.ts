import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { textBubble } from '../../shared/src/bubble.js'
import { CHUNK_MAX } from '../src/outbound.js'
import { createRuntime } from '../src/runtime.js'
import type { StreamSdk } from '../src/runtime.js'
import {
  OTHER_WEBHOOK,
  TOPIC_ROBOT,
  WEBHOOK,
  advance,
  audioPayload,
  createFakeFetch,
  createFakeSdk,
  createLogger,
  deferred,
  fakeConfig,
  flush,
  groupPayload,
  guardRejections,
  hang,
  infos,
  latest,
  payload,
  pinWindow,
  startHarness,
  textOf,
  useTimers,
  warnings,
} from './helpers.js'
import type { Harness, PayloadInit } from './helpers.js'

const RECEIPT = '[窗口] 已固定在此处。'
const THIRD_WEBHOOK = 'https://oapi.dingtalk.com/robot/sendBySession?session=s3'

/** 反复推进模拟时钟，直到 `condition` 成立。 */
async function until(t: TestContext, condition: () => boolean, stepMs = 500, rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    if (condition()) return
    await advance(t, stepMs)
  }
  assert.ok(condition(), 'condition was not met in time')
}

/** 一个没有网络的 runtime（只用来测 start/stop/send 的前置条件）。 */
function offlineRuntime(stage: () => Promise<string> = async () => '') {
  const fetch = createFakeFetch()
  const runtime = createRuntime({ config: fakeConfig(), logger: createLogger(), input: () => {}, stage, sdk: createFakeSdk().sdk, fetchImpl: fetch.fetchImpl })
  return { runtime, fetch }
}

// ---- 回调处理与入站过滤（backends/README.md §6）----

test('the listener ACKs first, returns undefined, and input arrives on the inbound chain after the listener returned', async (t) => {
  let listenerReturned = false
  const h = startHarness(t, {
    input: () => {
      assert.equal(listenerReturned, true, 'input is not called inside the listener')
    },
  })
  const result = latest(h.fake).emit(JSON.stringify(payload({ content: 'hello' })), 'stream-42')
  listenerReturned = true
  assert.equal(result, undefined, 'the listener must not return a Promise')
  assert.deepEqual(latest(h.fake).acks, [{ messageId: 'stream-42', result: { success: true } }])
  await h.nextInput()
  assert.deepEqual(h.inputs, ['hello'])
})

test('filtering: private text and a real @bot reach input; everything else is silent', async (t) => {
  const h = startHarness(t)
  const client = latest(h.fake)
  // 都放在同一个会话里，避免窗口过滤干扰过滤规则本身。
  const group = (init: PayloadInit): Record<string, unknown> => groupPayload({ conversationId: 'cid_dm', ...init })
  client.emit(payload({ content: 'from dm' }))
  client.emit(group({ content: 'from group' }))
  client.emit(group({ content: 'no mention', isInAtList: false }))
  client.emit(group({ content: 'not addressed', isInAtList: undefined }))
  client.emit(payload({ senderId: 'bot_1', content: 'the bot itself' }))
  client.emit(payload({ msgtype: 'video', content: undefined, content_downloadCode: 'x' }))
  client.emit(payload({ msgtype: 'richText', content: undefined }))
  client.emit(audioPayload())
  client.emit(payload({ content: '   \n ' }))
  client.emit(group({ content: ' @机器人 你好 @张三 ' }))
  await flush()
  assert.deepEqual(h.inputs, ['from dm', 'from group', '@机器人 你好 @张三'])
})

// ---- 群聊里剔除 @机器人（设置了机器人显示名时）----

test('with a bot name, @bot is stripped from group text and other mentions stay', async (t) => {
  const h = startHarness(t, { config: { botName: 'bot' } })
  latest(h.fake).emit(groupPayload({ content: '@bot 你好 @张三' }))
  await flush()
  assert.deepEqual(h.inputs, ['你好 @张三'])
})

test('with a bot name, a group message that says nothing but @bot is dropped and does not pin the window', async (t) => {
  const h = startHarness(t, { config: { botName: 'bot' } })
  const client = latest(h.fake)
  client.emit(groupPayload({ content: '@bot ' }))
  await flush()
  assert.deepEqual(h.inputs, [])
  // 窗口没有被固定：另一个聊天的消息仍然可以成为第一条输入。
  client.emit(payload({ content: 'from dm' }))
  await flush()
  assert.deepEqual(h.inputs, ['from dm'])
})

test('with a bot name, a group message that says nothing but @bot while quoting a message is input as [] plus the quote, and pins', async (t) => {
  const h = startHarness(t, { config: { botName: 'bot' } })
  latest(h.fake).emit(groupPayload({ text: { content: '@bot', isReplyMsg: true, repliedMsg: { msgType: 'text', content: { text: 'q' } } } }))
  await flush()
  assert.deepEqual(h.bubbles, [[]])
  assert.deepEqual(h.quotes, ['q'])
  assert.equal(await h.runtime.send(textBubble('reply')), true, 'the quoted message alone pins the window')
})

test('with a bot name, "@bot /set-window-here" in a group is the command: a receipt, the window moves, no input', async (t) => {
  const h = startHarness(t, { config: { botName: 'bot' } })
  const client = latest(h.fake)
  client.emit(payload({ content: 'first', sessionWebhook: OTHER_WEBHOOK }))
  await flush()
  assert.deepEqual(h.inputs, ['first'])
  client.emit(groupPayload({ content: '@bot /set-window-here' }))
  assert.deepEqual(h.inputs, ['first'], 'the command itself never reaches input')
  await flush()
  assert.equal(h.fetch.calls.length, 1, 'one receipt')
  assert.equal(h.fetch.calls[0]!.url, WEBHOOK, "the receipt goes to the group's webhook")
  assert.equal(textOf(h.fetch.calls[0]!), RECEIPT)
  // 之后的输出发往这个群；原来那个窗口里的消息被忽略。
  assert.equal(await h.runtime.send(textBubble('reply')), true)
  assert.equal(h.fetch.calls[1]!.url, WEBHOOK)
  client.emit(payload({ content: 'old window', sessionWebhook: OTHER_WEBHOOK }))
  await flush()
  assert.deepEqual(h.inputs, ['first'])
})

test('with a bot name, a full-width or no-break space between "@bot" and the command still makes it the command', async (t) => {
  const h = startHarness(t, { config: { botName: 'bot' } })
  const client = latest(h.fake)
  client.emit(groupPayload({ content: '@bot\u3000/set-window-here' }))
  client.emit(groupPayload({ content: '@bot\u00a0/set-window-here' }))
  assert.deepEqual(h.inputs, [], 'neither command reaches input')
  await flush()
  assert.deepEqual(h.fetch.calls.map((call) => textOf(call)), [RECEIPT, RECEIPT])
})

test('a mismatched bot name changes nothing: start succeeds and the group text reaches input as delivered', async (t) => {
  // startHarness 里调用了 runtime.start()：名字不匹配时它照常返回。
  const h = startHarness(t, { config: { botName: 'other' } })
  latest(h.fake).emit(groupPayload({ content: '@bot /set-window-here' }))
  await flush()
  assert.deepEqual(h.inputs, ['@bot /set-window-here'])
  assert.equal(h.fetch.calls.length, 0, 'no receipt')
  assert.ok(!h.logger.entries.some((entry) => /名字|剔除/.test(entry.message)), 'stripping is not logged')
})

test('allowedUsers: other senders are ignored and logged with their id; commands are filtered too', async (t) => {
  const h = startHarness(t, { config: { allowedUsers: ['staff_1'] } })
  const client = latest(h.fake)
  client.emit(payload({ content: 'allowed' }))
  client.emit(payload({ content: 'denied', senderStaffId: 'staff_2' }))
  client.emit(payload({ content: 'no ids at all', senderStaffId: undefined, senderId: undefined }))
  client.emit(groupPayload({ content: '/set-window-here', senderStaffId: 'staff_2' }))
  await flush()
  assert.deepEqual(h.inputs, ['allowed'])
  assert.equal(h.fetch.calls.length, 0, 'a denied command sends no receipt')
  assert.equal(infos(h.logger).filter((message) => message.includes('staff_2')).length, 2)
  assert.ok(infos(h.logger).some((message) => message.includes('unknown')))
})

test('a message redelivered with the same msgId reaches input once', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(payload({ msgId: 'same', content: 'once' }))
  latest(h.fake).emit(payload({ msgId: 'same', content: 'once' }), 'stream-2')
  await flush()
  assert.deepEqual(h.inputs, ['once'])
  assert.equal(latest(h.fake).acks.length, 2, 'both deliveries are ACKed')
})

test('a callback carrying errorMessage (quota exhausted) is logged and not processed', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(payload({ msgId: 'quota', errorMessage: '受调用量超量影响，当前消息服务已经暂停', text: {} }))
  await flush()
  assert.deepEqual(h.inputs, [])
  assert.ok(warnings(h.logger).some((message) => message.includes('钉钉返回错误信息：受调用量超量影响')))
})

test('bad JSON is ACKed and dropped; listener errors never escape to the SDK', async (t) => {
  const h = startHarness(t)
  const client = latest(h.fake)
  assert.doesNotThrow(() => client.emit('{bad json', 'stream-1'))
  assert.equal(client.acks.length, 1)
  client.socketCallBackResponse = () => {
    throw new Error('socket closed')
  }
  assert.doesNotThrow(() => client.emit(payload({ content: 'after ack failure' }), 'stream-2'))
  await flush()
  assert.deepEqual(h.inputs, ['after ack failure'])
  assert.ok(warnings(h.logger).some((message) => message.includes('回调 ACK 失败')))

  const throwing = startHarness(t, { input: () => {
    throw new Error('core is closed')
  } })
  assert.doesNotThrow(() => latest(throwing.fake).emit(payload()))
  await flush()
  assert.ok(warnings(throwing.logger).some((message) => message.includes('核心 input 抛出异常')))
})

test('a missing or untrusted sessionWebhook is dropped with a warn that does not echo the address', async (t) => {
  const h = startHarness(t)
  const client = latest(h.fake)
  client.emit(payload({ content: 'missing', sessionWebhook: undefined }))
  client.emit(payload({ content: 'evil', sessionWebhook: 'https://evil-dingtalk.com/robot/sendBySession?session=ticket1' }))
  await flush()
  assert.deepEqual(h.inputs, [])
  const dropped = warnings(h.logger).filter((message) => message.includes('可信回复地址'))
  assert.equal(dropped.length, 2)
  assert.ok(!dropped.join('\n').includes('ticket1'))
})

// ---- 引用拼装 ----

test('quote assembly: a reply reaches input as the body plus a separate quote bubble', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(payload({
    text: { content: '这条指令是什么意思？', isReplyMsg: true, repliedMsg: { msgType: 'text', msgId: 'q1', content: { text: '/new' } } },
  }))
  await flush()
  // 群聊里 repliedMsg.content 是 JSON 字符串（参考实现的夹具）。
  latest(h.fake).emit(payload({
    conversationType: '2',
    isInAtList: true,
    text: { content: '继续', isReplyMsg: true, repliedMsg: { content: JSON.stringify({ text: '@机器人 被引用的话' }) } },
  }))
  await flush()
  assert.deepEqual(h.inputs, ['这条指令是什么意思？', '继续'])
  assert.deepEqual(h.quotes, ['/new', '@机器人 被引用的话'])
  assert.deepEqual(h.quoteBubbles, [[{ type: 'text', text: '/new' }], [{ type: 'text', text: '@机器人 被引用的话' }]], 'no "> " prefix')
})

// ---- 窗口固定与 /set-window-here ----

test('the first valid message pins the window; other chats stay silent; /set-window-here re-pins with a receipt', async (t) => {
  const h = startHarness(t)
  const client = latest(h.fake)
  client.emit(payload({ content: 'first' }))
  client.emit(payload({ content: 'other chat', conversationId: 'cid_other', sessionWebhook: OTHER_WEBHOOK }))
  client.emit(groupPayload({ content: 'group without pin' }))
  await flush()
  assert.deepEqual(h.inputs, ['first'], 'messages from other chats do not reach input')
  assert.ok(infos(h.logger).some((message) => message.includes('窗口已由首条有效消息固定')))
  client.emit(payload({ content: '/set-window-here', conversationId: 'cid_dm', sessionWebhook: OTHER_WEBHOOK }))
  assert.deepEqual(h.inputs, ['first'], 'the command itself never reaches input')
  await flush()
  assert.equal(h.fetch.calls.length, 1, 'one receipt')
  assert.equal(h.fetch.calls[0]!.url, OTHER_WEBHOOK, 'the receipt goes to the command message\'s webhook')
  assert.equal(textOf(h.fetch.calls[0]!), RECEIPT)
  assert.equal(h.fetch.calls[0]!.body.msgtype, 'text')
  assert.ok(infos(h.logger).some((message) => message.includes('窗口已由 /set-window-here 固定')))
  // 同一个窗口再执行一次也回执。
  client.emit(payload({ content: '/set-window-here', sessionWebhook: OTHER_WEBHOOK }))
  await flush()
  assert.equal(h.fetch.calls.length, 2)
})

test('the reply target follows the newest accepted message of the window; other chats do not change it', async (t) => {
  const h = startHarness(t)
  const client = latest(h.fake)
  client.emit(payload({ content: 'pin', sessionWebhook: OTHER_WEBHOOK }))
  client.emit(payload({ content: 'refresh', sessionWebhook: THIRD_WEBHOOK }))
  client.emit(payload({ content: 'elsewhere', conversationId: 'cid_other' }))
  await flush()
  assert.equal(await h.runtime.send(textBubble('reply')), true)
  assert.equal(h.fetch.calls[0]!.url, THIRD_WEBHOOK)
})

test('/set-window-here is only the exact command (after trimming); anything else is ordinary input', async (t) => {
  const h = startHarness(t)
  const client = latest(h.fake)
  const ordinary = ['/set-window-here foo', '> /set-window-here', 'line 1\n/set-window-here', 'set-window-here', '/Set-Window-Here', '请执行 /set-window-here']
  for (const content of ordinary) client.emit(payload({ content }))
  await flush()
  assert.deepEqual(h.inputs, ordinary)
  assert.equal(h.fetch.calls.length, 0)
  client.emit(payload({ content: ' \n/set-window-here \n' }))
  await flush()
  assert.equal(h.fetch.calls.length, 1, 'surrounding whitespace is trimmed away')
  assert.equal(h.inputs.length, ordinary.length)
})

test('a command sent as a reply is still a command: it gets a receipt, not input', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(payload({
    text: { content: '/set-window-here', isReplyMsg: true, repliedMsg: { content: { text: 'run this' } } },
  }))
  await flush()
  assert.deepEqual(h.inputs, [])
  assert.equal(h.fetch.calls.length, 1)
  assert.equal(textOf(h.fetch.calls[0]!), RECEIPT)
})

test('a failed receipt is logged once, never retried, and the pin still moves', async (t) => {
  let failing = true
  const h = startHarness(t, {
    fetch: () => (failing ? { status: 500, body: { errcode: 0 } } : { status: 200, body: { errcode: 0 } }),
  })
  await pinWindow(h)
  latest(h.fake).emit(payload({ content: '/set-window-here', conversationId: 'cid_2', sessionWebhook: OTHER_WEBHOOK }))
  await flush()
  assert.equal(h.fetch.calls.length, 1, 'no retry')
  assert.equal(warnings(h.logger).filter((message) => message.includes('固定回执未能送达') && message.includes('HTTP 500')).length, 1)
  failing = false
  assert.equal(await h.runtime.send(textBubble('after')), true)
  assert.equal(h.fetch.calls[1]!.url, OTHER_WEBHOOK, 'later output reaches the newly pinned window')
})

// ---- 发送（文字）----

test('send: false before start, without a window, after stop, and for non-arrays; an empty bubble is true', async (t) => {
  const { runtime, fetch } = offlineRuntime()
  assert.equal(await runtime.send(textBubble('x')), false, 'before start')
  runtime.start()
  t.after(() => runtime.stop())
  assert.equal(await runtime.send(textBubble('x')), false, 'no window yet')
  assert.equal(await runtime.send(42 as unknown as ReturnType<typeof textBubble>), false)
  assert.equal(await runtime.send('x' as unknown as ReturnType<typeof textBubble>), false, 'a bare string is not a bubble')
  assert.equal(await runtime.send([]), false, 'no output point yet, nothing can be sent')
  assert.equal(fetch.calls.length, 0)
  runtime.stop()
  assert.equal(await runtime.send(textBubble('x')), false, 'after stop')
})

test('send: physical messages go out one at a time in call order; long text is segmented losslessly', async (t) => {
  let inFlight = 0
  let maxInFlight = 0
  const h = startHarness(t, {
    fetch: async (call, index) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise<void>((resolve) => setImmediate(resolve))
      inFlight -= 1
      return { status: 200, body: { errcode: 0, errmsg: 'ok' } }
    },
  })
  await pinWindow(h)
  const long = `${'a'.repeat(CHUNK_MAX - 10)}\n${'b'.repeat(CHUNK_MAX)}\nfooter line`
  assert.equal(await h.runtime.send(textBubble(long)), true)
  assert.equal(await h.runtime.send(textBubble('second')), true)
  const texts = h.fetch.calls.map(textOf)
  assert.equal(texts.at(-1), 'second')
  assert.equal(texts.slice(0, -1).join(''), long)
  for (const chunk of texts.slice(0, -1)) assert.ok(chunk.length <= CHUNK_MAX)
  assert.ok(texts.at(-2)!.endsWith('footer line'), 'the footer lands whole in the last chunk')
  assert.equal(maxInFlight, 1, 'the next chunk is not posted before the previous one completed')
  for (const call of h.fetch.calls) {
    assert.equal(call.url, WEBHOOK)
    assert.equal(call.init.method, 'POST')
    assert.equal(call.init.redirect, 'error')
    assert.deepEqual(call.init.headers, { 'content-type': 'application/json' })
  }
})

test('an empty bubble with a window is true and touches nothing', async (t) => {
  const h = startHarness(t)
  await pinWindow(h)
  assert.equal(await h.runtime.send([]), true)
  assert.equal(h.fetch.calls.length, 0)
})

test('send: markdown mode posts msgtype markdown; text mode posts msgtype text', async (t) => {
  const plain = startHarness(t)
  await pinWindow(plain)
  await plain.runtime.send(textBubble('**hi**'))
  assert.deepEqual(plain.fetch.calls[0]!.body, { msgtype: 'text', text: { content: '**hi**' } })

  const rich = startHarness(t, { config: { markdown: true } })
  await pinWindow(rich)
  await rich.runtime.send(textBubble('**hi**'))
  assert.deepEqual(rich.fetch.calls[0]!.body, { msgtype: 'markdown', markdown: { title: 'DSH', text: '**hi**' } })
})

test('send: platform rejections and network errors return false with one warn each and no retry', async (t) => {
  let index = 0
  const h = startHarness(t, {
    fetch: () => {
      index += 1
      if (index === 1) return { status: 500 }
      if (index === 2) return { status: 200, body: { errcode: 300001, errmsg: 'token is not exist' } }
      if (index === 3) return { status: 200, body: { code: 'send.too.fast' } }
      if (index === 4) throw new TypeError('fetch failed')
      return { status: 200, body: 'not json' }
    },
  })
  await pinWindow(h)
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    assert.equal(await h.runtime.send(textBubble('x')), false, `attempt ${attempt}`)
    assert.equal(h.fetch.calls.length, attempt, 'no retry')
  }
  const sent = warnings(h.logger).filter((message) => message.includes('发送失败'))
  assert.deepEqual(sent.map((message) => message.replace(/.*发送失败：/, '')), [
    '平台返回 HTTP 500',
    '平台拒绝（300001）',
    '平台拒绝（send.too.fast）',
    '网络错误（TypeError）',
  ])
  assert.equal(await h.runtime.send(textBubble('x')), true, 'a 2xx with a non-JSON body counts as success')
})

test('send: a hanging request times out after sendTimeoutMs and returns false', async (t) => {
  useTimers(t)
  const h = startHarness(t, { fetch: () => hang() })
  await pinWindow(h)
  const pending = h.runtime.send(textBubble('x'))
  await flush()
  assert.equal(h.fetch.calls.length, 1)
  await advance(t, 999)
  assert.equal(await Promise.race([pending, 'pending']), 'pending')
  await advance(t, 1)
  assert.equal(await pending, false)
  assert.ok(warnings(h.logger).some((message) => message.includes('发送失败：超过 1000 毫秒仍未完成')))
})

test('send: an expired webhook is not called and returns false with a hint', async (t) => {
  const h = startHarness(t)
  await pinWindow(h, { expiresAt: Date.now() - 1 })
  assert.equal(await h.runtime.send(textBubble('x')), false)
  assert.equal(h.fetch.calls.length, 0)
  assert.ok(warnings(h.logger).some((message) => message.includes('会话 Webhook 已过期')))
})

test('a send in flight when the window is re-pinned still targets the old window', async (t) => {
  const gate = deferred()
  const h = startHarness(t, { fetch: () => gate.promise.then(() => ({ status: 200 })) })
  await pinWindow(h)
  const pending = h.runtime.send(textBubble('old window'))
  await flush()
  latest(h.fake).emit(payload({ content: '/set-window-here', conversationId: 'cid_2', sessionWebhook: OTHER_WEBHOOK }))
  await flush()
  gate.resolve()
  assert.equal(await pending, true)
  assert.deepEqual(h.fetch.calls.map((call) => call.url), [WEBHOOK, OTHER_WEBHOOK])
  assert.equal(await h.runtime.send(textBubble('new window')), true)
  assert.equal(h.fetch.calls[2]!.url, OTHER_WEBHOOK)
})

test('send never calls input; an inbound message during an in-flight send still reaches input from the inbound chain', async (t) => {
  let inSend = false
  let stackAtInput = ''
  const gate = deferred()
  const h = startHarness(t, {
    fetch: () => gate.promise.then(() => ({ status: 200 })),
    input: () => {
      if (inSend) stackAtInput = new Error().stack ?? ''
    },
  })
  await pinWindow(h)
  inSend = true
  const pending = h.runtime.send(textBubble('x'))
  await flush()
  assert.equal(stackAtInput, '', 'send alone never calls input')
  latest(h.fake).emit(payload({ content: 'during send' }))
  await h.nextInput()
  assert.notEqual(stackAtInput, '', 'the inbound message reached input while the send was in flight')
  assert.ok(stackAtInput.includes('processInput'), 'input is called from the inbound chain')
  assert.ok(!/\b(send|post|deliverText)\b/u.test(stackAtInput), 'and not from send / post / deliverText')
  gate.resolve()
  assert.equal(await pending, true)
  inSend = false
})

// ---- stop ----

test('stop: no input afterwards, an in-flight send settles false, the socket is disconnected, nothing is logged', async (t) => {
  const h = startHarness(t, { fetch: () => hang() })
  await pinWindow(h)
  const pending = h.runtime.send(textBubble('x'))
  await flush()
  assert.equal(h.fetch.calls.length, 1)
  const before = warnings(h.logger).length
  h.runtime.stop()
  assert.equal(await pending, false)
  latest(h.fake).emit(payload({ content: 'after stop' }))
  await flush()
  assert.deepEqual(h.inputs, [])
  assert.ok(latest(h.fake).disconnects >= 1)
  assert.equal(warnings(h.logger).length, before)
  h.runtime.stop()
})

// ---- 连接循环 ----

test('start returns before the connection is up and configures the SDK as designed', (t) => {
  useTimers(t)
  const { sdk, state } = createFakeSdk({ onConnect: () => hang() })
  const logger = createLogger()
  const runtime = createRuntime({ config: fakeConfig(), logger, input: () => {}, stage: async () => '', sdk, fetchImpl: createFakeFetch().fetchImpl })
  runtime.start()
  t.after(() => runtime.stop())
  const client = latest(state)
  assert.deepEqual(client.options, {
    clientId: 'dingtest1234',
    clientSecret: 'test-secret',
    autoReconnect: false,
    keepAlive: true,
    debug: false,
  })
  assert.equal(client.topic, TOPIC_ROBOT)
  assert.equal(client.connectCalls, 1)
  assert.ok(client.listener !== null, 'the listener is registered before connect()')
  assert.ok(infos(logger).some((message) => message.includes('正在后台连接')))
  assert.ok(!infos(logger).some((message) => message.includes('已连接')))
})

test('connect failures are retried with backoff; the reason never echoes the raw error', async (t) => {
  useTimers(t)
  const rejections = guardRejections(t)
  const h = startHarness(t, {
    fake: {
      onConnect: (_client, call) => {
        if (call === 1) throw Object.assign(new Error('may contain test-secret'), { response: { status: 503 } })
        if (call === 2) throw Object.assign(new Error('boom'), { code: 'ECONNREFUSED' })
        return undefined // 第三次 connect() 成功；socket 由测试打开
      },
    },
  })
  const first = h.fake.clients[0]!
  await until(t, () => warnings(h.logger).some((message) => message.includes('连接失败：HTTP 503；1000 毫秒后重试')))
  assert.equal(h.fake.clients.length, 1, 'the second attempt waits for the 1 s backoff')
  await until(t, () => h.fake.clients.length === 2)
  await until(t, () => warnings(h.logger).some((message) => message.includes('连接失败：ECONNREFUSED；2000 毫秒后重试')))
  await until(t, () => h.fake.clients.length === 3)
  assert.ok(first.disconnects >= 1, 'the failed client is cleaned up')
  const logs = h.logger.entries.map((entry) => entry.message).join('\n')
  assert.ok(!logs.includes('test-secret'))
  assert.ok(!logs.includes('may contain'))
  latest(h.fake).open()
  await until(t, () => infos(h.logger).some((message) => message.includes('钉钉 Stream 已连接')))
  assert.deepEqual(rejections, [])
})

test('a dropped connection is detected and reconnected after one second', async (t) => {
  useTimers(t)
  const h = startHarness(t, { fake: { onConnect: (client) => client.open() } })
  await until(t, () => infos(h.logger).some((message) => message.includes('已连接')))
  assert.equal(h.fake.clients.length, 1)
  latest(h.fake).connected = false // socket 关闭，或服务端要求断开
  await until(t, () => h.fake.clients.length === 2)
  assert.ok(warnings(h.logger).some((message) => message.includes('钉钉 Stream 连接断开，1 秒后重连')))
  await until(t, () => infos(h.logger).filter((message) => message.includes('已连接')).length === 2)
})

test('a hanging connect times out: the client is abandoned, its late socket is closed and its callbacks ignored', async (t) => {
  useTimers(t)
  const gate = deferred()
  const h = startHarness(t, { fake: { onConnect: (_client, call) => (call === 1 ? gate.promise : undefined) } })
  const first = h.fake.clients[0]!
  await until(t, () => warnings(h.logger).some((message) => message.includes('连接失败：超过 1000 毫秒未连上')))
  await until(t, () => h.fake.clients.length === 2)
  const second = latest(h.fake)
  second.open()
  await until(t, () => infos(h.logger).some((message) => message.includes('已连接')))
  gate.resolve() // 被放弃的尝试迟到地完成
  first.open()
  await flush()
  assert.ok(first.disconnects >= 1, 'the late socket is closed')
  assert.equal(first.connected, false)
  first.emit(payload({ content: 'late' }))
  second.emit(payload({ content: 'current' }))
  await flush()
  assert.deepEqual(h.inputs, ['current'])
  assert.equal(first.acks.length, 0)
  assert.equal(second.acks.length, 1)
})

test('stop during a connect attempt: no further attempts and no logs', async (t) => {
  useTimers(t)
  const h = startHarness(t, { fake: { onConnect: () => hang() } })
  h.runtime.stop()
  await advance(t, 10_000)
  assert.equal(h.fake.clients.length, 1)
  assert.ok(latest(h.fake).disconnects >= 1)
  assert.deepEqual(warnings(h.logger), [])
})

test('a failing disconnect or register call is logged and the loop carries on; no unhandled rejections', async (t) => {
  useTimers(t)
  const rejections = guardRejections(t)
  const h = startHarness(t, { fake: { throwOnDisconnect: true, throwOnRegister: true } })
  await until(t, () => warnings(h.logger).some((message) => message.includes('连接失败：Error；1000 毫秒后重试')))
  await until(t, () => h.fake.clients.length >= 2)
  assert.ok(warnings(h.logger).some((message) => message.includes('断开钉钉 Stream 连接失败')))
  assert.deepEqual(rejections, [])
})

test('the runtime refuses to start twice or after stop, and validates the sdk and fetch', (t) => {
  const h: Harness = startHarness(t)
  assert.throws(() => h.runtime.start(), /already started/)
  h.runtime.stop()
  assert.throws(() => h.runtime.start(), /already stopped/)

  const logger = createLogger()
  const input = () => {}
  const stage = async () => ''
  const badSdk = { DWClient: undefined, TOPIC_ROBOT: '' } as unknown as StreamSdk
  const bad = createRuntime({ config: fakeConfig(), logger, input, stage, sdk: badSdk, fetchImpl: createFakeFetch().fetchImpl })
  assert.throws(() => bad.start(), /does not export DWClient \/ TOPIC_ROBOT/)
  assert.throws(
    () => createRuntime({ config: fakeConfig(), logger, input, stage, sdk: undefined as unknown as StreamSdk }),
    /sdk is required/,
  )
  assert.throws(
    () => createRuntime({
      config: fakeConfig(),
      logger,
      input,
      stage,
      sdk: createFakeSdk().sdk,
      fetchImpl: 'nope' as unknown as typeof fetch,
    }),
    /fetch is required/,
  )
})

test('logs never contain the client secret, the webhook address or its session ticket', async (t) => {
  const h = startHarness(t, { fetch: () => ({ status: 403, body: { errcode: 310000, errmsg: 'keywords not in content' } }) })
  await pinWindow(h)
  await h.runtime.send(textBubble('x'))
  const logs = h.logger.entries.map((entry) => entry.message).join('\n')
  assert.ok(logs.includes('发送失败'), 'the failure was logged')
  for (const secret of ['test-secret', 'sendBySession', 'session=']) assert.ok(!logs.includes(secret), secret)
})
