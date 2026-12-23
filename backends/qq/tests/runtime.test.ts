import assert from 'node:assert/strict'
import { truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import type { Bubble, StageFn } from '../../../src/backends.js'
import { textBubble } from '../../shared/src/bubble.js'
import type { QqAttachment } from '../src/inbound.js'
import { createRuntime } from '../src/runtime.js'

import {
  FILE_URL,
  IMAGE_URL,
  PNG,
  apiError,
  baseConfig,
  c2c,
  createFakeBot,
  drain,
  emit,
  emitMessage,
  group,
  makeLogger,
  startRuntime,
  waitFor,
  type FakeBot,
  type SendCall,
} from './helpers.js'
import type { FetchLike } from '../src/runtime.js'

const RECEIPT = '[窗口] 已固定在此处。'
/** A real file on disk the outbound tests read: this one. */
const HELPERS_PATH = fileURLToPath(new URL('./helpers.ts', import.meta.url))
const IMAGE = { content_type: 'image/jpeg', url: IMAGE_URL, filename: 'photo.jpg' }
const FILE = { content_type: 'file', url: FILE_URL, filename: 'x.pdf' }

function never(): Promise<never> {
  return new Promise(() => {})
}

/** A fake fetch whose response headers never arrive: rejects once the runtime aborts the signal (timeout or stop). */
function hangingFetch(calls: Array<{ url: string; signal: AbortSignal | undefined }>): FetchLike {
  return (url, init) =>
    new Promise<Response>((_, reject) => {
      const signal = init?.signal ?? undefined
      calls.push({ url, signal })
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
}

/** A sparse file of `size` bytes in the OS temp dir, removed when the test ends. */
async function tempFile(t: TestContext, size: number): Promise<string> {
  const path = join(tmpdir(), `dsh-imi-qq-test-${process.pid}-${Math.random().toString(36).slice(2)}`)
  await writeFile(path, '')
  await truncate(path, size)
  t.after(() => unlink(path).catch(() => {}))
  return path
}

// ---- connection and text-only behaviour (design §3, §4) ----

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
  const runtime = createRuntime({ config: baseConfig(), logger: makeLogger(), input: () => {}, stage: async () => '', createBot: async () => createFakeBot() })
  await runtime.start()
  await assert.rejects(runtime.start(), /already started/)
  await runtime.stop()
  await assert.rejects(runtime.start(), /already started/)
})

test('runtime: a private message reaches input once and pins its chat', async (t) => {
  const { runtime, bot, core } = await startRuntime(t)
  await emitMessage(bot, c2c())
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send(textBubble('hi')), true)
  assert.deepEqual(bot.sends, [{ api: 'text', target: { scope: 'c2c', targetId: 'user-1', msgId: 'm-1' }, content: 'hi' }])
})

test('runtime: a group @-message reaches input with the trimmed body', async (t) => {
  const { runtime, bot, core } = await startRuntime(t)
  await emitMessage(bot, group())
  assert.deepEqual(core, ['/今日天气 上海'])
  await runtime.send(textBubble('hi'))
  assert.deepEqual(bot.sends[0]!.target, { scope: 'group', targetId: 'group-1', msgId: 'gm-1' })
})

test('runtime: messages from bots, non-target events and messages without text or attachments are ignored', async (t) => {
  const { runtime, bot, core } = await startRuntime(t)
  await emitMessage(bot, c2c({ author: { id: 'bot-9', isBot: true } }))
  await emitMessage(bot, c2c({ kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE' }))
  await emitMessage(bot, c2c({ content: '' }))
  await emitMessage(bot, c2c({ content: ' \n ' }))
  await emitMessage(bot, c2c({ content: '', attachments: [] }))
  assert.deepEqual(core, [])
  assert.equal(await runtime.send(textBubble('hi')), false, 'nothing pinned the window')
})

test('runtime: a group @-message with an empty body but a quote is input as [] plus the quote, and pins', async (t) => {
  const { runtime, bot, bubbles, quotes } = await startRuntime(t)
  await emitMessage(bot, group({ content: '', refMsgIdx: 'REF-a', msgElements: [{ message_type: 103, content: 'q' }] }))
  assert.deepEqual(bubbles, [[]])
  assert.deepEqual(quotes, ['q'])
  assert.equal(await runtime.send(textBubble('hi')), true, 'the quoted message alone pins the window')
  assert.deepEqual(bot.sends[0]?.target, { scope: 'group', targetId: 'group-1', msgId: 'gm-1' })
})

test('runtime: senders outside allowedUsers are ignored and their openid is logged', async (t) => {
  const { runtime, bot, core, logger } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  await emitMessage(bot, c2c({ author: { id: 'user-2', isBot: false } }))
  assert.deepEqual(core, [])
  assert.ok(logger.entries.some((entry) => entry.level === 'info' && /user-2/.test(entry.message)))
  assert.equal(await runtime.send(textBubble('hi')), false)
})

test('runtime: a message pushed twice is dropped before it is inspected or logged', async (t) => {
  const { bot, core, logger } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  const denied = c2c({ author: { id: 'user-2', isBot: false }, messageId: 'denied-1' })
  await emitMessage(bot, denied)
  await emitMessage(bot, denied)
  assert.equal(logger.entries.filter((entry) => /user-2/.test(entry.message)).length, 1, 'one log line for the repeated push')
  await emitMessage(bot, c2c({ messageId: 'm-1', content: 'hello' }))
  await emitMessage(bot, c2c({ messageId: 'm-1', content: 'hello' }))
  assert.deepEqual(core, ['hello'])
})

test('runtime: GROUP_MESSAGE_CREATE is ignored with a single warning', async (t) => {
  const { bot, core, logger } = await startRuntime(t)
  await emitMessage(bot, group({ rawEventType: 'GROUP_MESSAGE_CREATE', content: '<@bot> hi' }))
  await emitMessage(bot, group({ rawEventType: 'GROUP_MESSAGE_CREATE', content: 'again' }))
  assert.deepEqual(core, [])
  const warnings = logger.entries.filter((entry) => /接收所有消息/.test(entry.message))
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0]!.level, 'warn')
})

test('runtime: every message reaches input exactly once, in arrival order', async (t) => {
  const { bot, core, quotes } = await startRuntime(t)
  await emitMessage(bot, c2c({ messageId: 'a', content: 'first\nline' }))
  await emitMessage(bot, c2c({ messageId: 'b', content: 'second', refMsgIdx: 'REF', msgElements: [{ message_type: 103, content: 'quoted' }] }))
  await emitMessage(bot, c2c({ messageId: 'c', content: 'third' }))
  assert.deepEqual(core, ['first\nline', 'second', 'third'])
  assert.deepEqual(quotes, ['', 'quoted', '']) // 引用是独立气泡，不加 > ；没有引用时是 []
})

test('runtime: the SDK message handler returns at once; messages queue up on the arrival-order chain', async (t) => {
  const { bot, core } = await startRuntime(t)
  // Both pushes are handed to the handler in one tick, as back-to-back WebSocket frames would be.
  emit(bot, 'message', {}, c2c({ messageId: 'a', content: 'first' }))
  emit(bot, 'message', {}, c2c({ messageId: 'b', content: 'second' }))
  assert.deepEqual(core, [], 'input is not called inside the handler')
  await drain()
  assert.deepEqual(core, ['first', 'second'])
})

test('runtime: a message id seen twice is processed once', async (t) => {
  const { bot, core } = await startRuntime(t)
  await emitMessage(bot, c2c({ messageId: 'dup', content: 'once' }))
  await emitMessage(bot, c2c({ messageId: 'dup', content: 'once' }))
  assert.deepEqual(core, ['once'])
})

test('runtime: once pinned, other chats are silently ignored', async (t) => {
  const { runtime, bot, core } = await startRuntime(t)
  await emitMessage(bot, c2c())
  await emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'm-2' }))
  await emitMessage(bot, group({ messageId: 'g-2' }))
  assert.deepEqual(core, ['hello'])
  await runtime.send(textBubble('out'))
  assert.equal(bot.sends[0]!.target.targetId, 'user-1')
})

test('runtime: /set-window-here from any chat re-pins and sends a plain-text receipt answering the command', async (t) => {
  const { runtime, bot, core, logger } = await startRuntime(t)
  await emitMessage(bot, c2c())
  await emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-1', content: '/set-window-here' }))
  assert.deepEqual(core, ['hello'], 'the command never reaches input')
  await waitFor(() => bot.sends.length === 1)
  assert.deepEqual(bot.sends[0], { api: 'text', target: { scope: 'c2c', targetId: 'user-2', msgId: 'cmd-1' }, content: RECEIPT })
  assert.equal(await runtime.send(textBubble('after')), true)
  assert.equal(bot.sends[1]!.target.targetId, 'user-2')
  assert.ok(logger.entries.some((entry) => /window pinned by command/.test(entry.message)))

  // Repeating the command in the pinned chat pins again and answers again.
  await emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-2', content: '/set-window-here' }))
  await waitFor(() => bot.sends.length === 3)
  assert.equal(bot.sends[2]!.content, RECEIPT)
  assert.equal(bot.sends[2]!.target.msgId, 'cmd-2')
})

test('runtime: /set-window-here with arguments, on several lines or in another case is ordinary input', async (t) => {
  const { bot, core } = await startRuntime(t)
  for (const [index, body] of ['/set-window-here now', '/set-window-here\nnow', '/SET-WINDOW-HERE'].entries()) {
    await emitMessage(bot, c2c({ messageId: `m-${index}`, content: body }))
  }
  assert.deepEqual(core, ['/set-window-here now', '/set-window-here\nnow', '/SET-WINDOW-HERE'])
  assert.equal(bot.sends.length, 0)
})

test('runtime: /set-window-here from a sender outside allowedUsers is ignored and pins nothing', async (t) => {
  const { runtime, bot, core } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  await emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-1', content: '/set-window-here' }))
  assert.equal(bot.sends.length, 0)
  assert.deepEqual(core, [])
  assert.equal(await runtime.send(textBubble('out')), false, 'the window is still unpinned')
  await emitMessage(bot, c2c({ messageId: 'm-1' }))
  assert.equal(await runtime.send(textBubble('out')), true, 'the first allowed message bootstraps the window')
  assert.equal(bot.sends[0]!.target.targetId, 'user-1')
})

test('runtime: re-pinning clears the passive-reply anchor until the next input', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  await emitMessage(bot, c2c({ messageId: 'm-1' }))
  await emitMessage(bot, c2c({ messageId: 'cmd-1', content: '/set-window-here' }))
  await waitFor(() => bot.sends.length === 1)
  await runtime.send(textBubble('first after the command'))
  assert.equal(bot.sends[1]!.target.msgId, undefined, 'sent as an active message')
  await runtime.send(textBubble('second after the command'))
  assert.equal(bot.sends[2]!.target.msgId, undefined)
  await emitMessage(bot, c2c({ messageId: 'm-2' }))
  await runtime.send(textBubble('after new input'))
  assert.equal(bot.sends[3]!.target.msgId, 'm-2')
})

test('runtime: a failed receipt is logged and the pin stands', async (t) => {
  let calls = 0
  const { runtime, bot, logger } = await startRuntime(t, {
    bot: { respond: () => (++calls === 1 ? Promise.reject(apiError(40054002)) : { id: 'ok' }) },
  })
  await emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-1', content: '/set-window-here' }))
  await waitFor(() => logger.entries.some((entry) => /窗口回执未能送达/.test(entry.message)))
  assert.equal(await runtime.send(textBubble('out')), true)
  assert.equal(bot.sends[1]!.target.targetId, 'user-2')
})

test('runtime: stop abandons a receipt that is still in flight', async (t) => {
  const { runtime, bot, logger } = await startRuntime(t, { bot: { respond: () => never() } })
  await emitMessage(bot, c2c({ author: { id: 'user-2' }, messageId: 'cmd-1', content: '/set-window-here' }))
  await waitFor(() => bot.sends.length === 1)
  const began = Date.now()
  await runtime.stop()
  assert.ok(Date.now() - began < 500, 'stop does not wait for the receipt')
  assert.equal(logger.entries.some((entry) => /窗口回执未能送达/.test(entry.message)), false)
})

test('runtime: sends go out in call order', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  await emitMessage(bot, c2c())
  assert.equal(await runtime.send(textBubble('first')), true)
  assert.equal(await runtime.send(textBubble('second')), true)
  assert.deepEqual(
    bot.sends.map((call) => call.content),
    ['first', 'second'],
  )
})

test('runtime: a long message is split losslessly with the footer whole in the last chunk; an empty bubble sends nothing', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  await emitMessage(bot, c2c())
  const text = `${'line of text\n'.repeat(900)}ctx 10% · idle · 30 tps · ttft 1.0s`
  assert.equal(await runtime.send(textBubble(text)), true)
  const chunks = bot.sends.map((call) => call.content)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((chunk) => chunk.length <= 4000))
  assert.ok(chunks.at(-1)!.endsWith('\nctx 10% · idle · 30 tps · ttft 1.0s'))
  assert.equal(await runtime.send([]), true)
  assert.equal(await runtime.send('  \n ' as unknown as Bubble), false, 'not a bubble')
  assert.equal(await runtime.send(7 as unknown as Bubble), false)
  assert.equal(bot.sends.length, chunks.length)
})

test('runtime: without an output point, and after stop, send returns false', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  assert.equal(await runtime.send(textBubble('nobody home')), false)
  await emitMessage(bot, c2c())
  await runtime.stop()
  assert.equal(await runtime.send(textBubble('too late')), false)
  assert.equal(bot.sends.length, 0)
})

test('runtime: a rejected or timed-out platform call makes send return false without throwing', async (t) => {
  const rejecting = await startRuntime(t, { bot: { respond: () => Promise.reject(apiError(40054002, 'bot is muted')) } })
  await emitMessage(rejecting.bot, c2c())
  assert.equal(await rejecting.runtime.send(textBubble('a')), false)
  assert.ok(rejecting.logger.entries.some((entry) => entry.level === 'warn' && /发送失败.*code 40054002/.test(entry.message)))

  const hanging = await startRuntime(t, { bot: { respond: () => never() } })
  await emitMessage(hanging.bot, c2c())
  const began = Date.now()
  assert.equal(await hanging.runtime.send(textBubble('b')), false)
  assert.ok(Date.now() - began < 2000, 'bounded by sendTimeoutMs')
})

test('runtime: stop settles an in-flight send with false and ends input', async (t) => {
  const { runtime, bot, core } = await startRuntime(t, { bot: { respond: () => never() } })
  await emitMessage(bot, c2c({ messageId: 'm-1' }))
  const pending = runtime.send(textBubble('in flight'))
  await waitFor(() => bot.sends.length === 1)
  const began = Date.now()
  await runtime.stop()
  assert.equal(await pending, false)
  assert.ok(Date.now() - began < 500)
  await emitMessage(bot, c2c({ messageId: 'm-2' }))
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send(textBubble('after stop')), false)
})

test('runtime: send never calls input', async (t) => {
  let inSend = false
  let callsDuringSend = 0
  const { runtime, bot } = await startRuntime(t, {
    input: () => {
      if (inSend) callsDuringSend += 1
    },
  })
  await emitMessage(bot, c2c())
  inSend = true
  await runtime.send(textBubble('a'))
  await runtime.send(textBubble('b'))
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
    await emitMessage(bot, c2c({ messageId: `m-${code}` }))
    assert.equal(await runtime.send(textBubble('bubble')), true, String(code))
    assert.deepEqual(
      bot.sends.map((call) => call.target.msgId),
      [`m-${code}`, undefined],
    )
    assert.deepEqual(bot.sends[0]!.target, { scope: 'c2c', targetId: 'user-1', msgId: `m-${code}` })
    assert.deepEqual(bot.sends[1]!.target, { scope: 'c2c', targetId: 'user-1' })
    assert.equal(bot.sends[1]!.content, 'bubble')
    assert.ok(logger.entries.some((entry) => /被动回复被平台拒绝.*改发主动消息/.test(entry.message)))
    await runtime.send(textBubble('next bubble'))
    assert.equal(bot.sends[2]!.target.msgId, undefined, 'the anchor is gone')
    await runtime.stop()
  }
})

test('runtime: other rejections do not trigger the active-message fallback', async (t) => {
  const { runtime, bot, logger } = await startRuntime(t, { bot: { respond: () => Promise.reject(apiError(40054002)) } })
  await emitMessage(bot, c2c())
  assert.equal(await runtime.send(textBubble('bubble')), false)
  assert.equal(bot.sends.length, 1)
  assert.equal(logger.entries.some((entry) => /改发主动消息/.test(entry.message)), false)
})

test('runtime: markdown=true sends Markdown; a 40034090 rejection falls back to text for good', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'markdown' ? Promise.reject(apiError(40034090)) : { id: 'ok' })
  const { runtime, bot, logger } = await startRuntime(t, { config: { markdown: true }, bot: { respond } })
  await emitMessage(bot, c2c())
  assert.equal(await runtime.send(textBubble('styled')), true)
  assert.deepEqual(
    bot.sends.map((call) => call.api),
    ['markdown', 'text'],
  )
  assert.equal(bot.sends[1]!.content, 'styled')
  assert.ok(logger.entries.some((entry) => /Markdown 消息被平台拒绝/.test(entry.message)))
  await runtime.send(textBubble('later'))
  assert.equal(bot.sends[2]!.api, 'text', 'no more Markdown attempts')

  const happy = await startRuntime(t, { config: { markdown: true } })
  await emitMessage(happy.bot, c2c())
  await happy.runtime.send(textBubble('styled'))
  assert.equal(happy.bot.sends[0]!.api, 'markdown')
})

test('runtime: the window receipt is plain text even with markdown enabled', async (t) => {
  const { bot } = await startRuntime(t, { config: { markdown: true } })
  await emitMessage(bot, c2c({ content: '/set-window-here' }))
  await waitFor(() => bot.sends.length === 1)
  assert.equal(bot.sends[0]!.api, 'text')
  assert.equal(bot.sends[0]!.content, RECEIPT)
})

test('runtime: after Markdown is rejected on the first chunk, the remaining chunks of the message go out as text', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'markdown' ? Promise.reject(apiError(40034090)) : { id: 'ok' })
  const { runtime, bot, logger } = await startRuntime(t, { config: { markdown: true }, bot: { respond } })
  await emitMessage(bot, c2c())
  const first = `${'x'.repeat(3900)}\n`
  const second = 'y'.repeat(100)
  assert.equal(await runtime.send(textBubble(`${first}${second}`)), true)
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
  await emitMessage(bot, c2c())
  await waitFor(() => logger.entries.some((entry) => /core input failed: core exploded/.test(entry.message)))

  const throwing = await startRuntime(t, {
    input: () => {
      throw new Error('core threw')
    },
  })
  await emitMessage(throwing.bot, c2c())
  assert.ok(throwing.logger.entries.some((entry) => /core input threw: core threw/.test(entry.message)))
})

test('runtime: the dedupe set forgets its oldest ids past 1000 entries', async (t) => {
  const { bot, core } = await startRuntime(t)
  // 1002 ids: m-0 and m-1 have been evicted by the time the loop ends.
  for (let index = 0; index < 1002; index += 1) {
    emit(bot, 'message', {}, c2c({ messageId: `m-${index}`, content: String(index) }))
  }
  await drain()
  emit(bot, 'message', {}, c2c({ messageId: 'm-0', content: 'again' }))
  await drain()
  assert.equal(core.length, 1003, 'm-0 was evicted, so it is processed again')
  await emitMessage(bot, c2c({ messageId: 'm-1', content: 'again' }))
  assert.equal(core.length, 1004, 'm-1 was evicted too')
  await emitMessage(bot, c2c({ messageId: 'm-500', content: 'again' }))
  assert.equal(core.length, 1004, 'm-500 is still remembered')
  assert.equal(core.at(-1), 'again')
})

test('runtime: createBot is asked for the bot with the configured credentials', async () => {
  const bot = createFakeBot()
  const runtime = createRuntime({
    config: { appId: 'id-7', appSecret: 'secret-7', allowedUsers: [], sendTimeoutMs: 10, markdown: false },
    logger: makeLogger(),
    input: () => {},
    stage: async () => '',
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

// ---- inbound media (design §12.3–§12.5, §12.8) ----

test('runtime: a private image is downloaded whole into an image part', async (t) => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5])
  const { bot, bubbles, downloads, fetchCalls } = await startRuntime(t)
  downloads[IMAGE_URL] = bytes
  await emitMessage(bot, c2c({ messageId: 'img-1', content: '', attachments: [IMAGE] }))
  assert.deepEqual(bubbles, [[{ type: 'image', data: bytes, mediaType: 'image/jpeg', name: 'photo.jpg' }]])
  assert.deepEqual(fetchCalls.map((call) => call.url), [IMAGE_URL])
})

test('runtime: a private file streams through stage into a file part; input waits for stage', async (t) => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5])
  let staged = false
  const bubbles: Bubble[] = []
  const { bot, downloads, fetchCalls } = await startRuntime(t, {
    stage: async (name, data) => {
      const chunks: Uint8Array[] = []
      for await (const chunk of data) chunks.push(chunk)
      assert.equal(chunks.length, 2, 'the download stream is handed over as is, two chunks')
      staged = true
      return `/fake/inbound/1-${name}`
    },
    input: (bubble) => {
      assert.equal(staged, true, 'input is called only after stage resolved')
      bubbles.push(bubble)
    },
  })
  downloads[FILE_URL] = bytes
  await emitMessage(bot, c2c({ messageId: 'file-1', content: '', attachments: [FILE] }))
  assert.deepEqual(bubbles, [[{ type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }]])
  assert.deepEqual(fetchCalls.map((call) => call.url), [FILE_URL])
})

test('runtime: text comes first, attachments follow in the platform order', async (t) => {
  const { bot, bubbles, downloads } = await startRuntime(t)
  await emitMessage(bot, c2c({ messageId: 'a', content: '看这个', attachments: [IMAGE] }))
  assert.deepEqual(bubbles[0]!.map((part) => part.type), ['text', 'image'])
  assert.deepEqual(bubbles[0]![0], { type: 'text', text: '看这个' })

  downloads[FILE_URL] = new Uint8Array([9])
  await emitMessage(bot, c2c({ messageId: 'b', content: '', attachments: [IMAGE, FILE] }))
  assert.deepEqual(bubbles[1]!.map((part) => part.type), ['image', 'file'])
  await emitMessage(bot, c2c({ messageId: 'c', content: 'both', attachments: [IMAGE, FILE] }))
  assert.deepEqual(bubbles[2]!.map((part) => part.type), ['text', 'image', 'file'])
})

test('runtime: an attachment without a URL is not downloaded and leaves a placeholder', async (t) => {
  const { bot, bubbles, fetchCalls } = await startRuntime(t)
  await emitMessage(bot, c2c({ messageId: 'a', content: '', attachments: [{ content_type: 'image/png', filename: 'a.png' }] }))
  await emitMessage(bot, c2c({ messageId: 'b', content: '', attachments: [{ content_type: 'file', url: '', filename: 'b.pdf' }] }))
  assert.deepEqual(bubbles, [[{ type: 'text', text: '[图片: 平台不支持下载]' }], [{ type: 'text', text: '[文件 b.pdf: 平台不支持下载]' }]])
  assert.equal(fetchCalls.length, 0)
})

test('runtime: voice and video are never downloaded; they leave one line of text merged with the body', async (t) => {
  const { bot, bubbles, fetchCalls, stageCalls } = await startRuntime(t)
  await emitMessage(bot, c2c({ messageId: 'a', content: '字', attachments: [{ content_type: 'voice', url: 'https://download.test/v.silk' }] }))
  await emitMessage(bot, c2c({ messageId: 'b', content: '', attachments: [{ content_type: 'voice', url: 'https://download.test/v.silk' }] }))
  await emitMessage(bot, c2c({ messageId: 'c', content: '字', attachments: [{ content_type: 'voice', asr_refer_text: '今天天气不错' }] }))
  await emitMessage(bot, c2c({ messageId: 'd', content: '', attachments: [{ content_type: 'voice', asr_refer_text: '  嗯嗯 ' }] }))
  await emitMessage(bot, c2c({ messageId: 'e', content: '看这个', attachments: [{ content_type: 'video/mp4', url: 'https://download.test/v.mp4', filename: 'clip.mp4' }] }))
  await emitMessage(bot, c2c({ messageId: 'f', content: '', attachments: [{ content_type: 'video/mp4', url: 'https://download.test/v.mp4' }] }))
  assert.deepEqual(bubbles, [
    [{ type: 'text', text: '字\n[语音]' }],
    [{ type: 'text', text: '[语音]' }],
    [{ type: 'text', text: '字\n[语音转写] 今天天气不错' }],
    [{ type: 'text', text: '[语音转写] 嗯嗯' }],
    [{ type: 'text', text: '看这个\n[视频]' }],
    [{ type: 'text', text: '[视频]' }],
  ])
  assert.equal(fetchCalls.length, 0)
  assert.equal(stageCalls.length, 0)
})

test('runtime: a failed download leaves a placeholder merged with the text before it; the reason only goes to the log', async (t) => {
  const { bot, bubbles, downloads, logger, fetchCalls } = await startRuntime(t)
  downloads[IMAGE_URL] = new Response('nope', { status: 500 })
  await emitMessage(bot, c2c({ messageId: 'a', content: '看这个', attachments: [IMAGE] }))
  downloads[IMAGE_URL] = new Error('connection reset')
  await emitMessage(bot, c2c({ messageId: 'b', content: '看这个', attachments: [IMAGE] }))
  await emitMessage(bot, c2c({ messageId: 'c', content: '', attachments: [IMAGE] }))
  assert.deepEqual(bubbles, [
    [{ type: 'text', text: '看这个\n[图片: 平台不支持下载]' }],
    [{ type: 'text', text: '看这个\n[图片: 平台不支持下载]' }],
    [{ type: 'text', text: '[图片: 平台不支持下载]' }],
  ])
  assert.ok(logger.entries.some((entry) => entry.level === 'warn' && /inbound image download failed \(download failed with HTTP 500\)/.test(entry.message)))
  assert.ok(logger.entries.some((entry) => entry.level === 'warn' && /inbound image download failed \(connection reset\)/.test(entry.message)))
  assert.equal(fetchCalls.length, 3)

  // Two images, the second one fails: the first stays an image, only the second becomes a placeholder.
  downloads[IMAGE_URL] = PNG
  downloads['https://download.test/broken.png'] = new Error('boom')
  await emitMessage(bot, c2c({ messageId: 'd', content: '', attachments: [IMAGE, { content_type: 'image/png', url: 'https://download.test/broken.png' }] }))
  assert.deepEqual(bubbles[3], [{ type: 'image', data: PNG, mediaType: 'image/jpeg', name: 'photo.jpg' }, { type: 'text', text: '[图片: 平台不支持下载]' }])
})

test('runtime: a file whose download or staging fails leaves a file placeholder', async (t) => {
  const { bot, bubbles, downloads, logger } = await startRuntime(t, {
    stage: async () => {
      throw new Error('disk full')
    },
  })
  downloads[FILE_URL] = new Uint8Array([1])
  await emitMessage(bot, c2c({ messageId: 'a', content: '见附件', attachments: [FILE] }))
  assert.deepEqual(bubbles, [[{ type: 'text', text: '见附件\n[文件 x.pdf: 平台不支持下载]' }]])
  assert.ok(logger.entries.some((entry) => entry.level === 'warn' && /inbound file download failed \(disk full\)/.test(entry.message)))

  downloads['https://download.test/gone.pdf'] = new Response('nope', { status: 404 })
  await emitMessage(bot, c2c({ messageId: 'b', content: '', attachments: [{ content_type: 'file', url: 'https://download.test/gone.pdf' }] }))
  assert.deepEqual(bubbles[1], [{ type: 'text', text: '[文件 file: 平台不支持下载]' }])
  assert.ok(logger.entries.some((entry) => /inbound file download failed \(download failed with HTTP 404\)/.test(entry.message)))
})

test('runtime: a download that does not finish within the per-attachment timeout leaves a placeholder', async (t) => {
  const calls: Array<{ url: string; signal: AbortSignal | undefined }> = []
  const { bot, bubbles, logger } = await startRuntime(t, { fetch: hangingFetch(calls), downloadTimeoutMs: 20 })
  emit(bot, 'message', {}, c2c({ messageId: 'a', content: '看这个', attachments: [IMAGE] }))
  await waitFor(() => bubbles.length === 1)
  assert.deepEqual(bubbles, [[{ type: 'text', text: '看这个\n[图片: 平台不支持下载]' }]])
  assert.equal(calls[0]!.signal?.aborted, true)
  assert.ok(logger.entries.some((entry) => entry.level === 'warn' && /download failed/.test(entry.message)))
})

test('runtime: a reply that quotes an image, a file or text carries them in the quote bubble', async (t) => {
  const { bot, quoteBubbles, bubbles, downloads } = await startRuntime(t)
  const quote = (content: string, attachments?: QqAttachment[]) => ({ refMsgIdx: 'REF', msgElements: [{ message_type: 103, content, attachments }] })
  await emitMessage(bot, c2c({ messageId: 'a', content: '这是什么', ...quote('', [IMAGE]) }))
  assert.deepEqual(quoteBubbles[0], [{ type: 'image', data: PNG, mediaType: 'image/jpeg', name: 'photo.jpg' }])
  assert.deepEqual(bubbles[0], [{ type: 'text', text: '这是什么' }])

  downloads[FILE_URL] = new Uint8Array([7, 7])
  await emitMessage(bot, c2c({ messageId: 'b', content: '看看', ...quote('见附件', [FILE]) }))
  assert.deepEqual(quoteBubbles[1], [{ type: 'text', text: '见附件' }, { type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }])

  downloads[IMAGE_URL] = new Error('gone')
  await emitMessage(bot, c2c({ messageId: 'c', content: 'ok', ...quote('引用', [IMAGE]) }))
  assert.deepEqual(quoteBubbles[2], [{ type: 'text', text: '引用\n[图片: 平台不支持下载]' }])

  await emitMessage(bot, c2c({ messageId: 'd', content: 'ok', ...quote('纯文字') }))
  assert.deepEqual(quoteBubbles[3], [{ type: 'text', text: '纯文字' }])
})

test('runtime: a quoted voice line and an empty quote are handled like the body', async (t) => {
  const { bot, quoteBubbles, bubbles } = await startRuntime(t)
  await emitMessage(bot, c2c({ messageId: 'a', content: 'ok', refMsgIdx: 'REF', msgElements: [{ message_type: 103, content: '', attachments: [{ content_type: 'voice', asr_refer_text: '好的' }] }] }))
  assert.deepEqual(quoteBubbles[0], [{ type: 'text', text: '[语音转写] 好的' }])
  // Nothing quotable (blank text, no attachments): the quote is [], not an empty text bubble.
  await emitMessage(bot, c2c({ messageId: 'b', content: 'ok', refMsgIdx: 'REF', msgElements: [{ message_type: 103, content: '  ' }] }))
  assert.deepEqual(quoteBubbles[1], [])
  assert.deepEqual(bubbles[1], [{ type: 'text', text: 'ok' }])
})

test('runtime: downloads are serialised in arrival order: a slow file does not let a later text overtake it', async (t) => {
  let release: (() => void) | undefined
  const fetch: FetchLike = () => new Promise<Response>((resolve) => { release = () => resolve(new Response(new Uint8Array([1]))) })
  const { bot, core } = await startRuntime(t, { fetch })
  emit(bot, 'message', {}, c2c({ messageId: 'a', content: 'first', attachments: [FILE] }))
  emit(bot, 'message', {}, c2c({ messageId: 'b', content: 'second' }))
  await drain()
  assert.deepEqual(core, [], 'nothing reaches input before the file is in')
  release!()
  await waitFor(() => core.length === 2)
  assert.equal(core[0], 'first\n[文件 x.pdf 未发送]')
  assert.equal(core[1], 'second')
})

test('runtime: nothing is downloaded for a message that a filter rejects', async (t) => {
  const { bot, fetchCalls, stageCalls, bubbles } = await startRuntime(t, { config: { allowedUsers: ['user-1'] } })
  await emitMessage(bot, c2c({ messageId: 'denied', author: { id: 'user-2' }, content: '', attachments: [IMAGE, FILE] }))
  await emitMessage(bot, c2c({ messageId: 'bot', author: { id: 'user-1', isBot: true }, content: '', attachments: [IMAGE] }))
  await emitMessage(bot, c2c({ messageId: 'cmd', content: '/set-window-here', attachments: [IMAGE] }))
  await emitMessage(bot, group({ messageId: 'gm-other', groupOpenid: 'g-other', content: '', attachments: [IMAGE] }))
  assert.equal(fetchCalls.length, 0)
  assert.equal(stageCalls.length, 0)
  assert.deepEqual(bubbles, [])
  await waitFor(() => bot.sends.length === 1)
  assert.equal(bot.sends[0]!.content, RECEIPT, 'the command still pins its chat')
})

test('runtime: once pinned, a message from another chat downloads nothing', async (t) => {
  const { bot, fetchCalls, stageCalls, bubbles } = await startRuntime(t)
  await emitMessage(bot, c2c({ messageId: 'm-1' }))
  await emitMessage(bot, c2c({ messageId: 'm-2', author: { id: 'user-2' }, content: '', attachments: [IMAGE, FILE] }))
  assert.equal(fetchCalls.length, 0)
  assert.equal(stageCalls.length, 0)
  assert.equal(bubbles.length, 1)
})

test('runtime: stop aborts the download in flight; nothing reaches input and nothing is logged', async (t) => {
  const calls: Array<{ url: string; signal: AbortSignal | undefined }> = []
  const { runtime, bot, bubbles, logger } = await startRuntime(t, { fetch: hangingFetch(calls) })
  emit(bot, 'message', {}, c2c({ messageId: 'a', content: '', attachments: [FILE] }))
  await waitFor(() => calls.length === 1)
  await runtime.stop()
  await drain()
  assert.equal(calls[0]!.signal?.aborted, true)
  assert.deepEqual(bubbles, [])
  assert.equal(logger.entries.some((entry) => /download failed/.test(entry.message)), false)
})

// ---- outbound media (design §12.6, §12.8) ----

test('runtime: [text, image, text, file] goes out as four physical messages in order; upload is never passive, the media message is', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  await emitMessage(bot, c2c())
  assert.equal(
    await runtime.send([
      { type: 'text', text: 'before' },
      { type: 'image', path: HELPERS_PATH },
      { type: 'text', text: 'between' },
      { type: 'file', path: HELPERS_PATH, name: 'report.pdf' },
    ]),
    true,
  )
  assert.deepEqual(bot.sends.map((call) => call.api), ['text', 'upload', 'media', 'text', 'upload', 'media'])
  assert.deepEqual(bot.sends.map((call) => call.content), ['before', HELPERS_PATH, '', 'between', HELPERS_PATH, ''])
  assert.deepEqual(bot.sends[1]!.target, { scope: 'c2c', targetId: 'user-1' }, 'upload is scoped by chat only')
  assert.equal(bot.sends[1]!.fileType, 1)
  assert.equal(bot.sends[1]!.fileName, 'helpers.ts', 'an unnamed part uploads under the basename')
  assert.deepEqual(bot.sends[2], { api: 'media', target: { scope: 'c2c', targetId: 'user-1', msgId: 'm-1' }, content: '', fileInfo: 'file_fake' })
  assert.equal(bot.sends[4]!.fileType, 4)
  assert.equal(bot.sends[4]!.fileName, 'report.pdf')
  assert.equal(bot.sends[5]!.fileInfo, 'file_fake')
})

test('runtime: an image part with a name uploads under that name', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  await emitMessage(bot, c2c())
  await runtime.send([{ type: 'image', path: HELPERS_PATH, name: 'plot.png' }])
  assert.equal(bot.sends[0]!.api, 'upload')
  assert.equal(bot.sends[0]!.fileType, 1)
  assert.equal(bot.sends[0]!.fileName, 'plot.png')
})

test('runtime: a rejected upload becomes a text placeholder in place and the send still succeeds', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'upload' ? Promise.reject(apiError(850031)) : { id: 'ok' })
  const { runtime, bot, logger } = await startRuntime(t, { bot: { respond } })
  await emitMessage(bot, c2c())
  assert.equal(await runtime.send([{ type: 'image', path: HELPERS_PATH }, { type: 'text', text: 'after' }]), true)
  assert.deepEqual(
    bot.sends.map((call) => [call.api, call.content]),
    [['upload', HELPERS_PATH], ['text', '[图片 未发送]'], ['text', 'after']],
  )
  assert.ok(logger.entries.some((entry) => entry.level === 'warn' && /send image .* failed \(.*850031.*\); sending a placeholder instead/.test(entry.message)))
})

test('runtime: a media message the platform rejects becomes a placeholder; an anchor rejection resends it actively first', async (t) => {
  const rejecting = await startRuntime(t, { bot: { respond: (call) => (call.api === 'media' ? Promise.reject(apiError(304080)) : { id: 'ok' }) } })
  await emitMessage(rejecting.bot, c2c())
  assert.equal(await rejecting.runtime.send([{ type: 'file', path: HELPERS_PATH, name: 'report.pdf' }]), true)
  assert.deepEqual(
    rejecting.bot.sends.map((call) => call.api === 'text' ? call.content : call.api),
    ['upload', 'media', '[文件 report.pdf 未发送]'],
  )

  const anchorRejecting = await startRuntime(t, { bot: { respond: (call) => (call.api === 'media' && call.target.msgId !== undefined ? Promise.reject(apiError(40034128)) : { id: 'ok' }) } })
  await emitMessage(anchorRejecting.bot, c2c())
  assert.equal(await anchorRejecting.runtime.send([{ type: 'image', path: HELPERS_PATH }]), true)
  assert.deepEqual(anchorRejecting.bot.sends.map((call) => [call.api, call.target.msgId]), [['upload', undefined], ['media', 'm-1'], ['media', undefined]])
  assert.ok(anchorRejecting.logger.entries.some((entry) => /被动回复被平台拒绝.*改发主动消息/.test(entry.message)))
})

test('runtime: an unreadable, empty or oversized part is replaced without any request', async (t) => {
  const { runtime, bot, logger } = await startRuntime(t)
  await emitMessage(bot, c2c())
  const empty = await tempFile(t, 0)
  const huge = await tempFile(t, 201 * 1024 * 1024)
  assert.equal(await runtime.send([{ type: 'file', path: '/nonexistent/dir/x.pdf', name: 'x.pdf' }]), true)
  assert.equal(await runtime.send([{ type: 'image', path: empty }]), true)
  assert.equal(await runtime.send([{ type: 'file', path: huge, name: 'big.bin' }]), true)
  assert.deepEqual(bot.sends.map((call) => call.content), ['[文件 x.pdf 未发送]', '[图片 未发送]', '[文件 big.bin 未发送]'])
  assert.ok(bot.sends.every((call) => call.api === 'text'))
  assert.ok(logger.entries.some((entry) => /send file .*x\.pdf failed \(ENOENT/.test(entry.message)))
  assert.ok(logger.entries.some((entry) => /file is empty/.test(entry.message)))
})

test('runtime: an upload that does not finish within the per-part timeout becomes a placeholder and the send continues', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'upload' ? never() : { id: 'ok' })
  const { runtime, bot, logger } = await startRuntime(t, { bot: { respond }, uploadTimeoutMs: 20 })
  await emitMessage(bot, c2c())
  const began = Date.now()
  assert.equal(await runtime.send([{ type: 'image', path: HELPERS_PATH }, { type: 'text', text: 'after' }]), true)
  assert.ok(Date.now() - began < 2000)
  assert.deepEqual(bot.sends.map((call) => call.api), ['upload', 'text', 'text'])
  assert.equal(bot.sends[1]!.content, '[图片 未发送]')
  assert.ok(logger.entries.some((entry) => /upload timeout/.test(entry.message)))
})

test('runtime: the send fails only when the placeholder text itself cannot be sent', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'upload' || call.api === 'text' ? Promise.reject(apiError(40054002)) : { id: 'ok' })
  const { runtime, bot } = await startRuntime(t, { bot: { respond } })
  await emitMessage(bot, c2c())
  assert.equal(await runtime.send([{ type: 'image', path: HELPERS_PATH }]), false)
  assert.deepEqual(bot.sends.map((call) => call.api), ['upload', 'text'])
})

test('runtime: media messages never go out as Markdown', async (t) => {
  const { runtime, bot } = await startRuntime(t, { config: { markdown: true } })
  await emitMessage(bot, c2c())
  await runtime.send([{ type: 'text', text: 'look' }, { type: 'image', path: HELPERS_PATH }])
  assert.deepEqual(bot.sends.map((call) => call.api), ['markdown', 'upload', 'media'])
})

test('runtime: stop abandons an upload in flight: send is false at once and the between-chunks hook stops the rest', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'upload' ? never() : { id: 'ok' })
  const { runtime, bot, logger } = await startRuntime(t, { bot: { respond } })
  await emitMessage(bot, c2c())
  const pending = runtime.send([{ type: 'file', path: HELPERS_PATH }])
  await waitFor(() => bot.sends.length === 1)
  const began = Date.now()
  await runtime.stop()
  assert.equal(await pending, false)
  assert.ok(Date.now() - began < 500)
  assert.throws(() => bot.sends[0]!.onProgress!(), /stopped/)
  assert.equal(logger.entries.some((entry) => /sending a placeholder instead/.test(entry.message)), false, 'stopping is not a failure')
})

test('runtime: a media message cut short by stop does not send a placeholder afterwards', async (t) => {
  const respond = (call: SendCall): unknown => (call.api === 'media' ? never() : { id: 'ok' })
  const { runtime, bot } = await startRuntime(t, { bot: { respond }, config: { sendTimeoutMs: 10_000 } })
  await emitMessage(bot, c2c())
  const pending = runtime.send([{ type: 'image', path: HELPERS_PATH }])
  await waitFor(() => bot.sends.length === 2)
  await runtime.stop()
  assert.equal(await pending, false)
  assert.deepEqual(bot.sends.map((call) => call.api), ['upload', 'media'])
})

test('runtime: a bubble ending in media has its footer text sent as its own message', async (t) => {
  const { runtime, bot } = await startRuntime(t)
  await emitMessage(bot, c2c())
  await runtime.send([{ type: 'image', path: HELPERS_PATH }, { type: 'text', text: 'ctx 10% · idle' }])
  assert.deepEqual(
    bot.sends.map((call) => [call.api, call.content]),
    [['upload', HELPERS_PATH], ['media', ''], ['text', 'ctx 10% · idle']],
  )
})
