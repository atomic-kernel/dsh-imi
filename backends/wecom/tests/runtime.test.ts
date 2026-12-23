import { bubbleToText, textBubble } from '../../shared/src/bubble.js'
import assert from 'node:assert/strict'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  FILE_MAX_BYTES,
  IMAGE_MAX_BYTES,
  MAX_CHUNK_BYTES,
  MEDIA_BUDGET_MS,
  SEND_DEADLINE_MS,
  SENDS_PER_MINUTE,
  UPLOAD_TIMEOUT_MS,
  createRuntime,
} from '../src/runtime.js'
import { encryptCbc } from '../src/crypto.js'
import { utf8ByteLength } from '../../shared/src/segment.js'

import {
  TEST_FILE_URL,
  TEST_IMAGE_URL,
  TEST_KEY,
  TEST_KEY_B64,
  ackFrame,
  chunkedResponse,
  contentOf,
  createFakeClient,
  emit,
  fileFrame,
  groupFrame,
  hangingResponse,
  imageFrame,
  imageItem,
  infoMessages,
  makeLogger,
  mediaIdOf,
  mixedFrame,
  pushMessage,
  refusesWith,
  settle,
  singleFrame,
  startRuntime,
  textItem,
  voiceFrame,
  warnMessages,
  type SendCall,
  type UploadCall,
} from './helpers.js'

function deferred() {
  let resolve!: () => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const never = (): Promise<unknown> => new Promise(() => {})

/** Poll microtasks until `condition` holds (the inbound chain needs a few hops). */
async function until(condition: () => boolean, rounds = 30): Promise<void> {
  for (let round = 0; round < rounds && !condition(); round += 1) await settle()
  assert.ok(condition(), 'condition was not met in time')
}

/** Wait in real time until `condition` holds: for the real fs calls of outbound media and real abort timers. */
async function waitFor(condition: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!condition() && Date.now() < end) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(condition(), 'condition was not met in time')
}

/** This test file itself: a real, readable, reasonably sized path for outbound media parts. */
const SELF = fileURLToPath(new URL('./runtime.test.ts', import.meta.url))

const QUOTE_IMAGE_URL = 'https://cos.example.com/quoted?sign=q'
const PDF_HEADERS = { 'content-disposition': `attachment; filename*=UTF-8''x.pdf` }

test('runtime: a single-chat message reaches input and pins the window there', async (t) => {
  const { runtime, client, core } = await startRuntime(t)
  pushMessage(client, singleFrame({ text: { content: '@RobotA 你好' } }))
  await until(() => core.length === 1)
  assert.deepEqual(core, ['@RobotA 你好']) // DM text is not treated as a mention
  assert.equal(client.sends.length, 0) // the bootstrap pin sends no receipt
  assert.equal(await runtime.send(textBubble('answer')), true)
  assert.equal(client.sends[0]?.chatId, 'user-1')
  assert.equal(client.sends[0]?.body.chat_type, 1)
  assert.equal(client.sends[0]?.body.msgtype, 'markdown')
  assert.equal(contentOf(client.sends[0] as SendCall), 'answer')
})

test('runtime: a group message reaches input without the bot mention', async (t) => {
  const { runtime, client, core } = await startRuntime(t)
  pushMessage(client, groupFrame())
  await until(() => core.length === 1)
  assert.deepEqual(core, ['hello'])
  await runtime.send(textBubble('answer'))
  assert.equal(client.sends[0]?.chatId, 'chat-1')
  assert.equal(client.sends[0]?.body.chat_type, 2)
})

test('runtime: bot messages, non-user sources and messages without text or media are ignored', async (t) => {
  const { client, core, logger } = await startRuntime(t)
  pushMessage(client, singleFrame({ from: { userid: 'bot-1' } })) // the bot's own id
  pushMessage(client, singleFrame({ compat_info: { source: 'ai_assistant' } }))
  pushMessage(client, singleFrame({ msgtype: 'video', text: undefined, video: { url: TEST_IMAGE_URL, aeskey: TEST_KEY_B64 } }))
  pushMessage(client, singleFrame({ text: { content: ' \n ' } }))
  pushMessage(client, groupFrame({ text: { content: '@RobotA' } })) // only the mention
  pushMessage(client, { cmd: 'ping' })
  await settle()
  assert.deepEqual(core, [])
  assert.deepEqual(logger.entries, [])
})

test('runtime: a group message with only the mention but a quote is input as [] plus the quote, and pins', async (t) => {
  const { runtime, client, bubbles, quotes } = await startRuntime(t)
  pushMessage(client, groupFrame({ msgid: 'g-q', text: { content: '@RobotA' }, quote: { msgtype: 'text', text: { content: 'q' } } }))
  await until(() => bubbles.length === 1)
  assert.deepEqual(bubbles, [[]])
  assert.deepEqual(quotes, ['q'])
  assert.equal(await runtime.send(textBubble('answer')), true, 'the quoted message alone pins the window')
})

test('runtime: a mixed message delivers its text items once, joined with newlines', async (t) => {
  const { client, core } = await startRuntime(t)
  pushMessage(client, mixedFrame([textItem('first'), textItem('second'), { msgtype: 'text' }]))
  await until(() => core.length === 1)
  assert.deepEqual(core, ['first\nsecond'])
})

test('runtime: a sender outside allowedUsers is ignored and named in a warning', async (t) => {
  const { client, core, logger } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  pushMessage(client, singleFrame({ from: { userid: 'user-2' } }))
  await settle()
  assert.deepEqual(core, [])
  assert.match(warnMessages(logger).join('\n'), /user-2/)
})

test('runtime: one bubble is one input, in arrival order; a frame pushed twice is handled once', async (t) => {
  const { client, core, quotes } = await startRuntime(t)
  pushMessage(client, singleFrame({ msgid: 'm-1', quote: { msgtype: 'text', text: { content: 'quoted\nlines' } }, text: { content: 'first\nmessage' } }))
  pushMessage(client, singleFrame({ msgid: 'm-2', text: { content: 'second' } }))
  pushMessage(client, singleFrame({ msgid: 'm-3', text: { content: 'third' } }))
  pushMessage(client, singleFrame({ msgid: 'm-2', text: { content: 'second' } }))
  pushMessage(client, singleFrame({ msgid: 'm-2', text: { content: 'changed' } }))
  await until(() => core.length >= 3)
  assert.deepEqual(core, ['first\nmessage', 'second', 'third'])
  assert.deepEqual(quotes, ['quoted\nlines', '', '']) // 引用是独立气泡，不加 > ；没有引用时是 []
})

test('runtime: input throwing or rejecting is logged, not propagated', async (t) => {
  const logger = makeLogger()
  const client = createFakeClient()
  const runtime = createRuntime({
    config: { botId: 'bot-1', secret: 's', allowedUsers: [], botName: null, wsUrl: null },
    logger,
    input: (bubble) => (bubbleToText(bubble) === 'boom' ? Promise.reject(new Error('late')) : (() => { throw new Error('sync') })()),
    stage: async () => '',
    createClient: async () => client,
  })
  await runtime.start()
  t.after(() => runtime.stop())
  pushMessage(client, singleFrame({ msgid: 'a', text: { content: 'boom' } }))
  pushMessage(client, singleFrame({ msgid: 'b', text: { content: 'x' } }))
  const logged = (): boolean => warnMessages(logger).filter((message) => /核心 input/.test(message)).length === 2
  await until(logged)
})

test('runtime: user-typed "> " lines are not stripped', async (t) => {
  const { client, core } = await startRuntime(t)
  pushMessage(client, singleFrame({ text: { content: '> mine\nbody' } }))
  await until(() => core.length === 1)
  assert.deepEqual(core, ['> mine\nbody'])
})

test('runtime: messages from other chats are dropped once the window is pinned', async (t) => {
  const { runtime, client, core } = await startRuntime(t)
  pushMessage(client, singleFrame())
  await until(() => core.length === 1)
  pushMessage(client, singleFrame({ msgid: 'm-2', from: { userid: 'user-2' }, text: { content: 'other dm' } }))
  pushMessage(client, groupFrame({ msgid: 'g-2', text: { content: '@RobotA other group' } }))
  await settle()
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send(textBubble('answer')), true)
  assert.deepEqual(client.sends.map((call) => call.chatId), ['user-1'])
})

test('runtime: /set-window-here re-pins from any chat, answers with a receipt and keeps input out of it', async (t) => {
  const { runtime, client, core, logger } = await startRuntime(t)
  pushMessage(client, singleFrame())
  await runtime.send(textBubble('first answer'))

  pushMessage(client, groupFrame({ msgid: 'cmd-1', text: { content: '@RobotA /set-window-here' } }))
  await until(() => client.sends.length === 2)
  assert.deepEqual(core, ['hello'])
  assert.equal(client.sends.length, 2)
  const receipt = client.sends[1] as SendCall
  assert.equal(receipt.chatId, 'chat-1')
  assert.equal(receipt.body.chat_type, 2)
  assert.equal(contentOf(receipt), '[窗口] 已固定在此处。')
  assert.match(infoMessages(logger).join('\n'), /窗口已由命令固定/)

  assert.equal(await runtime.send(textBubble('second answer')), true)
  assert.equal(client.sends[2]?.chatId, 'chat-1')
  // Later input from the old window is now ignored.
  pushMessage(client, singleFrame({ msgid: 'm-9', text: { content: 'old window' } }))
  await settle()
  assert.deepEqual(core, ['hello'])

  // Repeating the command in the same window pins again and sends the receipt again.
  pushMessage(client, groupFrame({ msgid: 'cmd-2', text: { content: '@RobotA /set-window-here' } }))
  await until(() => client.sends.length === 4)
  assert.equal(contentOf(client.sends[3] as SendCall), '[窗口] 已固定在此处。')
})

test('runtime: a quoted /set-window-here is still the command', async (t) => {
  const { client, core } = await startRuntime(t)
  pushMessage(client, singleFrame({ msgid: 'cmd-1', quote: { msgtype: 'text', text: { content: 'put it here' } }, text: { content: '/set-window-here' } }))
  await until(() => client.sends.length === 1)
  assert.deepEqual(core, [])
  assert.equal(contentOf(client.sends[0] as SendCall), '[窗口] 已固定在此处。')
})

test('runtime: /set-window-here with anything else in the body is plain input', async (t) => {
  const { client, core } = await startRuntime(t)
  for (const [index, content] of ['/set-window-here now', '/set-window-here\nnow', 'now /set-window-here', '/SET-WINDOW-HERE'].entries()) {
    pushMessage(client, singleFrame({ msgid: `m-${index}`, text: { content } }))
  }
  await until(() => core.length === 4)
  assert.deepEqual(core, ['/set-window-here now', '/set-window-here\nnow', 'now /set-window-here', '/SET-WINDOW-HERE'])
  assert.equal(client.sends.length, 0)
})

test('runtime: a command from a sender outside allowedUsers is ignored and leaves the window alone', async (t) => {
  const { runtime, client } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  pushMessage(client, groupFrame({ msgid: 'cmd-1', from: { userid: 'user-2' }, text: { content: '@RobotA /set-window-here' } }))
  await settle()
  assert.equal(client.sends.length, 0)
  assert.equal(await runtime.send(textBubble('answer')), false) // nothing is pinned yet
  pushMessage(client, singleFrame({ msgid: 'm-1' }))
  await runtime.send(textBubble('answer'))
  assert.deepEqual(client.sends.map((call) => call.chatId), ['user-1'])
})

test('runtime: a failed receipt is logged and does not undo the pin', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, { client: { respond: refusesWith(846607, 'hit limit') } })
  pushMessage(client, singleFrame())
  pushMessage(client, groupFrame({ msgid: 'cmd-1', text: { content: '@RobotA /set-window-here' } }))
  await until(() => client.sends.length === 1 && warnMessages(logger).length > 0)
  assert.equal(client.sends.length, 1)
  assert.match(warnMessages(logger).join('\n'), /errcode 846607/)

  // The pin moved to the group even though the receipt was refused.
  assert.equal(await runtime.send(textBubble('answer')), false) // this fake refuses everything; the target is what matters
  assert.equal(client.sends[1]?.chatId, 'chat-1')
})

test('runtime: a receipt still in flight is abandoned by stop', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, { client: { respond: never } })
  pushMessage(client, groupFrame({ msgid: 'cmd-1', text: { content: '@RobotA /set-window-here' } }))
  await until(() => client.sends.length === 1)
  await runtime.stop()
  assert.deepEqual(warnMessages(logger), [])
})

test('runtime: an in-flight send keeps its target when the window is re-pinned', async (t) => {
  const first = deferred()
  const { runtime, client } = await startRuntime(t, {
    client: { respond: (_call, index) => (index === 1 ? first.promise : ackFrame()) },
  })
  pushMessage(client, singleFrame())
  const long = `${'a'.repeat(MAX_CHUNK_BYTES)}\n${'b'.repeat(10)}`
  const sending = runtime.send(textBubble(long))
  await until(() => client.sends.length === 1)
  assert.equal(client.sends.length, 1) // the first chunk is waiting for its ack

  pushMessage(client, groupFrame({ msgid: 'cmd-1', text: { content: '@RobotA /set-window-here' } }))
  await until(() => client.sends.length === 2)
  assert.equal(client.sends[1]?.chatId, 'chat-1') // the receipt goes to the new window

  first.resolve()
  assert.equal(await sending, true)
  assert.deepEqual(client.sends.map((call) => call.chatId), ['user-1', 'chat-1', 'user-1'])
})

test('runtime: sends go out in call order as markdown with the chat type set', async (t) => {
  const { runtime, client } = await startRuntime(t)
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send(textBubble('one')), true)
  assert.equal(await runtime.send(textBubble('two')), true)
  assert.deepEqual(
    client.sends.map((call) => [call.chatId, call.body.chat_type, call.body.msgtype, contentOf(call)]),
    [['user-1', 1, 'markdown', 'one'], ['user-1', 1, 'markdown', 'two']],
  )
})

test('runtime: a long message is segmented losslessly within the byte limit', async (t) => {
  const { runtime, client } = await startRuntime(t)
  pushMessage(client, singleFrame())
  const line = `${'中文'.repeat(50)}😀${'x'.repeat(40)}` // 300 + 4 + 40 bytes per line
  const text = `${Array.from({ length: 120 }, (_, index) => `${index} ${line}`).join('\n')}\nfooter line`
  assert.equal(await runtime.send(textBubble(text)), true)
  const chunks = client.sends.map(contentOf)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) assert.ok(utf8ByteLength(chunk) <= MAX_CHUNK_BYTES, `chunk of ${utf8ByteLength(chunk)} bytes`)
  assert.equal(chunks.at(-1)?.endsWith('\nfooter line'), true)
  assert.equal(chunks.slice(0, -1).some((chunk) => chunk.includes('footer line')), false)
})

test('runtime: an empty bubble or blank text sends nothing and counts as delivered', async (t) => {
  const { runtime, client } = await startRuntime(t)
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send([]), true)
  assert.equal(await runtime.send(textBubble('')), true)
  assert.equal(await runtime.send(textBubble('   \n')), true)
  assert.equal(client.sends.length, 0)
})

test('runtime: send without an output point, before start and after stop returns false', async (t) => {
  const started = await startRuntime(t)
  assert.equal(await started.runtime.send(textBubble('nobody home')), false) // started, nothing pinned yet
  assert.equal(started.client.sends.length, 0)

  const logger = makeLogger()
  const client = createFakeClient()
  const runtime = createRuntime({
    config: { botId: 'bot-1', secret: 's', allowedUsers: [], botName: null, wsUrl: null },
    logger,
    input: () => {},
    stage: async () => '',
    createClient: async () => client,
  })
  assert.equal(await runtime.send(textBubble('not started')), false)
  await runtime.start()
  pushMessage(client, singleFrame())
  await runtime.stop()
  assert.equal(await runtime.send(textBubble('stopped')), false)
  assert.deepEqual(client.sends, [])
})

test('runtime: a refused or failed platform send returns false and is logged with the error code', async (t) => {
  const refused = await startRuntime(t, { client: { respond: refusesWith(846607, '发送消息命中限制') } })
  pushMessage(refused.client, singleFrame())
  assert.equal(await refused.runtime.send(textBubble('x')), false)
  assert.match(warnMessages(refused.logger).join('\n'), /发送失败：平台拒绝（errcode 846607：发送消息命中限制）/)

  const broken = await startRuntime(t, { client: { respond: () => { throw new Error('WebSocket not connected, unable to send data') } } })
  pushMessage(broken.client, singleFrame())
  assert.equal(await broken.runtime.send(textBubble('x')), false)
  assert.match(warnMessages(broken.logger).join('\n'), /发送失败：WebSocket not connected/)
})

test('runtime: a send that never gets an ack ends at the deadline', async (t) => {
  const { runtime, client, clock } = await startRuntime(t, { client: { respond: never } })
  pushMessage(client, singleFrame())
  const pending = runtime.send(textBubble('x'))
  let settled = false
  void pending.then(() => {
    settled = true
  })
  await clock.advance(SEND_DEADLINE_MS - 1)
  assert.equal(settled, false)
  await clock.advance(1)
  assert.equal(await pending, false)
})

test('runtime: a finished send leaves no deadline timer behind', async (t) => {
  const { runtime, client, clock } = await startRuntime(t)
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send(textBubble('x')), true)
  assert.equal(clock.pending(), 0)
})

test('runtime: the per-minute budget gives up once it is full', async (t) => {
  const { runtime, client, clock, logger } = await startRuntime(t)
  pushMessage(client, singleFrame())
  for (let index = 0; index < SENDS_PER_MINUTE; index += 1) assert.equal(await runtime.send(textBubble(`m${index}`)), true)
  assert.equal(client.sends.length, SENDS_PER_MINUTE)
  assert.equal(await runtime.send(textBubble('one too many')), false)
  assert.equal(client.sends.length, SENDS_PER_MINUTE) // nothing was sent, nothing was waited for
  assert.equal(clock.pending(), 0)
  assert.match(warnMessages(logger).join('\n'), /发送预算已满（该会话最近 60 秒已尝试发送 25 条，最近 1 小时 25 条）/)
})

test('runtime: the budget waits for room when the wait fits before the deadline', async (t) => {
  const { runtime, client, clock } = await startRuntime(t)
  pushMessage(client, singleFrame())
  for (let index = 0; index < SENDS_PER_MINUTE; index += 1) await runtime.send(textBubble(`m${index}`))
  await clock.advance(10_000)
  let done = false
  const waiting = runtime.send(textBubble('later')).then((ok) => {
    done = true
    return ok
  })
  await settle()
  assert.equal(done, false)
  assert.equal(clock.pending(), 2) // the budget wait and this send's own deadline timer
  await clock.advance(49_000)
  assert.equal(done, false)
  await clock.advance(1_000)
  assert.equal(await waiting, true)
  assert.equal(client.sends.length, SENDS_PER_MINUTE + 1)
  assert.equal(clock.pending(), 0)
})

test('runtime: failed attempts count against the budget', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, { client: { respond: refusesWith(846607) } })
  pushMessage(client, singleFrame())
  for (let index = 0; index < SENDS_PER_MINUTE; index += 1) assert.equal(await runtime.send(textBubble(`m${index}`)), false)
  assert.equal(client.sends.length, SENDS_PER_MINUTE)
  assert.equal(await runtime.send(textBubble('one too many')), false)
  assert.equal(client.sends.length, SENDS_PER_MINUTE)
  assert.equal(warnMessages(logger).filter((message) => /发送预算已满/.test(message)).length, 1)
})

test('runtime: the per-hour budget gives up once it is full', async (t) => {
  const { runtime, client, clock, logger } = await startRuntime(t)
  pushMessage(client, singleFrame())
  for (let round = 0; round < 36; round += 1) {
    for (let index = 0; index < SENDS_PER_MINUTE; index += 1) await runtime.send(textBubble(`r${round}-${index}`))
    await clock.advance(60_000)
  }
  assert.equal(client.sends.length, 900)
  assert.equal(await runtime.send(textBubble('one too many')), false)
  assert.equal(client.sends.length, 900)
  assert.equal(clock.pending(), 0)
  assert.match(warnMessages(logger).join('\n'), /发送预算已满（该会话最近 60 秒已尝试发送 0 条，最近 1 小时 900 条）/)
})

test('runtime: stop ends an in-flight send with false and silences input afterwards', async (t) => {
  const { runtime, client, core, logger } = await startRuntime(t, { client: { respond: never } })
  pushMessage(client, singleFrame())
  await until(() => core.length === 1)
  const pending = runtime.send(textBubble('x'))
  await runtime.stop()
  assert.equal(await pending, false)
  pushMessage(client, singleFrame({ msgid: 'm-2', text: { content: 'late' } }))
  await settle()
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send(textBubble('late')), false)
  assert.equal(client.state.disconnectCalls, 1)
  await runtime.stop() // idempotent
  assert.equal(client.state.disconnectCalls, 1)
  assert.deepEqual(warnMessages(logger), [])
})

test('runtime: send never calls input', async (t) => {
  let inSend = false
  const calls: string[] = []
  const core: string[] = []
  const { runtime, client } = await startRuntime(t, {
    input: (bubble) => {
      if (inSend) calls.push(bubbleToText(bubble))
      core.push(bubbleToText(bubble))
    },
  })
  pushMessage(client, singleFrame())
  await until(() => core.length === 1)
  inSend = true
  await runtime.send(textBubble('a'))
  await runtime.send([{ type: 'image', path: SELF }])
  await runtime.send(textBubble(`${'x'.repeat(MAX_CHUNK_BYTES + 10)}`))
  inSend = false
  assert.deepEqual(calls, [])
  assert.deepEqual(core, ['hello'])
})

test('runtime: SDK events are logged as designed', async (t) => {
  const { client, logger, createClientCalls } = await startRuntime(t)
  assert.equal(client.state.connectCalls, 1)
  assert.equal(createClientCalls.length, 1)

  emit(client, 'authenticated')
  emit(client, 'reconnecting', 3)
  // A failed auth attempt is followed by the SDK's own retry: that `reconnecting` is not a network drop.
  emit(client, 'error', new Error('Authentication failed: invalid secret (code: 846601)'))
  emit(client, 'reconnecting', 1)
  emit(client, 'error', new Error('WebSocket error: ECONNRESET'))
  emit(client, 'error', Object.assign(new Error('Max auth failure attempts exceeded (5)'), { code: 'WS_AUTH_FAILURE_EXHAUSTED' }))
  emit(client, 'event.disconnected_event')
  assert.throws(() => emit(client, 'disconnected' as never), /no handler/) // deliberately not subscribed

  assert.deepEqual(infoMessages(logger), ['[dsh-imi:backend:wecom] 已连接并通过认证'])
  assert.deepEqual(warnMessages(logger), [
    '[dsh-imi:backend:wecom] 连接断开，SDK 正在重连（第 3 次）',
    '[dsh-imi:backend:wecom] SDK 报错：Authentication failed: invalid secret (code: 846601)',
    '[dsh-imi:backend:wecom] SDK 报错：WebSocket error: ECONNRESET',
    '[dsh-imi:backend:wecom] 认证连续失败，SDK 已停止重连。请检查 Bot ID、Secret，以及机器人是否以“长连接”方式接入，然后重启 dsh',
    '[dsh-imi:backend:wecom] 被另一个连接挤下线：同一组 Bot ID / Secret 只能运行一个进程。请确认没有第二个进程使用这组凭据，然后重启 dsh',
  ])
})

test('runtime: start returns before authentication and cannot run twice', async (t) => {
  const { runtime, client, logger } = await startRuntime(t)
  assert.ok(client.handlers.has('authenticated')) // subscribed, but nothing has fired yet
  assert.equal(client.state.connectCalls, 1)
  assert.deepEqual(logger.entries, [])
  await assert.rejects(runtime.start(), /runtime already started/)
})

// ---- inbound media (design §11.4, §11.5) ----

const IMAGE_PLAIN = Buffer.from('8950 4e47 0d0a 1a0a not really a png but the core sniffs'.replace(/ /g, ''), 'latin1')
const FILE_PLAIN = Buffer.from('%PDF-1.7 plain bytes of a file, longer than one block to exercise the stream.'.repeat(3))

test('runtime: a single-chat image is downloaded, decrypted and handed over as bytes; the window is pinned', async (t) => {
  const { runtime, client, bubbles, fetchCalls, logger } = await startRuntime(t, {
    downloads: { [TEST_IMAGE_URL]: encryptCbc(IMAGE_PLAIN, TEST_KEY) },
  })
  pushMessage(client, imageFrame())
  await until(() => bubbles.length === 1)
  assert.equal(bubbles[0]?.length, 1)
  const part = bubbles[0]?.[0]
  assert.equal(part?.type, 'image')
  assert.ok(Buffer.from((part as { data: Uint8Array }).data).equals(IMAGE_PLAIN))
  assert.equal('mediaType' in (part as object), false) // the core sniffs the format
  assert.equal('name' in (part as object), false) // no Content-Disposition → no name
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0]?.url, TEST_IMAGE_URL)
  assert.equal(fetchCalls[0]?.init?.method, 'GET')
  assert.equal(fetchCalls[0]?.init?.headers, undefined) // the URL is presigned: no credentials go along
  assert.equal(fetchCalls[0]?.init?.redirect, 'follow')
  assert.equal(await runtime.send(textBubble('seen')), true)
  assert.equal(client.sends[0]?.chatId, 'user-1') // a pure image pins the window
  assert.deepEqual(warnMessages(logger), [])
})

test('runtime: an image with a Content-Disposition carries its name', async (t) => {
  const { client, bubbles } = await startRuntime(t, {
    downloads: { [TEST_IMAGE_URL]: chunkedResponse(encryptCbc(IMAGE_PLAIN, TEST_KEY), { 'content-disposition': 'attachment; filename="shot.png"' }) },
  })
  pushMessage(client, imageFrame())
  await until(() => bubbles.length === 1)
  assert.deepEqual(Object.keys(bubbles[0]?.[0] as object).sort(), ['data', 'name', 'type'])
  assert.equal((bubbles[0]?.[0] as { name: string }).name, 'shot.png')
})

test('runtime: a single-chat file is decrypted as a stream into stage, named from Content-Disposition, and input waits for it', async (t) => {
  const gate = deferred()
  let staged = false
  const { client, bubbles } = await startRuntime(t, {
    downloads: { [TEST_FILE_URL]: chunkedResponse(encryptCbc(FILE_PLAIN, TEST_KEY), PDF_HEADERS) },
    stage: async (name, data) => {
      for await (const _chunk of data) void _chunk
      staged = true
      await gate.promise
      return '/late/x.pdf'
    },
  })
  pushMessage(client, fileFrame())
  await waitFor(() => staged)
  assert.deepEqual(bubbles, []) // the download is done, stage is not: input has not been called
  gate.resolve()
  await until(() => bubbles.length === 1)
  assert.equal(staged, true)
  assert.deepEqual(bubbles[0], [{ type: 'file', path: '/late/x.pdf', name: 'x.pdf' }])
})

test('runtime: a file arrives in stage as a multi-chunk stream that concatenates to the plaintext', async (t) => {
  const { client, bubbles, stageCalls, fetchCalls } = await startRuntime(t, {
    downloads: { [TEST_FILE_URL]: encryptCbc(FILE_PLAIN, TEST_KEY) },
  })
  pushMessage(client, fileFrame())
  await until(() => bubbles.length === 1)
  const call = stageCalls[0]
  assert.equal(call?.name, 'file')
  assert.ok((call?.chunks.length ?? 0) >= 2, 'the fake serves two chunks and the stream is passed through')
  assert.deepEqual(Buffer.concat(call?.chunks.map((chunk) => Buffer.from(chunk)) ?? []), FILE_PLAIN)
  assert.deepEqual(bubbles[0], [{ type: 'file', path: '/fake/inbound/1-file', name: 'file' }])
  assert.equal(fetchCalls[0]?.url, TEST_FILE_URL)
})

test('runtime: mixed text and images become [text, image, images...]; group mixed has the mention stripped', async (t) => {
  const { client, bubbles } = await startRuntime(t, {
    downloads: { [TEST_IMAGE_URL]: encryptCbc(IMAGE_PLAIN, TEST_KEY), 'https://cos.example.com/two?sign=q': encryptCbc(FILE_PLAIN, TEST_KEY) },
  })
  pushMessage(client, mixedFrame([textItem('看这个'), imageItem()]))
  pushMessage(client, mixedFrame([imageItem(), imageItem('https://cos.example.com/two?sign=q')], { msgid: 'b' }))
  await until(() => bubbles.length === 2)
  assert.deepEqual(bubbles[0]?.map((part) => part.type), ['text', 'image'])
  assert.equal((bubbles[0]?.[0] as { text: string }).text, '看这个')
  assert.deepEqual(bubbles[1]?.map((part) => part.type), ['image', 'image'])
})

test('runtime: a group mixed message with an image is input with the mention stripped', async (t) => {
  const { client, bubbles } = await startRuntime(t, { downloads: { [TEST_IMAGE_URL]: encryptCbc(IMAGE_PLAIN, TEST_KEY) } })
  pushMessage(client, groupFrame({ msgid: 'g-1', msgtype: 'mixed', text: undefined, mixed: { msg_item: [textItem('@RobotA 看图'), imageItem()] } }))
  pushMessage(client, groupFrame({ msgid: 'g-2', msgtype: 'mixed', text: undefined, mixed: { msg_item: [imageItem()] } }))
  await until(() => bubbles.length === 2)
  assert.deepEqual(bubbles[0]?.map((part) => part.type), ['text', 'image'])
  assert.equal((bubbles[0]?.[0] as { text: string }).text, '看图')
  assert.deepEqual(bubbles[1]?.map((part) => part.type), ['image']) // only the image: still input, the text is empty
})

test('runtime: a voice message delivers its transcript as text; a video message is ignored without downloads', async (t) => {
  const { client, core, fetchCalls, logger } = await startRuntime(t)
  pushMessage(client, voiceFrame('帮我看看这个'))
  await until(() => core.length === 1)
  assert.deepEqual(core, ['帮我看看这个'])
  pushMessage(client, singleFrame({ msgid: 'v-1', msgtype: 'video', text: undefined, video: { url: TEST_IMAGE_URL, aeskey: TEST_KEY_B64 } }))
  await settle()
  assert.deepEqual(core, ['帮我看看这个'])
  assert.deepEqual(fetchCalls, [])
  assert.deepEqual(logger.entries.filter((entry) => entry.level === 'warn'), [])
})

test('runtime: media without an https URL or a usable aeskey is a placeholder and never fetched', async (t) => {
  const { client, bubbles, fetchCalls, logger } = await startRuntime(t)
  pushMessage(client, imageFrame({ url: 'http://cos.example.com/plain', aeskey: TEST_KEY_B64 }, { msgid: 'a' }))
  pushMessage(client, imageFrame({ url: TEST_IMAGE_URL, aeskey: 'too-short' }, { msgid: 'b' }))
  pushMessage(client, fileFrame({ aeskey: TEST_KEY_B64 }, { msgid: 'c' }))
  await until(() => bubbles.length === 3)
  assert.deepEqual(bubbles, [[{ type: 'text', text: '[图片: 平台不支持下载]' }], [{ type: 'text', text: '[图片: 平台不支持下载]' }], [{ type: 'text', text: '[文件: 平台不支持下载]' }]])
  assert.deepEqual(fetchCalls, [])
  assert.equal(warnMessages(logger).length, 3)
  assert.match(warnMessages(logger)[0] ?? '', /没有 https|no https download URL/)
})

test('runtime: failed downloads become placeholders merged with the text; other media in the same message still arrive', async (t) => {
  let stageAttempts = 0
  const { client, bubbles, logger } = await startRuntime(t, {
    downloads: {
      [TEST_FILE_URL]: chunkedResponse(new Uint8Array(0), {}, 500),
      'https://cos.example.com/throws?sign=q': new Error('ECONNRESET'),
      'https://cos.example.com/garbage?sign=q': (() => {
        const tampered = encryptCbc(FILE_PLAIN, TEST_KEY)
        tampered[tampered.length - 17] ^= 0xff // CBC: the last padding byte becomes invalid
        return tampered
      })(),
      'https://cos.example.com/stagefails?sign=q': encryptCbc(FILE_PLAIN, TEST_KEY),
      'https://cos.example.com/good?sign=q': encryptCbc(IMAGE_PLAIN, TEST_KEY),
    },
    stage: async () => {
      stageAttempts += 1
      throw new Error('disk full')
    },
  })
  pushMessage(client, fileFrame({ url: TEST_FILE_URL, aeskey: TEST_KEY_B64 }, { msgid: 'a', quote: { msgtype: 'text', text: { content: 'see attached' } } }))
  pushMessage(client, mixedFrame([textItem('看这个'), imageItem('https://cos.example.com/throws?sign=q')], { msgid: 'b' }))
  pushMessage(client, mixedFrame([imageItem('https://cos.example.com/garbage?sign=q'), imageItem('https://cos.example.com/good?sign=q')], { msgid: 'c' }))
  pushMessage(client, fileFrame({ url: 'https://cos.example.com/stagefails?sign=q', aeskey: TEST_KEY_B64 }, { msgid: 'd' }))
  await until(() => bubbles.length === 4)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: '[文件: 平台不支持下载]' }])
  assert.deepEqual(bubbles[1], [{ type: 'text', text: '看这个\n[图片: 平台不支持下载]' }])
  assert.deepEqual(bubbles[2]?.map((part) => part.type), ['text', 'image'])
  assert.deepEqual(bubbles[3], [{ type: 'text', text: '[文件: 平台不支持下载]' }])
  assert.equal(stageAttempts, 1)
  const warns = warnMessages(logger).join('\n')
  assert.match(warns, /HTTP 500/)
  assert.match(warns, /ECONNRESET/)
  assert.match(warns, /padding/)
  assert.match(warns, /disk full/)
})

test('runtime: a pure image that cannot be downloaded is still input and still pins the window', async (t) => {
  const { runtime, client, bubbles } = await startRuntime(t, { downloads: { [TEST_IMAGE_URL]: new Error('gone') } })
  pushMessage(client, imageFrame())
  await waitFor(() => bubbles.length === 1)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: '[图片: 平台不支持下载]' }])
  assert.equal(await runtime.send(textBubble('seen')), true)
  assert.equal(client.sends[0]?.chatId, 'user-1')
})

test('runtime: a download that hangs is cut off at downloadTimeoutMs and leaves a placeholder', async (t) => {
  const { client, bubbles, fetchCalls, logger } = await startRuntime(t, {
    fetch: async (_url, init) => hangingResponse(init),
    downloadTimeoutMs: 20,
  })
  pushMessage(client, imageFrame())
  await waitFor(() => bubbles.length === 1)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: '[图片: 平台不支持下载]' }])
  assert.equal((fetchCalls[0]?.init?.signal as AbortSignal).aborted, true)
  assert.match(warnMessages(logger).join('\n'), /download exceeded 20 ms/)
})

test('runtime: quoting an image hands the image over as the quote bubble', async (t) => {
  const { client, bubbles, quoteBubbles, fetchCalls } = await startRuntime(t, {
    downloads: { [QUOTE_IMAGE_URL]: encryptCbc(IMAGE_PLAIN, TEST_KEY), [TEST_FILE_URL]: encryptCbc(FILE_PLAIN, TEST_KEY), 'https://cos.example.com/bad?sign=q': new Error('gone') },
  })
  pushMessage(client, singleFrame({ msgid: 'a', text: { content: '这是什么' }, quote: { msgtype: 'image', image: { url: QUOTE_IMAGE_URL, aeskey: TEST_KEY_B64 } } }))
  pushMessage(client, singleFrame({ msgid: 'b', text: { content: '对比下' }, quote: { msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: '之前' } }, { msgtype: 'image', image: { url: QUOTE_IMAGE_URL, aeskey: TEST_KEY_B64 } }] } } }))
  pushMessage(client, singleFrame({ msgid: 'c', text: { content: '看看' }, quote: { msgtype: 'file', file: { url: 'https://cos.example.com/bad?sign=q', aeskey: TEST_KEY_B64 } } }))
  pushMessage(client, singleFrame({ msgid: 'd', text: { content: '文件' }, quote: { msgtype: 'file', file: { url: TEST_FILE_URL, aeskey: TEST_KEY_B64 } } }))
  await until(() => bubbles.length === 4)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: '这是什么' }])
  assert.deepEqual(quoteBubbles[0]?.map((part) => part.type), ['image'])
  assert.deepEqual(quoteBubbles[1]?.map((part) => part.type), ['text', 'image'])
  assert.equal((quoteBubbles[1]?.[0] as { text: string }).text, '之前')
  assert.deepEqual(quoteBubbles[2], [{ type: 'text', text: '[文件: 平台不支持下载]' }])
  assert.deepEqual(quoteBubbles[3]?.map((part) => part.type), ['file'])
  assert.deepEqual(fetchCalls.map((call) => call.url), [QUOTE_IMAGE_URL, QUOTE_IMAGE_URL, 'https://cos.example.com/bad?sign=q', TEST_FILE_URL]) // body media first, then the quote's
})

test('runtime: body media download before the quote media', async (t) => {
  const { client, bubbles, quoteBubbles, fetchCalls } = await startRuntime(t, {
    downloads: { [TEST_IMAGE_URL]: encryptCbc(IMAGE_PLAIN, TEST_KEY), [QUOTE_IMAGE_URL]: encryptCbc(IMAGE_PLAIN, TEST_KEY) },
  })
  pushMessage(client, singleFrame({ msgid: 'a', msgtype: 'image', image: { url: TEST_IMAGE_URL, aeskey: TEST_KEY_B64 }, quote: { msgtype: 'image', image: { url: QUOTE_IMAGE_URL, aeskey: TEST_KEY_B64 } } }))
  await until(() => bubbles.length === 1)
  assert.deepEqual(bubbles[0]?.map((part) => part.type), ['image'])
  assert.deepEqual(quoteBubbles[0]?.map((part) => part.type), ['image'])
  assert.deepEqual(fetchCalls.map((call) => call.url), [TEST_IMAGE_URL, QUOTE_IMAGE_URL])
})

test('runtime: a message with media and text keeps both in one bubble in that order', async (t) => {
  const { client, bubbles } = await startRuntime(t, { downloads: { [TEST_IMAGE_URL]: encryptCbc(IMAGE_PLAIN, TEST_KEY) } })
  pushMessage(client, singleFrame({ msgid: 'a', msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: '第一段' } }, { msgtype: 'image', image: { url: TEST_IMAGE_URL, aeskey: TEST_KEY_B64 } }, { msgtype: 'text', text: { content: '第二段' } }] } }))
  await until(() => bubbles.length === 1)
  assert.deepEqual(bubbles[0]?.map((part) => part.type), ['text', 'image'])
  assert.equal((bubbles[0]?.[0] as { text: string }).text, '第一段\n第二段')
})

test('runtime: downloads happen in arrival order and hold back later input', async (t) => {
  const gate = deferred()
  const { client, bubbles, core, fetchCalls } = await startRuntime(t, {
    fetch: async (url) => {
      if (url === TEST_FILE_URL) await gate.promise
      return chunkedResponse(encryptCbc(FILE_PLAIN, TEST_KEY), PDF_HEADERS)
    },
  })
  pushMessage(client, fileFrame(undefined, { msgid: 'a' }))
  pushMessage(client, singleFrame({ msgid: 'b', text: { content: 'second' } }))
  pushMessage(client, singleFrame({ msgid: 'c', text: { content: 'third' } }))
  await settle(20)
  assert.deepEqual(core, []) // the first message's download holds the chain
  assert.equal(fetchCalls.length, 1)
  gate.resolve()
  await until(() => core.length === 3)
  assert.deepEqual(bubbles[0], [{ type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }])
  assert.deepEqual(core.slice(1), ['second', 'third'])
})

test('runtime: nothing is downloaded for messages the filters reject', async (t) => {
  const { client, fetchCalls, stageCalls } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  pushMessage(client, imageFrame(undefined, { msgid: 'a', from: { userid: 'bot-1' } })) // the bot itself
  pushMessage(client, imageFrame(undefined, { msgid: 'b', from: { userid: 'user-2' } })) // not allowed
  pushMessage(client, groupFrame({ msgid: 'c', msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: '@RobotA /set-window-here' } }, imageItem()] } })) // the command: its media is never fetched
  await settle()
  assert.deepEqual(fetchCalls, [])
  assert.deepEqual(stageCalls, [])
  pushMessage(client, singleFrame({ msgid: 'd' })) // pins user-1
  await settle()
  pushMessage(client, imageFrame(undefined, { msgid: 'e', from: { userid: 'user-9' } })) // another chat: ignored once pinned
  await settle()
  assert.deepEqual(fetchCalls, [])
  assert.deepEqual(stageCalls, [])
})

test('runtime: stop aborts the download in flight, passes nothing on and logs nothing', async (t) => {
  const { runtime, client, bubbles, fetchCalls, logger } = await startRuntime(t, {
    fetch: async (_url, init) => hangingResponse(init),
    downloadTimeoutMs: 60_000,
  })
  pushMessage(client, fileFrame())
  await until(() => fetchCalls.length === 1)
  await runtime.stop()
  await settle(20)
  assert.equal((fetchCalls[0]?.init?.signal as AbortSignal).aborted, true)
  assert.deepEqual(bubbles, [])
  assert.deepEqual(warnMessages(logger), [])
})

// ---- outbound media (design §11.6) ----

test('runtime: a bubble with text, an image, text and a file goes out as four messages in order', async (t) => {
  const { runtime, client, uploads } = await startRuntime(t)
  pushMessage(client, singleFrame())
  const bubble = [
    { type: 'text' as const, text: 'before' },
    { type: 'image' as const, path: SELF, name: 'shot.png' },
    { type: 'text' as const, text: 'after' },
    { type: 'file' as const, path: SELF },
  ]
  assert.equal(await runtime.send(bubble), true)
  assert.deepEqual(client.sends.map((call) => call.body.msgtype), ['markdown', 'image', 'markdown', 'file'])
  assert.deepEqual(client.sends.map((call) => (call.body.msgtype === 'markdown' ? contentOf(call) : mediaIdOf(call))), ['before', 'media-fake', 'after', 'media-fake'])
  assert.deepEqual(client.sends[1]?.body, { chat_type: 1, msgtype: 'image', image: { media_id: 'media-fake' } })
  assert.deepEqual(client.sends[3]?.body, { chat_type: 1, msgtype: 'file', file: { media_id: 'media-fake' } })
  assert.equal(client.sends[1]?.chatId, 'user-1')
  assert.deepEqual(uploads.map((call) => [call.type, call.filename]), [['image', 'shot.png'], ['file', 'runtime.test.ts']]) // name, else basename
  assert.ok(uploads.every((call) => call.bytes instanceof Buffer))
  assert.ok((uploads[0]?.bytes as Buffer).equals(await readFile(SELF)))
})

test('runtime: media to a group carries chat_type 2', async (t) => {
  const { runtime, client } = await startRuntime(t)
  pushMessage(client, groupFrame())
  assert.equal(await runtime.send([{ type: 'file', path: SELF }]), true)
  assert.equal(client.sends[0]?.chatId, 'chat-1')
  assert.equal(client.sends[0]?.body.chat_type, 2)
})

test('runtime: a refused upload becomes a placeholder in place and the send still succeeds', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, {
    client: { uploadRespond: () => { throw { headers: { req_id: 'r' }, errcode: 846613, errmsg: 'upload rejected' } } },
  })
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send([{ type: 'text', text: 'look' }, { type: 'image', path: SELF }, { type: 'text', text: 'end' }]), true)
  assert.deepEqual(client.sends.map((call) => [call.body.msgtype, contentOf(call)]), [['markdown', 'look'], ['markdown', '[图片 未发送]'], ['markdown', 'end']])
  assert.equal(client.uploads.length, 1)
  assert.match(warnMessages(logger).join('\n'), /发送 image .* 失败：平台拒绝（errcode 846613：upload rejected）；改发占位/)
})

test('runtime: an upload that fails with an Error or returns no media_id becomes a placeholder', async (t) => {
  const broken = await startRuntime(t, { client: { uploadRespond: () => { throw new Error('Chunk 2 upload failed after 3 attempts') } } })
  pushMessage(broken.client, singleFrame())
  assert.equal(await broken.runtime.send([{ type: 'file', path: SELF, name: 'a.bin' }]), true)
  assert.deepEqual(broken.client.sends.map(contentOf), ['[文件 a.bin 未发送]'])
  assert.match(warnMessages(broken.logger).join('\n'), /Chunk 2 upload failed/)

  const noId = await startRuntime(t, { client: { uploadRespond: () => ({ type: 'file' }) } })
  pushMessage(noId.client, singleFrame())
  assert.equal(await noId.runtime.send([{ type: 'file', path: SELF }]), true)
  assert.deepEqual(noId.client.sends.map(contentOf), ['[文件 runtime.test.ts 未发送]'])
  assert.match(warnMessages(noId.logger).join('\n'), /no media_id/)
})

test('runtime: a media message the platform refuses becomes a placeholder', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, {
    client: {
      respond: (call) => {
        if (call.body.msgtype !== 'markdown') throw { headers: { req_id: 'r' }, errcode: 846607, errmsg: 'hit limit' }
        return ackFrame()
      },
    },
  })
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send([{ type: 'image', path: SELF }]), true)
  assert.deepEqual(client.sends.map((call) => [call.body.msgtype, mediaIdOf(call) ?? contentOf(call)]), [['image', 'media-fake'], ['markdown', '[图片 未发送]']])
  assert.match(warnMessages(logger).join('\n'), /errcode 846607/)
})

test('runtime: a placeholder that cannot be sent fails the whole send', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, {
    client: {
      uploadRespond: () => {
        throw { headers: { req_id: 'r' }, errcode: 846613, errmsg: 'no' }
      },
      respond: refusesWith(846607, 'no'),
    },
  })
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send([{ type: 'image', path: SELF }]), false)
  assert.deepEqual(client.sends.map((call) => [call.body.msgtype, contentOf(call)]), [['markdown', '[图片 未发送]']])
  assert.equal(warnMessages(logger).length, 2) // the upload, then the placeholder text
})

test('runtime: an unreadable, too small or too large file is a placeholder without any request', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wecom-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tiny = join(dir, 'tiny.bin')
  await writeFile(tiny, 'abcd')
  const big = join(dir, 'big.png')
  const bigHandle = await open(big, 'w')
  await bigHandle.truncate(IMAGE_MAX_BYTES + 1)
  await bigHandle.close()
  const bigFile = join(dir, 'big.pdf')
  const bigFileHandle = await open(bigFile, 'w')
  await bigFileHandle.truncate(FILE_MAX_BYTES + 1)
  await bigFileHandle.close()
  const okFile = join(dir, 'ok.pdf')
  const okHandle = await open(okFile, 'w')
  await okHandle.truncate(FILE_MAX_BYTES) // exactly at the limit: uploaded
  await okHandle.close()

  const { runtime, client, uploads, logger } = await startRuntime(t)
  pushMessage(client, singleFrame())
  const bubble = [
    { type: 'image' as const, path: join(dir, 'missing.png') },
    { type: 'image' as const, path: tiny },
    { type: 'image' as const, path: big },
    { type: 'file' as const, path: bigFile },
    { type: 'file' as const, path: okFile },
  ]
  assert.equal(await runtime.send(bubble), true)
  assert.deepEqual(client.sends.map((call) => call.body.msgtype), ['markdown', 'markdown', 'markdown', 'markdown', 'file'])
  assert.deepEqual(client.sends.slice(0, 4).map(contentOf), ['[图片 未发送]', '[图片 未发送]', '[图片 未发送]', '[文件 big.pdf 未发送]'])
  assert.deepEqual(uploads.map((call) => call.filename), ['ok.pdf'])
  const warns = warnMessages(logger).join('\n')
  assert.match(warns, /ENOENT/)
  assert.match(warns, /at least 5/)
  assert.match(warns, /the whole-file limit is 10485760/)
  assert.match(warns, /the whole-file limit is 20971520/)
})

test('runtime: the deadline grows with the number of media parts', async (t) => {
  const { runtime, client, clock, logger } = await startRuntime(t, { client: { uploadRespond: never } })
  pushMessage(client, singleFrame())
  let done: boolean | undefined
  const sending = runtime.send([{ type: 'image', path: SELF }]).then((ok) => {
    done = ok
    return ok
  })
  await waitFor(() => client.uploads.length === 1)
  await clock.advance(SEND_DEADLINE_MS) // a text-only send would have given up here
  assert.equal(done, undefined)
  await clock.advance(UPLOAD_TIMEOUT_MS - SEND_DEADLINE_MS) // the upload cap ends it: placeholder, then done
  assert.equal(await sending, true)
  assert.deepEqual(client.sends.map(contentOf), ['[图片 未发送]'])
  assert.match(warnMessages(logger).join('\n'), /upload exceeded 120000 ms/)
  assert.equal(clock.pending(), 0)
})

test('runtime: a hanging upload is capped at uploadTimeoutMs, within the media budget', async (t) => {
  const { runtime, client, clock } = await startRuntime(t, { client: { uploadRespond: never }, uploadTimeoutMs: 5_000 })
  pushMessage(client, singleFrame())
  let done = false
  const sending = runtime.send([{ type: 'file', path: SELF }]).then((ok) => {
    done = true
    return ok
  })
  await waitFor(() => client.uploads.length === 1)
  await clock.advance(4_999)
  assert.equal(done, false)
  await clock.advance(1)
  assert.equal(await sending, true)
  assert.deepEqual(client.sends.map(contentOf), ['[文件 runtime.test.ts 未发送]'])
  assert.equal(clock.pending(), 0)
})

test('runtime: a media bubble at the deadline gives up without a placeholder', async (t) => {
  const { runtime, client, clock, logger } = await startRuntime(t, { client: { uploadRespond: never }, uploadTimeoutMs: MEDIA_BUDGET_MS * 10 })
  pushMessage(client, singleFrame())
  const sending = runtime.send([{ type: 'image', path: SELF }])
  await waitFor(() => client.uploads.length === 1)
  let done = false
  const tracked = sending.then((ok) => {
    done = true
    return ok
  })
  await clock.advance(SEND_DEADLINE_MS + MEDIA_BUDGET_MS - 1)
  assert.equal(done, false)
  await clock.advance(1)
  assert.equal(await tracked, false)
  assert.deepEqual(client.sends, [])
  assert.deepEqual(warnMessages(logger), [])
  assert.equal(clock.pending(), 0)
})

test('runtime: the media message takes a send slot like text; the upload does not', async (t) => {
  const full = await startRuntime(t)
  pushMessage(full.client, singleFrame())
  for (let index = 0; index < SENDS_PER_MINUTE; index += 1) await full.runtime.send(textBubble(`m${index}`))
  let done = false
  const waiting = full.runtime.send([{ type: 'image', path: SELF }]).then((ok) => {
    done = true
    return ok
  })
  await waitFor(() => full.client.uploads.length === 1)
  assert.equal(full.client.uploads.length, 1) // uploaded at once: not a slot
  assert.equal(full.client.sends.length, SENDS_PER_MINUTE) // but the message waits for a slot
  assert.equal(done, false)
  await full.clock.advance(60_000)
  assert.equal(await waiting, true)
  assert.deepEqual(full.client.sends.at(-1)?.body.msgtype, 'image')

  const images = await startRuntime(t)
  pushMessage(images.client, singleFrame())
  for (let index = 0; index < SENDS_PER_MINUTE; index += 1) assert.equal(await images.runtime.send([{ type: 'image', path: SELF }]), true)
  assert.equal(images.client.uploads.length, SENDS_PER_MINUTE)
  assert.equal(images.client.sends.length, SENDS_PER_MINUTE)
  const oneTooMany = images.runtime.send([{ type: 'image', path: SELF }])
  await waitFor(() => images.client.uploads.length === SENDS_PER_MINUTE + 1)
  assert.equal(images.client.uploads.length, SENDS_PER_MINUTE + 1) // the upload went out, the message waits
  assert.equal(images.client.sends.length, SENDS_PER_MINUTE)
  await images.clock.advance(60_000)
  assert.equal(await oneTooMany, true)
})

test('runtime: stop during an upload ends the send with false at once, without a placeholder or a warning', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, { client: { uploadRespond: never } })
  pushMessage(client, singleFrame())
  const pending = runtime.send([{ type: 'file', path: SELF }])
  await waitFor(() => client.uploads.length === 1)
  assert.equal(client.uploads.length, 1)
  await runtime.stop()
  assert.equal(await pending, false)
  await settle()
  assert.deepEqual(client.sends, [])
  assert.deepEqual(warnMessages(logger), [])
})

test('runtime: send rejects non-bubbles', async (t) => {
  const { runtime, client } = await startRuntime(t)
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send('x' as never), false)
  assert.equal(await runtime.send(7 as never), false)
  assert.equal(await runtime.send(null as never), false)
  assert.deepEqual(client.sends, [])
})

test('runtime: an outbound bubble is never reordered by the inbound chain', async (t) => {
  const { runtime, client, core } = await startRuntime(t, { downloads: { [TEST_IMAGE_URL]: encryptCbc(IMAGE_PLAIN, TEST_KEY) } })
  pushMessage(client, imageFrame())
  const sending = runtime.send([{ type: 'text', text: 'answer' }, { type: 'image', path: SELF }])
  await until(() => core.length === 1)
  assert.equal(await sending, true)
  assert.deepEqual(client.sends.map((call) => call.body.msgtype), ['markdown', 'image'])
  assert.equal(core.length, 1)
  const uploaded: UploadCall | undefined = client.uploads[0]
  assert.ok(uploaded !== undefined && uploaded.bytes.length > 0)
})
