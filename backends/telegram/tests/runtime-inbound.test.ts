import assert from 'node:assert/strict'
import test from 'node:test'

import type { BubblePart } from '../../../src/backends.js'
import { textBubble } from '../../shared/src/bubble.js'
import type { TelegramUpdate } from '../src/api.js'
import { BOT, apiError, commandEntity, downloadBytes, fail, groupUpdate, ok, mentionEntity, privateUpdate, settle, startFixture, textMentionEntity, type TestHooks } from './helpers.js'

const RECEIPT = '[窗口] 已固定在此处。'
const say = textBubble

/** A started fixture whose window is pinned to private chat 500 by "hello". */
async function pinned(t: TestHooks, options: Parameters<typeof startFixture>[1] = {}) {
  const fx = await startFixture(t, options)
  fx.api.push(privateUpdate({ text: 'hello' }))
  await settle()
  return fx
}

// ---------------------------------------------------------------- 入站过滤

test('runtime: a private message reaches input once and is logged with the sender id', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ text: 'hello\nthere' }))
  await settle()
  assert.deepEqual(fx.inputs, ['hello\nthere'])
  assert.ok(fx.logger.infos().some((message) => /accepted private message from user 1001$/.test(message)))
})

test('runtime: group messages need a real address: mention, text_mention, command, or a reply to the bot', async (t) => {
  const fx = await startFixture(t)
  const mentioned = `@${BOT.username} one`
  const named = 'Dsh Bot two'
  fx.api.push(groupUpdate({ updateId: 10, text: mentioned, entities: [mentionEntity(mentioned)] }))
  fx.api.push(groupUpdate({ updateId: 11, text: named, entities: [textMentionEntity(named, 'Dsh Bot', { id: BOT.id, is_bot: true })] }))
  fx.api.push(groupUpdate({ updateId: 12, text: `/three@${BOT.username}`, entities: [commandEntity(`/three@${BOT.username}`)] }))
  fx.api.push(groupUpdate({ updateId: 13, text: 'four', entities: [], message: { reply_to_message: { message_id: 1, chat: { id: -100500, type: 'supergroup' }, from: { id: BOT.id, is_bot: true } } } }))
  await settle()
  assert.deepEqual(fx.inputs, ['one', 'two', '/three', 'four'])
})

test('runtime: a group message without an address never reaches input', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(groupUpdate({ updateId: 10, text: `hey @${BOT.username}`, entities: [] }))
  fx.api.push(groupUpdate({ updateId: 11, text: 'plain text', entities: [] }))
  fx.api.push(groupUpdate({ updateId: 12, text: `@${BOT.username}`, entities: [mentionEntity(`@${BOT.username}`)] }))
  fx.api.push(groupUpdate({ updateId: 13, text: null }))
  await settle()
  assert.deepEqual(fx.inputs, [])
})

test('runtime: bots, edited messages and service messages never reach input', async (t) => {
  const fx = await startFixture(t)
  fx.api.push({ update_id: 10, message: { ...privateUpdate({ text: 'x' }).message!, from: { id: 999, is_bot: true, first_name: 'B' } } })
  fx.api.push({ update_id: 11, edited_message: privateUpdate({ text: 'edited' }).message } as unknown as TelegramUpdate)
  fx.api.push(privateUpdate({ updateId: 12, text: null, message: { new_chat_members: [] } as unknown as TelegramUpdate['message'] }))
  await settle()
  assert.deepEqual(fx.inputs, [])
})

test('runtime: a batch of updates is delivered in order, one call per bubble', async (t) => {
  const fx = await startFixture(t)
  fx.api.push([privateUpdate({ updateId: 10, text: 'a' }), privateUpdate({ updateId: 11, text: 'b\nc' }), privateUpdate({ updateId: 12, text: 'd' })])
  await settle()
  assert.deepEqual(fx.inputs, ['a', 'b\nc', 'd'])
})

test('runtime: a reply carries a quote block before the body, in one call', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({
    text: 'why?',
    message: { reply_to_message: { message_id: 9, chat: { id: 500, type: 'private' }, text: 'because' } },
  }))
  await settle()
  assert.deepEqual(fx.inputs, ['why?'])
  assert.deepEqual(fx.quotes, ['because']) // 引用作为独立气泡交给核心，不加 > 
})

test('runtime: users outside allowedUsers are ignored and their id is logged', async (t) => {
  const fx = await startFixture(t, { config: { allowedUsers: ['1001'] } })
  fx.api.push(privateUpdate({ updateId: 10, fromId: 2002, text: 'let me in' }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.ok(fx.logger.warns().some((message) => /ignored message from user 2002: not in allowedUsers/.test(message)))
})

test('runtime: a message sent on behalf of a chat is rejected when allowedUsers is set', async (t) => {
  const fx = await startFixture(t, { config: { allowedUsers: ['1087968824'] } })
  fx.api.push(groupUpdate({
    updateId: 10,
    text: 'thanks',
    entities: [],
    message: {
      sender_chat: { id: -100500, type: 'supergroup' },
      from: { id: 1087968824, is_bot: false, first_name: 'Group' },
      reply_to_message: { message_id: 1, chat: { id: -100500, type: 'supergroup' }, from: { id: BOT.id, is_bot: true } },
    },
  }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.ok(fx.logger.warns().some((message) => /ignored message from a chat/.test(message)))
})

// ---------------------------------------------------------------- 窗口固定

test('runtime: the first valid message pins the output point to its chat', async (t) => {
  const fx = await startFixture(t)
  assert.equal(await fx.runtime.send(say('too early')), false)
  fx.api.push(privateUpdate({ text: 'hello' }))
  await settle()
  assert.equal(await fx.runtime.send(say('reply')), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 500)
  assert.equal(fx.api.state.sendCalls.at(-1)?.messageThreadId, null)
})

test('runtime: once pinned, messages from other chats are ignored silently', async (t) => {
  const fx = await pinned(t)
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, fromId: 2002, text: 'elsewhere' }))
  await settle()
  assert.deepEqual(fx.inputs, ['hello'])
  assert.equal(fx.logger.warns().length, 0)
  assert.equal(await fx.runtime.send(say('reply')), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 500)
})

test('runtime: /set-window-here re-pins from any chat and the receipt goes to that chat', async (t) => {
  const fx = await pinned(t)
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, fromId: 2002, messageId: 77, text: '/set-window-here' }))
  await settle()
  assert.deepEqual(fx.inputs, ['hello'])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text]), [[600, RECEIPT]])
  assert.equal(await fx.runtime.send(say('reply')), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 600)
})

test('runtime: /set-window-here in a group is the command when addressed to the bot', async (t) => {
  const fx = await startFixture(t)
  const command = `/set-window-here@${BOT.username}`
  fx.api.push(groupUpdate({ updateId: 10, messageId: 77, text: command, entities: [commandEntity(command)], message: { is_topic_message: true, message_thread_id: 42 } }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text, call.messageThreadId]), [[-100500, RECEIPT, 42]])
  // A bare command in a group is not addressed to the bot and changes nothing.
  fx.api.push(groupUpdate({ updateId: 11, text: '/set-window-here', entities: [commandEntity('/set-window-here')] }))
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 1)
})

test('runtime: /set-window-here with arguments, extra text or another case is ordinary input', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: '/set-window-here now' }))
  fx.api.push(privateUpdate({ updateId: 11, text: 'please /set-window-here' }))
  fx.api.push(privateUpdate({ updateId: 12, text: '/Set-Window-Here' }))
  await settle()
  assert.deepEqual(fx.inputs, ['/set-window-here now', 'please /set-window-here', '/Set-Window-Here'])
  assert.equal(fx.api.state.sendCalls.length, 0)
})

test('runtime: /set-window-here as a reply to another message is still the command', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({
    updateId: 10,
    messageId: 77,
    text: '/set-window-here',
    message: { reply_to_message: { message_id: 9, chat: { id: 500, type: 'private' }, text: 'do it here' } },
  }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), [RECEIPT])
})

test('runtime: a user-typed quote line stays part of the body and is not a command', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: '> /set-window-here' }))
  await settle()
  assert.deepEqual(fx.inputs, ['> /set-window-here'])
  assert.equal(fx.api.state.sendCalls.length, 0)
})

test('runtime: two topics of one group are two windows', async (t) => {
  const fx = await startFixture(t)
  const body = `@${BOT.username} hi`
  const topic = (updateId: number, threadId: number) => groupUpdate({
    updateId,
    text: body,
    entities: [mentionEntity(body)],
    message: { is_topic_message: true, message_thread_id: threadId },
  })
  fx.api.push(topic(10, 1))
  await settle()
  assert.deepEqual(fx.inputs, ['hi'])
  fx.api.push(topic(11, 2))
  await settle()
  assert.deepEqual(fx.inputs, ['hi'])
  assert.equal(await fx.runtime.send(say('reply')), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.messageThreadId, 1)
})

test('runtime: a command from a user outside allowedUsers neither pins nor gets a receipt', async (t) => {
  const fx = await startFixture(t, { config: { allowedUsers: ['1001'] } })
  fx.api.push(privateUpdate({ updateId: 10, fromId: 2002, text: '/set-window-here' }))
  await settle()
  assert.equal(fx.api.state.sendCalls.length, 0)
  assert.equal(await fx.runtime.send(say('reply')), false)
  fx.api.push(privateUpdate({ updateId: 11, fromId: 1001, text: 'mine' }))
  await settle()
  assert.deepEqual(fx.inputs, ['mine'])
})

test('runtime: a message that is empty after stripping the bot mention does not pin', async (t) => {
  const fx = await startFixture(t)
  const only = `@${BOT.username}`
  fx.api.push(groupUpdate({ updateId: 10, text: only, entities: [mentionEntity(only)] }))
  await settle()
  assert.equal(await fx.runtime.send(say('reply')), false)
})

test('runtime: a bare @bot replying to a message is input as an empty bubble plus the quote, and pins', async (t) => {
  const fx = await startFixture(t)
  const only = `@${BOT.username}`
  fx.api.push(groupUpdate({
    updateId: 10,
    text: only,
    entities: [mentionEntity(only)],
    message: { reply_to_message: { message_id: 9, chat: { id: -100500, type: 'supergroup' }, text: 'q' } },
  }))
  await settle()
  assert.deepEqual(fx.bubbles, [[]])
  assert.deepEqual(fx.quotes, ['q'])
  assert.equal(await fx.runtime.send(say('reply')), true, 'the quoted message alone is a valid input')
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, -100500)
})

test('runtime: repeating the command in the pinned window pins again and still replies', async (t) => {
  const fx = await pinned(t)
  fx.api.push(privateUpdate({ updateId: 10, text: '/set-window-here' }))
  await settle()
  assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), [RECEIPT])
  assert.equal(await fx.runtime.send(say('reply')), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 500)
})

// ---------------------------------------------------------------- 回执

test('runtime: the receipt quotes the command message only with outboundQuote last-input', async (t) => {
  const fx = await pinned(t, { config: { outboundQuote: 'last-input' } })
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, messageId: 77, text: '/set-window-here' }))
  await settle()
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.chatId, call.text, call.replyToMessageId]), [[600, RECEIPT, 77]])
})

test('runtime: a receipt that cannot be sent only logs; the pin stays', async (t) => {
  const fx = await startFixture(t, { apiOptions: { send: (_call, index) => (index === 0 ? fail(403) : ok(_call, index)) } })
  fx.api.push(privateUpdate({ updateId: 10, chatId: 600, messageId: 77, text: '/set-window-here' }))
  await settle()
  assert.ok(fx.logger.warns().some((message) => /window receipt was not delivered/.test(message)))
  assert.equal(await fx.runtime.send(say('reply')), true)
  assert.equal(fx.api.state.sendCalls.at(-1)?.chatId, 600)
})

test('runtime: the receipt never reaches input and has no quote of its own', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({
    updateId: 10,
    messageId: 77,
    text: '/set-window-here',
    message: { reply_to_message: { message_id: 9, chat: { id: 500, type: 'private' }, text: 'quoted' } },
  }))
  await settle()
  assert.deepEqual(fx.inputs, [])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => [call.text, call.replyToMessageId]), [[RECEIPT, null]])
})

// ---------------------------------------------------------------- 入站媒体（§11.4）

const PHOTO = [{ file_id: 'p1', width: 100, height: 100, file_size: 5 }]
const DOC = { file_id: 'd1', file_unique_id: 'u1', file_name: 'notes.txt', mime_type: 'text/plain', file_size: 9 }
const image = (data: Uint8Array, mediaType = 'image/jpeg'): BubblePart => ({ type: 'image', data, mediaType })

test('runtime: a photo arrives as image bytes downloaded through getFile and the file endpoint', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: null, message: { photo: PHOTO } }))
  await settle()
  assert.deepEqual(fx.api.state.getFileCalls, ['p1'])
  assert.deepEqual(fx.api.state.downloadCalls, ['documents/p1'])
  assert.deepEqual(fx.bubbles, [[image(downloadBytes('documents/p1'))]])
  assert.equal(fx.quotes[0], '')
  assert.equal(fx.stageCalls.length, 0)
})

test('runtime: a document is staged from the download stream and reaches input only after stage resolved', async (t) => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const fx = await startFixture(t, { stage: async (name, data) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of data) chunks.push(chunk)
    await gate
    return `/staged/${name}`
  } })
  fx.api.push(privateUpdate({ updateId: 10, text: null, message: { document: DOC } }))
  await settle()
  assert.equal(fx.bubbles.length, 0) // input waits for the staged path
  release()
  await fx.nextInput()
  assert.deepEqual(fx.bubbles, [[{ type: 'file', path: '/staged/notes.txt', name: 'notes.txt' }]])
})

test('runtime: the fake stage sees the download stream as chunks, unbuffered by the backend', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: null, message: { document: DOC } }))
  await settle()
  assert.equal(fx.stageCalls.length, 1)
  assert.equal(fx.stageCalls[0]!.name, 'notes.txt')
  assert.equal(fx.stageCalls[0]!.chunks.length, 2)
  assert.deepEqual(Buffer.concat(fx.stageCalls[0]!.chunks), Buffer.from(downloadBytes('documents/d1')))
  assert.deepEqual(fx.bubbles, [[{ type: 'file', path: '/fake/inbound/1-notes.txt', name: 'notes.txt' }]])
})

test('runtime: a caption is the text before the media; a media group stays separate messages', async (t) => {
  const fx = await startFixture(t)
  fx.api.push([
    privateUpdate({ updateId: 10, messageId: 10, text: null, message: { photo: PHOTO, caption: 'first', media_group_id: '7' } }),
    privateUpdate({ updateId: 11, messageId: 11, text: null, message: { photo: [{ file_id: 'p2', file_size: 6 }], media_group_id: '7' } }),
    privateUpdate({ updateId: 12, messageId: 12, text: null, message: { photo: [{ file_id: 'p3', file_size: 6 }], caption: 'third', media_group_id: '7' } }),
  ])
  await settle()
  assert.deepEqual(fx.bubbles, [
    [{ type: 'text', text: 'first' }, image(downloadBytes('documents/p1'))],
    [image(downloadBytes('documents/p2'))],
    [{ type: 'text', text: 'third' }, image(downloadBytes('documents/p3'))],
  ])
  assert.deepEqual(fx.inputs, ['first\n[图片 未发送]', '[图片 未发送]', 'third\n[图片 未发送]'])
})

test('runtime: a document with an image MIME type is an image; unsupported media yield only their caption', async (t) => {
  const fx = await startFixture(t)
  fx.api.push([
    privateUpdate({ updateId: 10, text: null, message: { document: { file_id: 'png', file_name: 'dot.png', mime_type: 'image/png', file_size: 3 } } }),
    privateUpdate({ updateId: 11, text: null, message: { voice: { file_id: 'v', duration: 1 }, caption: 'listen' } as unknown as Partial<TelegramUpdate['message']> }),
    privateUpdate({ updateId: 12, text: null, message: { animation: { file_id: 'a' }, document: { file_id: 'a', mime_type: 'image/gif' } } }),
  ])
  await settle()
  assert.deepEqual(fx.bubbles, [
    [{ type: 'image', data: downloadBytes('documents/png'), mediaType: 'image/png', name: 'dot.png' }],
    [{ type: 'text', text: 'listen' }],
  ])
  assert.deepEqual(fx.api.state.getFileCalls, ['png'])
})

test('runtime: a reply to a photo quotes it as a bubble; an external reply is downloaded the same way', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: 'what is this', message: { reply_to_message: { message_id: 9, chat: { id: 500, type: 'private' }, photo: PHOTO } } }))
  fx.api.push(privateUpdate({ updateId: 11, text: 'and this', message: { external_reply: { photo: [{ file_id: 'p9', file_size: 2 }], caption: 'elsewhere' } } }))
  await settle()
  assert.deepEqual(fx.quoteBubbles, [
    [image(downloadBytes('documents/p1'))],
    [{ type: 'text', text: 'elsewhere' }, image(downloadBytes('documents/p9'))],
  ])
  assert.deepEqual(fx.quotes, ['[图片 未发送]', 'elsewhere\n[图片 未发送]'])
})

test('runtime: a download behind a slow one does not let a later text message overtake it', async (t) => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const fx = await startFixture(t, {
    apiOptions: {
      downloads: {
        'documents/d1': async () => {
          await gate
          return (async function* () { yield new Uint8Array([1]) })()
        },
      },
    },
  })
  fx.api.push([privateUpdate({ updateId: 10, text: null, message: { document: DOC } }), privateUpdate({ updateId: 11, text: 'later' })])
  await settle()
  assert.deepEqual(fx.api.state.getFileCalls, ['d1'])
  assert.deepEqual(fx.bubbles, []) // the text waits behind the download
  release()
  await fx.nextInput()
  await fx.nextInput()
  assert.deepEqual(fx.inputs, ['[文件 notes.txt 未发送]', 'later'])
})

test('runtime: a download that fails becomes a line of text; the rest of the message is untouched', async (t) => {
  const fx = await startFixture(t, {
    apiOptions: {
      files: { big: new Error('telegram getFile failed (HTTP 400): Bad Request: file is too big'), nopath: { file_id: 'nopath' } },
      downloads: { 'documents/broken': new Error('telegram file download failed (HTTP 404)') },
    },
  })
  fx.api.push([
    privateUpdate({ updateId: 10, text: null, message: { document: { ...DOC, file_id: 'big' }, caption: 'see this' } }),
    privateUpdate({ updateId: 11, text: null, message: { document: { ...DOC, file_id: 'nopath', file_name: 'x.bin' } } }),
    privateUpdate({ updateId: 12, text: null, message: { photo: [{ file_id: 'broken', file_size: 1 }], caption: 'a photo' } }),
  ])
  await settle()
  assert.deepEqual(fx.bubbles, [
    [{ type: 'text', text: 'see this\n[文件 notes.txt: 平台不支持下载]' }],
    [{ type: 'text', text: '[文件 x.bin: 平台不支持下载]' }],
    [{ type: 'text', text: 'a photo\n[图片: 平台不支持下载]' }],
  ])
  assert.ok(fx.logger.warns().some((message) => /inbound file download failed \(telegram getFile failed \(HTTP 400\): Bad Request: file is too big\)/.test(message)))
  assert.ok(fx.logger.warns().some((message) => /inbound file download failed \(getFile returned no file_path\)/.test(message)))
  assert.ok(fx.logger.warns().some((message) => /inbound image download failed \(telegram file download failed \(HTTP 404\)\)/.test(message)))
})

test('runtime: a stage that rejects is a download failure too', async (t) => {
  const fx = await startFixture(t, { stage: async () => { throw new Error('disk full') } })
  fx.api.push(privateUpdate({ updateId: 10, text: null, message: { document: DOC } }))
  await settle()
  assert.deepEqual(fx.bubbles, [[{ type: 'text', text: '[文件 notes.txt: 平台不支持下载]' }]])
  assert.ok(fx.logger.warns().some((message) => /inbound file download failed \(disk full\)/.test(message)))
})

test('runtime: a file the platform declares too big to download is not even requested', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: null, message: { document: { ...DOC, file_size: 21 * 1024 * 1024 } } }))
  await settle()
  assert.deepEqual(fx.api.state.getFileCalls, [])
  assert.deepEqual(fx.bubbles, [[{ type: 'text', text: '[文件 notes.txt: 平台不支持下载]' }]])
  assert.ok(fx.logger.warns().some((message) => /file is 22020096 bytes/.test(message)))
})

test('runtime: nothing is downloaded for a message that a filter drops', async (t) => {
  const fx = await startFixture(t, { config: { allowedUsers: ['1001'] } })
  fx.api.push(privateUpdate({ updateId: 10, fromId: 2002, text: null, message: { photo: PHOTO } }))      // not allowed
  fx.api.push(groupUpdate({ updateId: 11, text: null, entities: [], message: { photo: PHOTO, caption: 'unaddressed' } })) // not addressed
  await settle()
  fx.api.push(privateUpdate({ updateId: 12, text: 'hello' }))                                         // pins chat 500
  await settle()
  fx.api.push(privateUpdate({ updateId: 13, chatId: 600, text: null, message: { photo: PHOTO } }))     // other window
  fx.api.push(privateUpdate({ updateId: 14, messageId: 77, chatId: 600, text: null, message: { photo: PHOTO, caption: '/set-window-here' } }))
  await settle()
  assert.deepEqual(fx.api.state.getFileCalls, [])
  assert.deepEqual(fx.api.state.sendCalls.map((call) => call.text), [RECEIPT])
  assert.deepEqual(fx.inputs, ['hello'])
})

test('runtime: a media message from an allowed user with a document still counts as input', async (t) => {
  const fx = await startFixture(t, { config: { allowedUsers: ['1001'] } })
  fx.api.push(privateUpdate({ updateId: 10, text: null, message: { document: DOC } }))
  await settle()
  assert.deepEqual(fx.api.state.getFileCalls, ['d1'])
  assert.equal(fx.bubbles.length, 1)
})

test('runtime: stop during a download aborts it and nothing reaches input', async (t) => {
  const fx = await startFixture(t, {
    // Like a real fetch, the download fails only once the runtime aborts it.
    apiOptions: { downloads: { 'documents/d1': (signal) => new Promise<never>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(apiError(undefined, undefined, 'telegram file download request aborted')), { once: true })
    }) } },
  })
  fx.api.push(privateUpdate({ updateId: 10, text: null, message: { document: DOC } }))
  await settle()
  assert.deepEqual(fx.api.state.downloadCalls, ['documents/d1'])
  await fx.runtime.stop()
  await settle()
  assert.deepEqual(fx.bubbles, [])
  assert.ok(fx.logger.warns().some((message) => /inbound file download failed \(telegram file download request aborted\)/.test(message)))
})
