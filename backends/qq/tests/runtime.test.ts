import assert from 'node:assert/strict'
import test from 'node:test'

import { createRuntime } from '../src/runtime.js'

import {
  apiError,
  baseConfig,
  c2c,
  createFakeBot,
  emit,
  emitMessage,
  group,
  makeLogger,
  startRuntime,
  waitFor,
  type FakeBot,
  type SendCall,
} from './helpers.js'

const RECEIPT = '[窗口] 已固定在此处。'

function never(): Promise<never> {
  return new Promise(() => {})
}

test('runtime: start creates the bot, subscribes the SDK events and starts the gateway', async (t) => {
  const { bot, logger, createBotCalls } = await startRuntime(t)
  assert.equal(createBotCalls.length, 1)
  assert.equal(createBotCalls[0]![0], 'app-1')
  assert.equal(createBotCalls[0]![1], 'test-secret')
  assert.equal(bot.state.startCalls, 1)
  assert.ok(bot.state.signal)

  emit(bot, 'ready', { session_id: 's' })
  assert.match(logger.entries.at(-1)!.message, /gateway ready/)
  emit(bot, 'disconnected', { code: 4014, reason: 'no permission', willReconnect: true })
  assert.equal(logger.entries.at(-1)!.level, 'warn')
  assert.match(logger.entries.at(-1)!.message, /disconnected \(code 4014: no permission\).*自动重连/)
  emit(bot, 'error', new Error('boom'))
  assert.match(logger.entries.at(-1)!.message, /sdk error: boom/)
})

test('runtime: start is one-shot, before and after stop', async () => {
  const runtime = createRuntime({ config: baseConfig(), logger: makeLogger(), input: () => {}, createBot: async () => createFakeBot() })
  await runtime.start()
  await assert.rejects(runtime.start(), /already started/)
  await runtime.stop()
  await assert.rejects(runtime.start(), /already started/)
})

test('runtime: a private message reaches input once and pins its chat', async (t) => {
  const { runtime, bot, core } = await startRuntime(t)
  emitMessage(bot, c2c())
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('hi'), true)
  assert.deepEqual(bot.sends, [{ api: 'text', target: { scope: 'c2c', targetId: 'user-1', msgId: 'm-1' }, content: 'hi' }])
})

test('runtime: a group @-message reaches input with the trimmed body', async (t) => {
  const { runtime, bot, core } = await startRuntime(t)
  emitMessage(bot, group())
  assert.deepEqual(core, ['/今日天气 上海'])
  await runtime.send('hi')
  assert.deepEqual(bot.sends[0]!.target, { scope: 'group', targetId: 'group-1', msgId: 'gm-1' })
})

test('runtime: messages from bots, non-target events and messages without text are ignored', async (t) => {
  const { runtime, bot, core } = await startRuntime(t)
  emitMessage(bot, c2c({ author: { id: 'bot-9', isBot: true } }))
  emitMessage(bot, c2c({ kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE' }))
  emitMessage(bot, c2c({ content: '' }))
  emitMessage(bot, c2c({ content: ' \n ' }))
  assert.deepEqual(core, [])
  assert.equal(await runtime.send('hi'), false, 'nothing pinned the window')
})

test('runtime: senders outside allowedUsers are ignored and their openid is logged', async (t) => {
  const { runtime, bot, core, logger } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  emitMessage(bot, c2c({ author: { id: 'user-2', isBot: false } }))
  assert.deepEqual(core, [])
  assert.ok(logger.entries.some((entry) => entry.level === 'info' && /user-2/.test(entry.message)))
  assert.equal(await runtime.send('hi'), false)
})

test('runtime: a message pushed twice is dropped before it is inspected or logged', async (t) => {
  const { bot, core, logger } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  const denied = c2c({ author: { id: 'user-2', isBot: false }, messageId: 'denied-1' })
  emitMessage(bot, denied)
  emitMessage(bot, denied)
  assert.equal(logger.entries.filter((entry) => /user-2/.test(entry.message)).length, 1, 'one log line for the repeated push')
  emitMessage(bot, c2c({ messageId: 'm-1', content: 'hello' }))
  emitMessage(bot, c2c({ messageId: 'm-1', content: 'hello' }))
  assert.deepEqual(core, ['hello'])
})

test('runtime: GROUP_MESSAGE_CREATE is ignored with a single warning', async (t) => {
  const { bot, core, logger } = await startRuntime(t)
  emitMessage(bot, group({ rawEventType: 'GROUP_MESSAGE_CREATE', content: '<@bot> hi' }))
  emitMessage(bot, group({ rawEventType: 'GROUP_MESSAGE_CREATE', content: 'again' }))
  assert.deepEqual(core, [])
  const warnings = logger.entries.filter((entry) => /接收所有消息/.test(entry.message))
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0]!.level, 'warn')
})

test('runtime: every message reaches input exactly once, in arrival order', async (t) => {
  const { bot, core } = await startRuntime(t)
  emitMessage(bot, c2c({ messageId: 'a', content: 'first\nline' }))
  emitMessage(bot, c2c({ messageId: 'b', content: 'second', refMsgIdx: 'REF', msgElements: [{ message_type: 103, content: 'quoted' }] }))
  emitMessage(bot, c2c({ messageId: 'c', content: 'third' }))
  assert.deepEqual(core, ['first\nline', '> quoted\nsecond', 'third'])
})

test('runtime: a message id seen twice is processed once', async (t) => {
  const { bot, core } = await startRuntime(t)
  emitMessage(bot, c2c({ messageId: 'dup', content: 'once' }))
  emitMessage(bot, c2c({ messageId: 'dup', content: 'once' }))
  assert.deepEqual(core, ['once'])
})

test('runtime: once pinned, other chats are silently ignored', async (t) => {
  const { runtime, bot, core } = await startRuntime(t)
  emitMessage(bot, c2c())
  emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'm-2' }))
  emitMessage(bot, group({ messageId: 'g-2' }))
  assert.deepEqual(core, ['hello'])
  await runtime.send('out')
  assert.equal(bot.sends[0]!.target.targetId, 'user-1')
})

test('runtime: /set-window-here from any chat re-pins and sends a plain-text receipt answering the command', async (t) => {
  const { runtime, bot, core, logger } = await startRuntime(t)
  emitMessage(bot, c2c())
  emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-1', content: '/set-window-here' }))
  assert.deepEqual(core, ['hello'], 'the command never reaches input')
  await waitFor(() => bot.sends.length === 1)
  assert.deepEqual(bot.sends[0], { api: 'text', target: { scope: 'c2c', targetId: 'user-2', msgId: 'cmd-1' }, content: RECEIPT })
  assert.equal(await runtime.send('after'), true)
  assert.equal(bot.sends[1]!.target.targetId, 'user-2')
  assert.ok(logger.entries.some((entry) => /window pinned by command/.test(entry.message)))

  // Repeating the command in the pinned chat pins again and answers again.
  emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-2', content: '/set-window-here' }))
  await waitFor(() => bot.sends.length === 3)
  assert.equal(bot.sends[2]!.content, RECEIPT)
  assert.equal(bot.sends[2]!.target.msgId, 'cmd-2')
})

test('runtime: /set-window-here with arguments, on several lines or in another case is ordinary input', async (t) => {
  const { bot, core } = await startRuntime(t)
  for (const [index, body] of ['/set-window-here now', '/set-window-here\nnow', '/SET-WINDOW-HERE'].entries()) {
    emitMessage(bot, c2c({ messageId: `m-${index}`, content: body }))
  }
  assert.deepEqual(core, ['/set-window-here now', '/set-window-here\nnow', '/SET-WINDOW-HERE'])
  assert.equal(bot.sends.length, 0)
})

test('runtime: /set-window-here from a sender outside allowedUsers is ignored and pins nothing', async (t) => {
  const { runtime, bot, core } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-1', content: '/set-window-here' }))
  assert.equal(bot.sends.length, 0)
  assert.deepEqual(core, [])
  assert.equal(await runtime.send('out'), false, 'the window is still unpinned')
  emitMessage(bot, c2c({ messageId: 'm-1' }))
  assert.equal(await runtime.send('out'), true, 'the first allowed message bootstraps the window')
  assert.equal(bot.sends[0]!.target.targetId, 'user-1')
})

test('runtime: re-pinning clears the passive-reply anchor until the next input', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  emitMessage(bot, c2c({ messageId: 'm-1' }))
  emitMessage(bot, c2c({ messageId: 'cmd-1', content: '/set-window-here' }))
  await waitFor(() => bot.sends.length === 1)
  await runtime.send('first after the command')
  assert.equal(bot.sends[1]!.target.msgId, undefined, 'sent as an active message')
  await runtime.send('second after the command')
  assert.equal(bot.sends[2]!.target.msgId, undefined)
  emitMessage(bot, c2c({ messageId: 'm-2' }))
  await runtime.send('after new input')
  assert.equal(bot.sends[3]!.target.msgId, 'm-2')
})

test('runtime: a failed receipt is logged and the pin stands', async (t) => {
  let calls = 0
  const { runtime, bot, logger } = await startRuntime(t, {
    bot: { respond: () => (++calls === 1 ? Promise.reject(apiError(40054002)) : { id: 'ok' }) },
  })
  emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-1', content: '/set-window-here' }))
  await waitFor(() => logger.entries.some((entry) => /窗口回执未能送达/.test(entry.message)))
  assert.equal(await runtime.send('out'), true)
  assert.equal(bot.sends[1]!.target.targetId, 'user-2')
})

test('runtime: stop abandons a receipt that is still in flight', async (t) => {
  const { runtime, bot, logger } = await startRuntime(t, { bot: { respond: () => never() } })
  emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-1', content: '/set-window-here' }))
  await waitFor(() => bot.sends.length === 1)
  const began = Date.now()
  await runtime.stop()
  assert.ok(Date.now() - began < 500, 'stop does not wait for the receipt')
  assert.equal(logger.entries.some((entry) => /窗口回执未能送达/.test(entry.message)), false)
})

test('runtime: sends go out in call order', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  emitMessage(bot, c2c())
  assert.equal(await runtime.send('first'), true)
  assert.equal(await runtime.send('second'), true)
  assert.deepEqual(
    bot.sends.map((call) => call.content),
    ['first', 'second'],
  )
})

test('runtime: a long message is split losslessly with the footer whole in the last chunk; blank text sends nothing', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  emitMessage(bot, c2c())
  const text = `${'line of text\n'.repeat(900)}ctx 10% · idle · 30 tps · ttft 1.0s`
  assert.equal(await runtime.send(text), true)
  const chunks = bot.sends.map((call) => call.content)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((chunk) => chunk.length <= 4000))
  assert.ok(chunks.at(-1)!.endsWith('\nctx 10% · idle · 30 tps · ttft 1.0s'))
  assert.equal(await runtime.send(''), true)
  assert.equal(await runtime.send('  \n '), true)
  assert.equal(await runtime.send(7 as unknown as string), false)
  assert.equal(bot.sends.length, chunks.length)
})

test('runtime: without an output point, and after stop, send returns false', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  assert.equal(await runtime.send('nobody home'), false)
  emitMessage(bot, c2c())
  await runtime.stop()
  assert.equal(await runtime.send('too late'), false)
  assert.equal(bot.sends.length, 0)
})

test('runtime: a rejected or timed-out platform call makes send return false without throwing', async (t) => {
  const rejecting = await startRuntime(t, { bot: { respond: () => Promise.reject(apiError(40054002, 'bot is muted')) } })
  emitMessage(rejecting.bot, c2c())
  assert.equal(await rejecting.runtime.send('a'), false)
  assert.ok(rejecting.logger.entries.some((entry) => entry.level === 'warn' && /发送失败.*code 40054002/.test(entry.message)))

  const hanging = await startRuntime(t, { bot: { respond: () => never() } })
  emitMessage(hanging.bot, c2c())
  const began = Date.now()
  assert.equal(await hanging.runtime.send('b'), false)
  assert.ok(Date.now() - began < 2000, 'bounded by sendTimeoutMs')
})

test('runtime: stop settles an in-flight send with false and ends input', async (t) => {
  const { runtime, bot, core } = await startRuntime(t, { bot: { respond: () => never() } })
  emitMessage(bot, c2c({ messageId: 'm-1' }))
  const pending = runtime.send('in flight')
  await waitFor(() => bot.sends.length === 1)
  const began = Date.now()
  await runtime.stop()
  assert.equal(await pending, false)
  assert.ok(Date.now() - began < 500)
  emitMessage(bot, c2c({ messageId: 'm-2' }))
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('after stop'), false)
})

test('runtime: send never calls input', async (t) => {
  let inSend = false
  let callsDuringSend = 0
  const { runtime, bot } = await startRuntime(t, {
    input: () => {
      if (inSend) callsDuringSend += 1
    },
  })
  emitMessage(bot, c2c())
  inSend = true
  await runtime.send('a')
  await runtime.send('b')
  inSend = false
  assert.equal(callsDuringSend, 0)
})

test('runtime: a rejected passive reply is resent as an active message and the anchor is dropped', async (t) => {
  for (const code of [40034128, 40034005, 304103]) {
    const { runtime, bot, logger } = await startRuntime(t, {
      bot: {
        respond: (call) => (call.target.msgId !== undefined ? Promise.reject(apiError(code)) : { id: 'active' }),
      },
    })
    emitMessage(bot, c2c({ messageId: `m-${code}` }))
    assert.equal(await runtime.send('bubble'), true, String(code))
    assert.deepEqual(
      bot.sends.map((call) => call.target.msgId),
      [`m-${code}`, undefined],
    )
    assert.deepEqual(bot.sends[0]!.target, { scope: 'c2c', targetId: 'user-1', msgId: `m-${code}` })
    assert.deepEqual(bot.sends[1]!.target, { scope: 'c2c', targetId: 'user-1' })
    assert.equal(bot.sends[1]!.content, 'bubble')
    assert.ok(logger.entries.some((entry) => /被动回复被平台拒绝.*改发主动消息/.test(entry.message)))
    await runtime.send('next bubble')
    assert.equal(bot.sends[2]!.target.msgId, undefined, 'the anchor is gone')
    await runtime.stop()
  }
})

test('runtime: other rejections do not trigger the active-message fallback', async (t) => {
  const { runtime, bot, logger } = await startRuntime(t, { bot: { respond: () => Promise.reject(apiError(40054002)) } })
  emitMessage(bot, c2c())
  assert.equal(await runtime.send('bubble'), false)
  assert.equal(bot.sends.length, 1)
  assert.equal(logger.entries.some((entry) => /改发主动消息/.test(entry.message)), false)
})

test('runtime: markdown=true sends Markdown; a 40034090 rejection falls back to text for good', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'markdown' ? Promise.reject(apiError(40034090)) : { id: 'ok' })
  const { runtime, bot, logger } = await startRuntime(t, { config: { markdown: true }, bot: { respond } })
  emitMessage(bot, c2c())
  assert.equal(await runtime.send('styled'), true)
  assert.deepEqual(
    bot.sends.map((call) => call.api),
    ['markdown', 'text'],
  )
  assert.equal(bot.sends[1]!.content, 'styled')
  assert.ok(logger.entries.some((entry) => /Markdown 消息被平台拒绝/.test(entry.message)))
  await runtime.send('later')
  assert.equal(bot.sends[2]!.api, 'text', 'no more Markdown attempts')

  const happy = await startRuntime(t, { config: { markdown: true } })
  emitMessage(happy.bot, c2c())
  await happy.runtime.send('styled')
  assert.equal(happy.bot.sends[0]!.api, 'markdown')
})

test('runtime: the window receipt is plain text even with markdown enabled', async (t) => {
  const { bot } = await startRuntime(t, { config: { markdown: true } })
  emitMessage(bot, c2c({ content: '/set-window-here' }))
  await waitFor(() => bot.sends.length === 1)
  assert.equal(bot.sends[0]!.api, 'text')
  assert.equal(bot.sends[0]!.content, RECEIPT)
})

test('runtime: after Markdown is rejected on the first chunk, the remaining chunks of the message go out as text', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'markdown' ? Promise.reject(apiError(40034090)) : { id: 'ok' })
  const { runtime, bot, logger } = await startRuntime(t, { config: { markdown: true }, bot: { respond } })
  emitMessage(bot, c2c())
  const first = `${'x'.repeat(3900)}\n`
  const second = 'y'.repeat(100)
  assert.equal(await runtime.send(`${first}${second}`), true)
  // One rejected Markdown attempt for the first chunk, then two text bubbles: three requests in total.
  assert.deepEqual(
    bot.sends.map((call) => [call.api, call.content]),
    [
      ['markdown', first],
      ['text', first],
      ['text', second],
    ],
  )
  assert.equal(logger.entries.filter((entry) => /Markdown 消息被平台拒绝/.test(entry.message)).length, 1)
})

test('runtime: a gateway the SDK gives up on is started again after the delay', async (t) => {
  const { bot, logger } = await startRuntime(t, {
    restartDelayMs: 5,
    bot: {
      onStart: ({ reject }, _signal, call) => {
        if (call === 1) reject(new Error('gateway url unavailable'))
      },
    },
  })
  await waitFor(() => bot.state.startCalls >= 2)
  assert.ok(logger.entries.some((entry) => /网关启动失败.*gateway url unavailable/.test(entry.message)))
})

test('runtime: rejections from input are logged instead of becoming unhandled rejections', async (t) => {
  const { bot, logger } = await startRuntime(t, {
    input: () => Promise.reject(new Error('core exploded')),
  })
  emitMessage(bot, c2c())
  await waitFor(() => logger.entries.some((entry) => /core input failed: core exploded/.test(entry.message)))

  const throwing = await startRuntime(t, { input: () => {
    throw new Error('core threw')
  } })
  emitMessage(throwing.bot, c2c())
  assert.ok(throwing.logger.entries.some((entry) => /core input threw: core threw/.test(entry.message)))
})

test('runtime: the dedupe set forgets its oldest ids past 1000 entries', async (t) => {
  const { bot, core } = await startRuntime(t)
  // 1002 ids: m-0 and m-1 have been evicted by the time the loop ends.
  for (let index = 0; index < 1002; index += 1) {
    emitMessage(bot, c2c({ messageId: `m-${index}`, content: String(index) }))
  }
  emitMessage(bot, c2c({ messageId: 'm-0', content: 'again' }))
  assert.equal(core.length, 1003, 'm-0 was evicted, so it is processed again')
  emitMessage(bot, c2c({ messageId: 'm-1', content: 'again' }))
  assert.equal(core.length, 1004, 'm-1 was evicted too')
  emitMessage(bot, c2c({ messageId: 'm-500', content: 'again' }))
  assert.equal(core.length, 1004, 'm-500 is still remembered')
  assert.equal(core.at(-1), 'again')
})

test('runtime: createBot is asked for the bot with the configured credentials', async (t) => {
  const bot = createFakeBot()
  const runtime = createRuntime({
    config: { appId: 'id-7', appSecret: 'secret-7', allowedUsers: [], sendTimeoutMs: 10, markdown: false },
    logger: makeLogger(),
    input: () => {},
    createBot: async (appId, appSecret) => {
      assert.equal(appId, 'id-7')
      assert.equal(appSecret, 'secret-7')
      return bot
    },
  })
  await runtime.start()
  await runtime.stop()
  assert.equal(bot.state.stopped, true)
})
