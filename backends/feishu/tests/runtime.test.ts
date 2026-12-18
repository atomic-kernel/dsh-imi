import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { CHUNK_MAX_BYTES } from '../src/outbound.js'
import { createRuntime } from '../src/runtime.js'
import {
  createFakeSdk,
  emit,
  fakeConfig,
  flush,
  groupEvent,
  hang,
  mention,
  receiveEvent,
  startHarness,
  warnings,
} from './helpers.js'
import type { Call, Harness } from './helpers.js'
import { createLogger } from './helpers.js'

const RECEIPT = '[窗口] 已固定在此处。'
const OK = { code: 0, msg: 'ok' }
const LIMITED = { code: 230020, msg: 'This operation triggers the frequency limit' }

function textOf(call: Call): string {
  const content = JSON.parse(call.args.data.content) as { text?: string }
  assert.ok(typeof content.text === 'string', 'a text message carries content.text')
  return content.text
}

/** 先让微任务跑完（等待用的定时器这时才排上），再用模拟时钟推进时间，再让微任务跑完。 */
async function advance(t: TestContext, ms: number): Promise<void> {
  await flush()
  t.mock.timers.tick(ms)
  await flush()
}

/** 反复推进模拟时钟，直到 `pending` 结束；适合需要多轮定时器的场景（多次限流重试）。 */
async function settle<T>(t: TestContext, pending: Promise<T>, stepMs = 500): Promise<T> {
  for (let i = 0; i < 20; i += 1) {
    await advance(t, stepMs)
    const outcome = await Promise.race([pending.then((value) => ({ value }), (error: unknown) => ({ error })), flush().then(() => null)])
    if (outcome === null) continue
    if ('error' in outcome) throw outcome.error
    return outcome.value
  }
  throw new Error('pending did not settle')
}

function useTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
}

async function pinWindow(h: Harness, chatId = 'oc_chat'): Promise<void> {
  emit(h.fake, receiveEvent({ messageId: `om_pin_${chatId}`, chatId }))
  await flush()
  h.inputs.length = 0
}

// ---- 入站过滤（backends/README.md §6）----

test('the handler returns synchronously: nothing is requested before it returns', async (t) => {
  const h = startHarness(t)
  const result = emit(h.fake, groupEvent({ parentId: 'om_src' }))
  assert.equal(result, undefined, 'the handler must not return a Promise (the SDK ACKs after it returns)')
  assert.equal(h.fake.requests.length, 0)
  assert.equal(h.fake.gets.length, 0)
  await flush()
  assert.deepEqual(h.inputs, ['> quoted\nhello'])
})

test('filtering: private text and real @bot reach input; everything else is silent', async (t) => {
  const h = startHarness(t)
  const all = { key: '@_all', name: '', id: { open_id: '' } }
  emit(h.fake, receiveEvent({ messageId: 'om_1', text: 'from dm' }))
  emit(h.fake, groupEvent({ messageId: 'om_2', text: '@_user_1 from group' }))
  emit(h.fake, groupEvent({ messageId: 'om_3', mentions: [], text: 'no mention' }))
  emit(h.fake, groupEvent({ messageId: 'om_4', mentions: [mention('ou_other', '@_user_1', 'Bot')] }))
  emit(h.fake, groupEvent({ messageId: 'om_5', text: '@_all hi', mentions: [all] }))
  emit(h.fake, groupEvent({ messageId: 'om_6', senderType: 'bot' }))
  for (const messageType of ['post', 'image']) emit(h.fake, groupEvent({ messageId: `om_${messageType}`, messageType }))
  emit(h.fake, receiveEvent({ messageId: 'om_7', text: '   ' }))
  emit(h.fake, groupEvent({ messageId: 'om_8', text: '@_user_1' }))
  emit(h.fake, groupEvent({ messageId: 'om_9', text: '@_user_1 hello @_user_2', mentions: [mention(), mention('ou_other', '@_user_2', 'Other')] }))
  emit(h.fake, groupEvent({ messageId: 'om_10', text: '@_user_1 @_all go', mentions: [mention(), all] }))
  await flush()
  assert.deepEqual(h.inputs, ['from dm', 'from group', 'hello @Other', '@所有人 go'])
})

test('allowedUsers: messages from other senders are ignored and logged with their open_id', async (t) => {
  const h = startHarness(t, { config: { allowedUsers: ['ou_admin'] } })
  emit(h.fake, receiveEvent({ messageId: 'om_1', text: 'hi' }))
  emit(h.fake, receiveEvent({ messageId: 'om_2', text: '/set-window-here' }))
  await flush()
  assert.deepEqual(h.inputs, [])
  assert.equal(h.fake.creates.length, 0, 'a command from a non-whitelisted user is ignored too')
  assert.ok(h.logger.entries.some((entry) => /白名单外.*ou_user/.test(entry.message)), warnings(h.logger).join('\n'))
})

test('duplicate deliveries of one message_id reach input once', async (t) => {
  const h = startHarness(t)
  const event = receiveEvent({ messageId: 'om_same', text: 'once' })
  emit(h.fake, event)
  emit(h.fake, event)
  await flush()
  emit(h.fake, event)
  await flush()
  assert.deepEqual(h.inputs, ['once'])
})

// ---- 引用拼装 ----

test('quote assembly: a reply carries a "> " quote block read from the quoted message', async (t) => {
  const h = startHarness(t, {
    fake: { onGet: () => ({ code: 0, msg: 'ok', data: { items: [{ body: { content: JSON.stringify({ text: 'quoted\r\nsecond' }) } }] } }) },
  })
  emit(h.fake, receiveEvent({ messageId: 'om_q', parentId: 'om_src', text: 'body' }))
  await flush()
  assert.deepEqual(h.inputs, ['> quoted\n> second\nbody'])
  assert.equal(h.fake.gets[0]?.args.path?.message_id, 'om_src')
})

test('quote + group @bot: the quote keeps its @bot placeholder, the body loses it', async (t) => {
  const h = startHarness(t, {
    fake: { onGet: () => ({ code: 0, msg: 'ok', data: { items: [{ body: { content: JSON.stringify({ text: '@_user_1 quoted' }) } }] } }) },
  })
  emit(h.fake, groupEvent({ messageId: 'om_q', parentId: 'om_src', text: '@_user_1 body' }))
  await flush()
  assert.deepEqual(h.inputs, ['> @_user_1 quoted\nbody'])
})

test('quote assembly: a failed or timed-out read degrades to the body with a warn', async (t) => {
  useTimers(t)
  const h = startHarness(t, { fake: { onGet: (call) => (call === 1 ? { code: 99991672, msg: 'no permission' } : hang()) } })
  emit(h.fake, receiveEvent({ messageId: 'om_1', parentId: 'om_src', text: 'first' }))
  await flush()
  assert.deepEqual(h.inputs, ['first'])
  assert.match(warnings(h.logger)[0] ?? '', /引用回读失败（code 99991672 no permission）/)
  emit(h.fake, receiveEvent({ messageId: 'om_2', parentId: 'om_src', text: 'second' }))
  await flush()
  assert.deepEqual(h.inputs, ['first'], 'the second message waits for its quote read')
  await advance(t, 2_000)
  assert.deepEqual(h.inputs, ['first', 'second'])
  assert.match(warnings(h.logger).at(-1) ?? '', /引用回读失败（超过 2000 毫秒未返回）/)
})

test('ordering: a quoted message is delivered before a later plain one', async (t) => {
  let release = (): void => {}
  const h = startHarness(t, { fake: { onGet: () => new Promise<void>((resolve) => { release = resolve }).then(() => OK) } })
  emit(h.fake, receiveEvent({ messageId: 'om_1', parentId: 'om_src', text: 'A' }))
  emit(h.fake, receiveEvent({ messageId: 'om_2', text: 'B' }))
  await flush()
  assert.deepEqual(h.inputs, [], 'B waits behind A')
  release()
  await flush()
  assert.deepEqual(h.inputs, ['A', 'B'])
})

// ---- 窗口固定与回执 ----

test('the first valid message pins the window; other chats stay silent; /set-window-here re-pins with a receipt', async (t) => {
  const h = startHarness(t)
  emit(h.fake, receiveEvent({ messageId: 'om_1', chatId: 'oc_a', text: 'hi' }))
  await flush()
  assert.deepEqual(h.inputs, ['hi'])
  assert.equal(h.fake.creates.length, 0, 'bootstrap sends no receipt')

  emit(h.fake, receiveEvent({ messageId: 'om_2', chatId: 'oc_b', text: 'yo' }))
  await flush()
  assert.deepEqual(h.inputs, ['hi'], 'other chats are silently ignored')

  emit(h.fake, receiveEvent({ messageId: 'om_3', chatId: 'oc_b', text: ' /set-window-here ' }))
  await flush()
  assert.deepEqual(h.inputs, ['hi'], 'the command never reaches input')
  assert.equal(h.fake.creates.length, 1)
  assert.equal(h.fake.creates[0]?.args.data.receive_id, 'oc_b')
  assert.equal(textOf(h.fake.creates[0]!), RECEIPT)

  emit(h.fake, receiveEvent({ messageId: 'om_4', chatId: 'oc_b', text: 'again' }))
  await flush()
  assert.deepEqual(h.inputs, ['hi', 'again'])
  assert.equal(await h.runtime.send('out'), true)
  assert.equal(h.fake.creates[1]?.args.data.receive_id, 'oc_b', 'output follows the new window')
})

test('/set-window-here is only the exact command; anything else is ordinary input', async (t) => {
  const h = startHarness(t)
  for (const [index, text] of ['/set-window-here foo', '> /set-window-here', '/set-window-here\nx', '/Set-Window-Here'].entries()) {
    emit(h.fake, receiveEvent({ messageId: `om_${index}`, text }))
  }
  await flush()
  assert.deepEqual(h.inputs, ['/set-window-here foo', '> /set-window-here', '/set-window-here\nx', '/Set-Window-Here'])
  assert.equal(h.fake.creates.length, 0)
})

test('a command in a group needs a real @bot; a command in a topic replies inside the thread', async (t) => {
  const h = startHarness(t)
  emit(h.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', mentions: [], text: '/set-window-here' }))
  await flush()
  assert.equal(h.fake.creates.length, 0, 'without @bot the text is not even input')

  emit(h.fake, groupEvent({ messageId: 'om_2', chatId: 'oc_g', text: '@_user_1 /set-window-here' }))
  await flush()
  assert.equal(h.fake.creates.length, 1)
  assert.equal(h.fake.creates[0]?.args.data.receive_id, 'oc_g')

  emit(h.fake, groupEvent({ messageId: 'om_3', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root', text: '@_user_1 /set-window-here' }))
  await flush()
  assert.equal(h.fake.replies.length, 1)
  assert.equal(h.fake.replies[0]?.args.path?.message_id, 'om_root')
  assert.equal(h.fake.replies[0]?.args.data.reply_in_thread, true)
  assert.equal(textOf(h.fake.replies[0]!), RECEIPT)
})

test('the receipt is sent without waiting for a quote read', async (t) => {
  useTimers(t)
  const h = startHarness(t, { fake: { onGet: () => hang() } })
  emit(h.fake, receiveEvent({ messageId: 'om_1', chatId: 'oc_a', text: 'first' }))
  await flush()
  emit(h.fake, receiveEvent({ messageId: 'om_2', chatId: 'oc_b', parentId: 'om_src', text: '/set-window-here' }))
  await flush()
  assert.equal(h.fake.creates.length, 1, 'the receipt went out')
  assert.equal(h.fake.gets.length, 0, 'no quote read for the command')
})

test('a failed or rate-limited receipt is logged once and never retried; the pin still moves', async (t) => {
  const h = startHarness(t, { fake: { onCreate: () => LIMITED } })
  emit(h.fake, receiveEvent({ messageId: 'om_1', chatId: 'oc_a', text: 'first' }))
  await flush()
  emit(h.fake, receiveEvent({ messageId: 'om_2', chatId: 'oc_b', text: '/set-window-here' }))
  await flush()
  assert.equal(h.fake.creates.length, 1, 'no retry on rate limit')
  assert.match(warnings(h.logger).at(-1) ?? '', /固定回执未能送达，窗口已固定：create 返回 code 230020/)
  assert.equal(await h.runtime.send('out'), false, 'still rate limited, but aimed at the new window')
  assert.equal(h.fake.creates.at(-1)?.args.data.receive_id, 'oc_b')
})

test('a failed receipt does not stop later output from reaching the new window', async (t) => {
  let outcome = (): unknown => ({ code: 230001, msg: 'nope' })
  const h = startHarness(t, { fake: { onCreate: () => outcome() } })
  emit(h.fake, receiveEvent({ messageId: 'om_1', chatId: 'oc_a', text: 'first' }))
  await flush()
  emit(h.fake, receiveEvent({ messageId: 'om_2', chatId: 'oc_b', text: '/set-window-here' }))
  await flush()
  assert.equal(h.fake.creates.length, 1)
  assert.match(warnings(h.logger).at(-1) ?? '', /固定回执未能送达.*code 230001/)
  outcome = () => OK
  assert.equal(await h.runtime.send('out'), true)
  assert.equal(h.fake.creates.at(-1)?.args.data.receive_id, 'oc_b')
})

// ---- 发送 ----

test('send: false before start, without a window, after stop, and for non-strings; empty text is true', async (t) => {
  const { sdk, state } = createFakeSdk()
  const runtime = createRuntime({ config: fakeConfig(), logger: createLogger(), input: () => {}, sdk })
  assert.equal(await runtime.send('x'), false, 'before start')
  runtime.start()
  t.after(() => runtime.stop())
  assert.equal(await runtime.send('x'), false, 'no window')
  emit(state, receiveEvent())
  await flush()
  assert.equal(await runtime.send(7 as unknown as string), false)
  assert.equal(await runtime.send(''), true, 'nothing to send is not a failure')
  assert.equal(state.creates.length, 0)
  runtime.stop()
  assert.equal(await runtime.send('x'), false, 'after stop')
})

test('send: logical messages are delivered in call order and long ones are segmented losslessly', async (t) => {
  const h = startHarness(t)
  await pinWindow(h)
  const text = `${'x'.repeat(CHUNK_MAX_BYTES * 2 + 10)}\nfooter`
  assert.equal(await h.runtime.send('first'), true)
  assert.equal(await h.runtime.send(text), true)
  const sent = h.fake.creates.map(textOf)
  assert.equal(sent.length, 4)
  assert.equal(sent[0], 'first')
  assert.equal(sent.slice(1).join(''), text)
  assert.equal(sent[3], `${'x'.repeat(10)}\nfooter`, 'the footer stays whole in the last chunk')
  for (const call of h.fake.creates) {
    assert.equal(call.args.params?.receive_id_type, 'chat_id')
    assert.equal(call.args.data.receive_id, 'oc_chat')
    assert.equal(call.args.data.msg_type, 'text')
  }
})

test('send: markdown mode posts a single md node', async (t) => {
  const h = startHarness(t, { config: { markdown: true } })
  await pinWindow(h)
  assert.equal(await h.runtime.send('**bold**'), true)
  assert.equal(h.fake.creates[0]?.args.data.msg_type, 'post')
  assert.deepEqual(JSON.parse(h.fake.creates[0]!.args.data.content), { zh_cn: { content: [[{ tag: 'md', text: '**bold**' }]] } })
})

test('send: platform rejections, network errors and timeouts return false without throwing', async (t) => {
  useTimers(t)
  let outcome = (): unknown => ({ code: 230001, msg: 'nope' })
  const h = startHarness(t, { fake: { onCreate: () => outcome() } })
  await pinWindow(h)
  assert.equal(await h.runtime.send('a'), false)
  assert.match(warnings(h.logger).at(-1) ?? '', /发送失败：create 返回 code 230001 nope/)

  outcome = () => { throw new Error('read ECONNRESET') }
  assert.equal(await h.runtime.send('b'), false)
  assert.match(warnings(h.logger).at(-1) ?? '', /发送失败：create 请求失败（read ECONNRESET）/)

  outcome = () => hang()
  const pending = h.runtime.send('c')
  await flush()
  assert.equal(h.fake.creates.length, 3, 'no retry for non-rate-limit failures')
  await advance(t, 1_000)
  assert.equal(await pending, false)
  assert.match(warnings(h.logger).at(-1) ?? '', /发送失败：超过 1000 毫秒仍未完成/)
})

test('send: a rate-limited chunk is retried after 500 ms and succeeds on the second attempt', async (t) => {
  useTimers(t)
  const h = startHarness(t, { fake: { onCreate: (call) => (call === 1 ? LIMITED : OK) } })
  await pinWindow(h)
  const pending = h.runtime.send('a')
  await flush()
  assert.equal(h.fake.creates.length, 1, 'waits 500 ms before retrying')
  await advance(t, 500)
  assert.equal(await pending, true)
  assert.equal(h.fake.creates.length, 2)
  assert.equal(h.fake.creates[1]!.at - h.fake.creates[0]!.at, 500)
  assert.deepEqual(warnings(h.logger), [], 'a retry that succeeds is not an anomaly')
})

test('send: persistent rate limiting fails after 3 attempts (business code and HTTP 429)', async (t) => {
  useTimers(t)
  const http429 = (): unknown => {
    throw Object.assign(new Error('Request failed with status code 429'), {
      response: { status: 429, data: { code: 99991400, msg: 'request trigger frequency limit' } },
    })
  }
  for (const [name, outcome, code] of [['business code', (): unknown => LIMITED, 230020], ['HTTP 429', http429, 99991400]] as const) {
    // 预算要容得下两次 500 毫秒的等待，否则第三次尝试没有预算（重试受剩余预算约束）。
    const h = startHarness(t, { config: { sendTimeoutMs: 5_000 }, fake: { onCreate: outcome } })
    await pinWindow(h)
    const pending = h.runtime.send('a')
    await advance(t, 500)
    assert.equal(h.fake.creates.length, 2, name)
    await advance(t, 500)
    assert.equal(await pending, false, name)
    assert.equal(h.fake.creates.length, 3, name)
    assert.equal(h.fake.creates[2]!.at - h.fake.creates[0]!.at, 1_000, name)
    assert.match(warnings(h.logger).at(-1) ?? '', new RegExp(`发送失败：create 返回 code ${code}`))
    h.runtime.stop()
  }
})

test('send: 230006 (bot ability not activated) is not retried and carries a hint', async (t) => {
  const h = startHarness(t, { fake: { onCreate: () => ({ code: 230006, msg: 'Bot ability is not activated' }) } })
  await pinWindow(h)
  assert.equal(await h.runtime.send('a'), false)
  assert.equal(h.fake.creates.length, 1)
  assert.match(warnings(h.logger).at(-1) ?? '', /code 230006.*机器人能力/)
})

test('send never calls input; an inbound message during an in-flight send still reaches input', async (t) => {
  let release = (): void => {}
  const h = startHarness(t, { fake: { onCreate: (call) => (call === 1 ? new Promise<void>((resolve) => { release = resolve }).then(() => OK) : OK) } })
  await pinWindow(h)
  const pending = h.runtime.send('x')
  await flush()
  assert.deepEqual(h.inputs, [], 'send alone never calls input')
  emit(h.fake, receiveEvent({ messageId: 'om_2', text: 'during' }))
  await flush()
  assert.deepEqual(h.inputs, ['during'], 'inbound is not gated by the in-flight send')
  release()
  assert.equal(await pending, true)
  assert.deepEqual(h.inputs, ['during'])
})

// ---- 发送节奏 ----

test('pacing: consecutive sends to one chat keep the minimum interval', async (t) => {
  useTimers(t)
  const h = startHarness(t, { config: { sendIntervalMs: 250 } })
  await pinWindow(h)
  assert.equal(await h.runtime.send('a'), true)
  const second = h.runtime.send('b')
  await flush()
  assert.equal(h.fake.creates.length, 1, 'the second send waits for its slot')
  await advance(t, 250)
  assert.equal(await second, true)
  assert.equal(h.fake.creates[1]!.at - h.fake.creates[0]!.at, 250)
})

test('pacing: a receipt entering during an in-flight send still keeps the interval', async (t) => {
  useTimers(t)
  let release = (): void => {}
  const hanging = new Promise<void>((resolve) => { release = resolve })
  const h = startHarness(t, {
    config: { sendIntervalMs: 250 },
    fake: { onCreate: (call) => (call === 1 ? hanging.then(() => OK) : OK) },
  })
  emit(h.fake, receiveEvent({ messageId: 'om_1', chatId: 'oc_a' }))
  await flush()
  const inflight = h.runtime.send('a')
  await flush()
  emit(h.fake, receiveEvent({ messageId: 'om_2', chatId: 'oc_a', text: '/set-window-here' }))
  await flush()
  assert.equal(h.fake.creates.length, 1, 'the receipt waits for its own slot')
  await advance(t, 250)
  assert.equal(h.fake.creates.length, 2)
  assert.equal(h.fake.creates[1]!.at - h.fake.creates[0]!.at, 250)
  release()
  assert.equal(await inflight, true)
})

// ---- 话题 ----

test('topics are separate windows; output replies to the topic root inside the thread', async (t) => {
  const h = startHarness(t)
  emit(h.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root', text: '@_user_1 topic' }))
  await flush()
  emit(h.fake, groupEvent({ messageId: 'om_2', chatId: 'oc_g', text: '@_user_1 main timeline' }))
  await flush()
  // 话题内的消息带 root_id，按设计会带上根消息的引用块；主时间线是另一个窗口，被忽略。
  assert.deepEqual(h.inputs, ['> quoted\ntopic'], 'the main timeline is another window')
  assert.equal(await h.runtime.send('out'), true)
  assert.equal(h.fake.creates.length, 0)
  assert.equal(h.fake.replies.length, 1)
  assert.equal(h.fake.replies[0]?.args.path?.message_id, 'om_root')
  assert.equal(h.fake.replies[0]?.args.data.reply_in_thread, true)
})

test('a topic message without root_id anchors on the message itself', async (t) => {
  const h = startHarness(t)
  emit(h.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', text: '@_user_1 topic' }))
  await flush()
  assert.equal(await h.runtime.send('out'), true)
  assert.equal(h.fake.replies[0]?.args.path?.message_id, 'om_1')
})

test('a failed topic reply falls back to the group; a rate-limited one does not', async (t) => {
  useTimers(t)
  const rejected = startHarness(t, { fake: { onReply: () => ({ code: 230001, msg: 'gone' }) } })
  emit(rejected.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root' }))
  await flush()
  assert.equal(await rejected.runtime.send('out'), true)
  assert.equal(rejected.fake.replies.length, 1)
  assert.equal(rejected.fake.creates[0]?.args.data.receive_id, 'oc_g')
  assert.match(warnings(rejected.logger).at(-1) ?? '', /话题内回复失败（code 230001 gone），改发到群主时间线/)

  const limited = startHarness(t, { config: { sendTimeoutMs: 5_000 }, fake: { onReply: () => LIMITED } })
  emit(limited.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root' }))
  await flush()
  const pending = limited.runtime.send('out')
  assert.equal(await settle(t, pending), false)
  assert.equal(limited.fake.replies.length, 3)
  assert.equal(limited.fake.creates.length, 0, 'rate limiting is not a reason to leave the topic')
})

test('a topic reply that fails without a platform code (network error, timeout) does not fall back', async (t) => {
  useTimers(t)
  const network = startHarness(t, {
    fake: { onReply: () => { throw new Error('read ECONNRESET') } },
  })
  emit(network.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root' }))
  await flush()
  assert.equal(await network.runtime.send('out'), false)
  assert.equal(network.fake.replies.length, 1)
  assert.equal(network.fake.creates.length, 0, 'the platform may have received the reply: no second copy')
  assert.match(warnings(network.logger).at(-1) ?? '', /发送失败：reply 请求失败（read ECONNRESET）/)

  const timeout = startHarness(t, { fake: { onReply: () => hang() } })
  emit(timeout.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root' }))
  await flush()
  assert.equal(await settle(t, timeout.runtime.send('out')), false)
  assert.equal(timeout.fake.replies.length, 1)
  assert.equal(timeout.fake.creates.length, 0)
  assert.match(warnings(timeout.logger).at(-1) ?? '', /发送失败：超过 1000 毫秒仍未完成/)
})

// ---- 机器人身份 ----

test('identity: read on first use; a failed read is reported per message and the next message retries', async (t) => {
  let outcome = (): unknown => ({ code: 10014, msg: 'app secret invalid' })
  const h = startHarness(t, { fake: { botInfo: () => outcome() } })
  assert.equal(h.fake.requests.length, 0, 'start does not read the identity')
  emit(h.fake, receiveEvent({ messageId: 'om_1' }))
  emit(h.fake, receiveEvent({ messageId: 'om_2' }))
  await flush()
  assert.equal(h.fake.requests.length, 2, 'each dropped message triggers one read')
  assert.deepEqual(h.inputs, [], 'the messages are dropped')
  assert.equal(warnings(h.logger).length, 2)
  const warn = warnings(h.logger)[0] ?? ''
  assert.match(warn, /读取机器人身份失败：code 10014 app secret invalid/)
  assert.match(warn, /login\/check\.js/)

  outcome = () => ({ code: 0, msg: 'ok', bot: { open_id: 'ou_bot', app_name: 'Bot' } })
  emit(h.fake, receiveEvent({ messageId: 'om_3' }))
  await flush()
  assert.deepEqual(h.inputs, ['hello'], 'the next message retries and succeeds')
  assert.equal(h.fake.requests.length, 3, 'one read for the message that succeeded')
  assert.equal(await h.runtime.send('x'), true)
  assert.equal(h.fake.requests.length, 3, 'cached after success')
})

test('identity: a hanging read times out and the message is dropped with a warn', async (t) => {
  useTimers(t)
  const h = startHarness(t, { fake: { botInfo: () => hang() } })
  emit(h.fake, receiveEvent({ messageId: 'om_1' }))
  await flush()
  await advance(t, 1_000)
  assert.deepEqual(h.inputs, [])
  assert.match(warnings(h.logger)[0] ?? '', /读取机器人身份失败：超过 1000 毫秒未返回/)
})

// ---- 生命周期 ----

test('start returns before the connection is ready and configures the SDK as designed', (t) => {
  const h = startHarness(t, { fake: { autoReady: false }, config: { connectTimeoutMs: 5_000, domain: 'lark' } })
  assert.equal(h.fake.wsStarted, true)
  assert.equal(h.logger.entries.length, 0, 'not ready yet: nothing to report')
  const ws = h.fake.wsOptions
  assert.ok(ws)
  assert.equal(ws.domain, 'Domain.Lark', 'the config string is mapped to the SDK enum')
  assert.equal(h.fake.clientOptions?.domain, 'Domain.Lark')
  assert.equal(ws.handshakeTimeoutMs, 5_000)
  assert.deepEqual(ws.wsConfig, { pingTimeout: 10 })
  const logger = ws.logger as Record<string, unknown>
  assert.deepEqual(Object.keys(logger).sort(), ['debug', 'error', 'info', 'trace', 'warn'], 'the silent logger has all five methods')
  for (const fn of Object.values(logger)) assert.equal(typeof fn, 'function')

  ws.onReady?.()
  ws.onReconnecting?.()
  ws.onReconnected?.()
  ws.onError?.(new Error('reconnect exhausted'))
  assert.deepEqual(h.logger.entries.map((entry) => entry.level), ['info', 'warn', 'info', 'warn'])
  assert.match(h.logger.entries[0]?.message ?? '', /长连接已就绪.*im\.message\.receive_v1/)
  assert.match(h.logger.entries[3]?.message ?? '', /已停止重连：reconnect exhausted.*重启/)
})

test('the feishu domain maps to Domain.Feishu by default', (t) => {
  const h = startHarness(t)
  assert.equal(h.fake.wsOptions?.domain, 'Domain.Feishu')
})

test('stop: no input afterwards, in-flight sends settle false, the socket is closed once', async (t) => {
  const h = startHarness(t, { fake: { onCreate: () => hang() } })
  await pinWindow(h)
  const pending = h.runtime.send('x')
  await flush()
  assert.equal(h.fake.creates.length, 1)
  h.runtime.stop()
  assert.equal(await pending, false)
  emit(h.fake, receiveEvent({ messageId: 'om_after', text: 'late' }))
  await flush()
  assert.deepEqual(h.inputs, [], 'no input after stop')
  assert.equal(await h.runtime.send('y'), false)
  h.runtime.stop()
  assert.deepEqual(h.fake.closes, [{ force: true }])
})

test('the runtime refuses to start twice or to start after stop', (t) => {
  const { sdk } = createFakeSdk()
  const runtime = createRuntime({ config: fakeConfig(), logger: createLogger(), input: () => {}, sdk })
  runtime.start()
  assert.throws(() => runtime.start(), /already started/)
  runtime.stop()
  assert.throws(() => runtime.start(), /already stopped/)
})

test('createRuntime fails fast on a missing sdk', () => {
  const { sdk } = createFakeSdk()
  assert.throws(
    () => createRuntime({ config: fakeConfig(), logger: createLogger(), input: () => {}, sdk: null as unknown as typeof sdk }),
    /sdk/,
  )
})
