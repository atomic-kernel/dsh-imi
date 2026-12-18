import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_CHUNK_BYTES, SEND_DEADLINE_MS, SENDS_PER_MINUTE, createRuntime } from '../src/runtime.js'
import { utf8ByteLength } from '../../shared/src/segment.js'

import {
  ackFrame,
  contentOf,
  createFakeClient,
  emit,
  groupFrame,
  infoMessages,
  makeLogger,
  pushMessage,
  refusesWith,
  settle,
  singleFrame,
  startRuntime,
  warnMessages,
  type SendCall,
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

test('runtime: a single-chat message reaches input and pins the window there', async (t) => {
  const { runtime, client, core } = await startRuntime(t)
  pushMessage(client, singleFrame({ text: { content: '@RobotA 你好' } }))
  assert.deepEqual(core, ['@RobotA 你好']) // DM text is not treated as a mention
  assert.equal(client.sends.length, 0) // the bootstrap pin sends no receipt
  assert.equal(await runtime.send('answer'), true)
  assert.equal(client.sends[0]?.chatId, 'user-1')
  assert.equal(client.sends[0]?.body.chat_type, 1)
  assert.equal(client.sends[0]?.body.msgtype, 'markdown')
  assert.equal(contentOf(client.sends[0] as SendCall), 'answer')
})

test('runtime: a group message reaches input without the bot mention', async (t) => {
  const { runtime, client, core } = await startRuntime(t)
  pushMessage(client, groupFrame())
  assert.deepEqual(core, ['hello'])
  await runtime.send('answer')
  assert.equal(client.sends[0]?.chatId, 'chat-1')
  assert.equal(client.sends[0]?.body.chat_type, 2)
})

test('runtime: bot messages, non-user sources and text-less messages are ignored', async (t) => {
  const { client, core, logger } = await startRuntime(t)
  pushMessage(client, singleFrame({ from: { userid: 'bot-1' } })) // the bot's own id
  pushMessage(client, singleFrame({ compat_info: { source: 'ai_assistant' } }))
  pushMessage(client, singleFrame({ msgtype: 'image', image: { url: 'u', aeskey: 'k' } }))
  pushMessage(client, singleFrame({ msgtype: 'file', file: { url: 'u' } }))
  pushMessage(client, singleFrame({ msgtype: 'video', video: { url: 'u' } }))
  pushMessage(client, singleFrame({ msgtype: 'voice', voice: { content: 'hi' } }))
  pushMessage(client, singleFrame({ text: { content: ' \n ' } }))
  pushMessage(client, groupFrame({ msgtype: 'mixed', text: undefined, mixed: { msg_item: [{ msgtype: 'image', image: { url: 'u' } }] } }))
  pushMessage(client, groupFrame({ text: { content: '@RobotA' } })) // only the mention
  pushMessage(client, { cmd: 'ping' })
  assert.deepEqual(core, [])
  assert.deepEqual(logger.entries, [])
})

test('runtime: a mixed message delivers its text items once, joined with newlines', async (t) => {
  const { client, core } = await startRuntime(t)
  pushMessage(
    client,
    singleFrame({
      msgtype: 'mixed',
      text: undefined,
      mixed: { msg_item: [{ msgtype: 'text', text: { content: 'first' } }, { msgtype: 'image', image: { url: 'u' } }, { msgtype: 'text', text: { content: 'second' } }] },
    }),
  )
  assert.deepEqual(core, ['first\nsecond'])
})

test('runtime: a sender outside allowedUsers is ignored and named in a warning', async (t) => {
  const { client, core, logger } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  pushMessage(client, singleFrame({ from: { userid: 'user-2' } }))
  assert.deepEqual(core, [])
  assert.match(warnMessages(logger).join('\n'), /user-2/)
})

test('runtime: one bubble is one input, in arrival order; a frame pushed twice is handled once', async (t) => {
  const { client, core } = await startRuntime(t)
  pushMessage(client, singleFrame({ msgid: 'm-1', quote: { msgtype: 'text', text: { content: 'quoted\nlines' } }, text: { content: 'first\nmessage' } }))
  pushMessage(client, singleFrame({ msgid: 'm-2', text: { content: 'second' } }))
  pushMessage(client, singleFrame({ msgid: 'm-3', text: { content: 'third' } }))
  pushMessage(client, singleFrame({ msgid: 'm-2', text: { content: 'second' } }))
  pushMessage(client, singleFrame({ msgid: 'm-2', text: { content: 'changed' } }))
  assert.deepEqual(core, ['> quoted\n> lines\nfirst\nmessage', 'second', 'third'])
})

test('runtime: input throwing or rejecting is logged, not propagated', async (t) => {
  const logger = makeLogger()
  const client = createFakeClient()
  const runtime = createRuntime({
    config: { botId: 'bot-1', secret: 's', allowedUsers: [], botName: null, wsUrl: null },
    logger,
    input: (text) => (text === 'boom' ? Promise.reject(new Error('late')) : (() => { throw new Error('sync') })()),
    createClient: async () => client,
  })
  await runtime.start()
  t.after(() => runtime.stop())
  pushMessage(client, singleFrame({ msgid: 'a', text: { content: 'boom' } }))
  pushMessage(client, singleFrame({ msgid: 'b', text: { content: 'x' } }))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(warnMessages(logger).filter((message) => /核心 input/.test(message)).length, 2)
})

test('runtime: user-typed "> " lines are not stripped', async (t) => {
  const { client, core } = await startRuntime(t)
  pushMessage(client, singleFrame({ text: { content: '> mine\nbody' } }))
  assert.deepEqual(core, ['> mine\nbody'])
})

test('runtime: messages from other chats are dropped once the window is pinned', async (t) => {
  const { runtime, client, core } = await startRuntime(t)
  pushMessage(client, singleFrame())
  pushMessage(client, singleFrame({ msgid: 'm-2', from: { userid: 'user-2' }, text: { content: 'other dm' } }))
  pushMessage(client, groupFrame({ msgid: 'g-2', text: { content: '@RobotA other group' } }))
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('answer'), true)
  assert.deepEqual(client.sends.map((call) => call.chatId), ['user-1'])
})

test('runtime: /set-window-here re-pins from any chat, answers with a receipt and keeps input out of it', async (t) => {
  const { runtime, client, core, logger } = await startRuntime(t)
  pushMessage(client, singleFrame())
  await runtime.send('first answer')

  pushMessage(client, groupFrame({ msgid: 'cmd-1', text: { content: '@RobotA /set-window-here' } }))
  await settle()
  assert.deepEqual(core, ['hello'])
  assert.equal(client.sends.length, 2)
  const receipt = client.sends[1] as SendCall
  assert.equal(receipt.chatId, 'chat-1')
  assert.equal(receipt.body.chat_type, 2)
  assert.equal(contentOf(receipt), '[窗口] 已固定在此处。')
  assert.match(infoMessages(logger).join('\n'), /窗口已由命令固定/)

  assert.equal(await runtime.send('second answer'), true)
  assert.equal(client.sends[2]?.chatId, 'chat-1')
  // Later input from the old window is now ignored.
  pushMessage(client, singleFrame({ msgid: 'm-9', text: { content: 'old window' } }))
  assert.deepEqual(core, ['hello'])

  // Repeating the command in the same window pins again and sends the receipt again.
  pushMessage(client, groupFrame({ msgid: 'cmd-2', text: { content: '@RobotA /set-window-here' } }))
  await settle()
  assert.equal(client.sends.length, 4)
  assert.equal(contentOf(client.sends[3] as SendCall), '[窗口] 已固定在此处。')
})

test('runtime: a quoted /set-window-here is still the command', async (t) => {
  const { client, core } = await startRuntime(t)
  pushMessage(client, singleFrame({ msgid: 'cmd-1', quote: { msgtype: 'text', text: { content: 'put it here' } }, text: { content: '/set-window-here' } }))
  await settle()
  assert.deepEqual(core, [])
  assert.equal(client.sends.length, 1)
  assert.equal(contentOf(client.sends[0] as SendCall), '[窗口] 已固定在此处。')
})

test('runtime: /set-window-here with anything else in the body is plain input', async (t) => {
  const { client, core } = await startRuntime(t)
  for (const [index, content] of ['/set-window-here now', '/set-window-here\nnow', 'now /set-window-here', '/SET-WINDOW-HERE'].entries()) {
    pushMessage(client, singleFrame({ msgid: `m-${index}`, text: { content } }))
  }
  assert.deepEqual(core, ['/set-window-here now', '/set-window-here\nnow', 'now /set-window-here', '/SET-WINDOW-HERE'])
  assert.equal(client.sends.length, 0)
})

test('runtime: a command from a sender outside allowedUsers is ignored and leaves the window alone', async (t) => {
  const { runtime, client } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  pushMessage(client, groupFrame({ msgid: 'cmd-1', from: { userid: 'user-2' }, text: { content: '@RobotA /set-window-here' } }))
  await settle()
  assert.equal(client.sends.length, 0)
  assert.equal(await runtime.send('answer'), false) // nothing is pinned yet
  pushMessage(client, singleFrame({ msgid: 'm-1' }))
  await runtime.send('answer')
  assert.deepEqual(client.sends.map((call) => call.chatId), ['user-1'])
})

test('runtime: a failed receipt is logged and does not undo the pin', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, { client: { respond: refusesWith(846607, 'hit limit') } })
  pushMessage(client, singleFrame())
  pushMessage(client, groupFrame({ msgid: 'cmd-1', text: { content: '@RobotA /set-window-here' } }))
  await settle()
  assert.equal(client.sends.length, 1)
  assert.match(warnMessages(logger).join('\n'), /errcode 846607/)

  // The pin moved to the group even though the receipt was refused.
  assert.equal(await runtime.send('answer'), false) // this fake refuses everything; the target is what matters
  assert.equal(client.sends[1]?.chatId, 'chat-1')
})

test('runtime: a receipt still in flight is abandoned by stop', async (t) => {
  const { runtime, client, logger } = await startRuntime(t, { client: { respond: never } })
  pushMessage(client, groupFrame({ msgid: 'cmd-1', text: { content: '@RobotA /set-window-here' } }))
  await settle()
  assert.equal(client.sends.length, 1)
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
  const sending = runtime.send(long)
  await settle()
  assert.equal(client.sends.length, 1) // the first chunk is waiting for its ack

  pushMessage(client, groupFrame({ msgid: 'cmd-1', text: { content: '@RobotA /set-window-here' } }))
  await settle()
  assert.equal(client.sends[1]?.chatId, 'chat-1') // the receipt goes to the new window

  first.resolve()
  assert.equal(await sending, true)
  assert.deepEqual(client.sends.map((call) => call.chatId), ['user-1', 'chat-1', 'user-1'])
})

test('runtime: sends go out in call order as markdown with the chat type set', async (t) => {
  const { runtime, client } = await startRuntime(t)
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send('one'), true)
  assert.equal(await runtime.send('two'), true)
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
  assert.equal(await runtime.send(text), true)
  const chunks = client.sends.map(contentOf)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) assert.ok(utf8ByteLength(chunk) <= MAX_CHUNK_BYTES, `chunk of ${utf8ByteLength(chunk)} bytes`)
  assert.equal(chunks.at(-1)?.endsWith('\nfooter line'), true)
  assert.equal(chunks.slice(0, -1).some((chunk) => chunk.includes('footer line')), false)
})

test('runtime: empty text sends nothing and counts as delivered', async (t) => {
  const { runtime, client } = await startRuntime(t)
  pushMessage(client, singleFrame())
  assert.equal(await runtime.send(''), true)
  assert.equal(await runtime.send('   \n'), true)
  assert.equal(client.sends.length, 0)
})

test('runtime: send without an output point, before start and after stop returns false', async (t) => {
  const started = await startRuntime(t)
  assert.equal(await started.runtime.send('nobody home'), false) // started, nothing pinned yet
  assert.equal(started.client.sends.length, 0)

  const logger = makeLogger()
  const client = createFakeClient()
  const runtime = createRuntime({
    config: { botId: 'bot-1', secret: 's', allowedUsers: [], botName: null, wsUrl: null },
    logger,
    input: () => {},
    createClient: async () => client,
  })
  assert.equal(await runtime.send('not started'), false)
  await runtime.start()
  pushMessage(client, singleFrame())
  await runtime.stop()
  assert.equal(await runtime.send('stopped'), false)
  assert.deepEqual(client.sends, [])
})

test('runtime: a refused or failed platform send returns false and is logged with the error code', async (t) => {
  const refused = await startRuntime(t, { client: { respond: refusesWith(846607, '发送消息命中限制') } })
  pushMessage(refused.client, singleFrame())
  assert.equal(await refused.runtime.send('x'), false)
  assert.match(warnMessages(refused.logger).join('\n'), /发送失败：平台拒绝（errcode 846607：发送消息命中限制）/)

  const broken = await startRuntime(t, { client: { respond: () => { throw new Error('WebSocket not connected, unable to send data') } } })
  pushMessage(broken.client, singleFrame())
  assert.equal(await broken.runtime.send('x'), false)
  assert.match(warnMessages(broken.logger).join('\n'), /发送失败：WebSocket not connected/)
})

test('runtime: a send that never gets an ack ends at the deadline', async (t) => {
  const { runtime, client, clock } = await startRuntime(t, { client: { respond: never } })
  pushMessage(client, singleFrame())
  const pending = runtime.send('x')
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
  assert.equal(await runtime.send('x'), true)
  assert.equal(clock.pending(), 0)
})

test('runtime: the per-minute budget gives up once it is full', async (t) => {
  const { runtime, client, clock, logger } = await startRuntime(t)
  pushMessage(client, singleFrame())
  for (let index = 0; index < SENDS_PER_MINUTE; index += 1) assert.equal(await runtime.send(`m${index}`), true)
  assert.equal(client.sends.length, SENDS_PER_MINUTE)
  assert.equal(await runtime.send('one too many'), false)
  assert.equal(client.sends.length, SENDS_PER_MINUTE) // nothing was sent, nothing was waited for
  assert.equal(clock.pending(), 0)
  assert.match(warnMessages(logger).join('\n'), /发送预算已满（该会话最近 60 秒已尝试发送 25 条，最近 1 小时 25 条）/)
})

test('runtime: the budget waits for room when the wait fits before the deadline', async (t) => {
  const { runtime, client, clock } = await startRuntime(t)
  pushMessage(client, singleFrame())
  for (let index = 0; index < SENDS_PER_MINUTE; index += 1) await runtime.send(`m${index}`)
  await clock.advance(10_000)
  let done = false
  const waiting = runtime.send('later').then((ok) => {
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
  for (let index = 0; index < SENDS_PER_MINUTE; index += 1) assert.equal(await runtime.send(`m${index}`), false)
  assert.equal(client.sends.length, SENDS_PER_MINUTE)
  assert.equal(await runtime.send('one too many'), false)
  assert.equal(client.sends.length, SENDS_PER_MINUTE)
  assert.equal(warnMessages(logger).filter((message) => /发送预算已满/.test(message)).length, 1)
})

test('runtime: the per-hour budget gives up once it is full', async (t) => {
  const { runtime, client, clock, logger } = await startRuntime(t)
  pushMessage(client, singleFrame())
  for (let round = 0; round < 36; round += 1) {
    for (let index = 0; index < SENDS_PER_MINUTE; index += 1) await runtime.send(`r${round}-${index}`)
    await clock.advance(60_000)
  }
  assert.equal(client.sends.length, 900)
  assert.equal(await runtime.send('one too many'), false)
  assert.equal(client.sends.length, 900)
  assert.equal(clock.pending(), 0)
  assert.match(warnMessages(logger).join('\n'), /发送预算已满（该会话最近 60 秒已尝试发送 0 条，最近 1 小时 900 条）/)
})

test('runtime: stop ends an in-flight send with false and silences input afterwards', async (t) => {
  const { runtime, client, core, logger } = await startRuntime(t, { client: { respond: never } })
  pushMessage(client, singleFrame())
  const pending = runtime.send('x')
  await runtime.stop()
  assert.equal(await pending, false)
  pushMessage(client, singleFrame({ msgid: 'm-2', text: { content: 'late' } }))
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('late'), false)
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
    input: (text) => {
      if (inSend) calls.push(text)
      core.push(text)
    },
  })
  pushMessage(client, singleFrame())
  inSend = true
  await runtime.send('a')
  await runtime.send(`${'x'.repeat(MAX_CHUNK_BYTES + 10)}`)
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
