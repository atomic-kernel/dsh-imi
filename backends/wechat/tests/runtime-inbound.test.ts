import { textBubble } from '../../shared/src/bubble.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'

import {
  BOT_ID, KEY, OWNER, OTHER, ciphertextOf, createTestRuntime, deliver, downloadUrlOf, eventually, fileItem, imageItem, userMessage, videoItem,
} from './helpers.js'
import type { TestRuntime } from './helpers.js'
import { DOWNLOAD_FILE_MAX_BYTES } from '../src/runtime.js'

/** A started runtime: polling is pending, nothing is pinned yet. */
async function started(t: TestContext, options: Parameters<typeof createTestRuntime>[1] = {}): Promise<TestRuntime> {
  const harness = await createTestRuntime(t, options)
  await harness.runtime.start()
  return harness
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 0x5a)])
const PDF = Buffer.alloc(5_000, 0x11)
const bytesOf = (data: Uint8Array): Buffer => Buffer.from(data.buffer, data.byteOffset, data.byteLength)

/** A download whose response headers arrive at once but whose body never ends until `release` is called; like fetch, an abort errors the body. */
function heldDownload(): { script: (init?: RequestInit) => Response; release: () => void } {
  let release: () => void = () => {}
  const script = (init?: RequestInit): Response => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        release = () => {
          try {
            controller.enqueue(ciphertextOf(PDF))
            controller.close()
          } catch {
            // the stream was cancelled or errored meanwhile (abort, timeout): nothing to release
          }
        }
        init?.signal?.addEventListener('abort', () => {
          try {
            controller.error(new DOMException('This operation was aborted', 'AbortError'))
          } catch {
            // already closed
          }
        }, { once: true })
      }
    })
    return new Response(body, { status: 200 })
  }
  return { script, release: () => release() }
}

test('inbound: a private text message reaches input once, verbatim, with an info log', async (t) => {
  const h = await started(t)
  await deliver(h, userMessage({ text: '你好\n第二行' }))
  assert.deepEqual(h.inputs, ['你好\n第二行'])
  assert.equal(h.warn.length, 0)
  assert.match(h.info.at(-1)!, /accepted message from user owner@im\.wechat$/)
})

test('inbound: voice transcripts count as text; an empty message, a blank transcript or whitespace text is ignored', async (t) => {
  const h = await started(t)
  await deliver(h,
    userMessage({ text: undefined, voiceText: '语音转写内容' }),
    userMessage({ text: undefined, voiceText: '  ' }),
    userMessage({ text: ' \n\t ' }),
    userMessage({ items: [] }),
    userMessage({}),
    userMessage({ text: '最后一条' }),
  )
  assert.deepEqual(h.inputs, ['语音转写内容', '最后一条'])
  assert.equal(h.fetchCalls.length, 0)
})

test('inbound: a private image is downloaded, decrypted and handed over as one image part; it pins the window', async (t) => {
  const h = await started(t)
  h.downloads.set(downloadUrlOf('img'), ciphertextOf(PNG))
  await deliver(h, userMessage({ items: [imageItem({ encryptQueryParam: 'img' })], contextToken: 'ctx-img' }))
  assert.equal(h.bubbles.length, 1)
  assert.deepEqual(Object.keys(h.bubbles[0]![0]!).sort(), ['data', 'type'], 'no mediaType (the core sniffs) and no name')
  assert.equal(h.bubbles[0]![0]!.type, 'image')
  assert.deepEqual(bytesOf((h.bubbles[0]![0] as { data: Uint8Array }).data), PNG)
  assert.equal(h.fetchCalls.length, 1)
  assert.equal(h.fetchCalls[0]!.url, downloadUrlOf('img'))
  assert.equal(h.fetchCalls[0]!.init?.method, 'GET')
  assert.equal(h.fetchCalls[0]!.init?.headers, undefined, 'a CDN download carries no credentials')
  assert.equal(h.fetchCalls[0]!.init?.redirect, 'error')
  assert.equal(await h.runtime.send(textBubble('reply to the image')), true, 'a pure image is a valid input: the window is pinned')
  assert.equal(h.fake.sent[0]!.toUserId, OWNER)
  assert.equal(h.fake.sent[0]!.contextToken, 'ctx-img')
})

test('inbound: a private file is decrypted as a stream into the core stage and handed over as a file part', async (t) => {
  const h = await started(t)
  h.downloads.set(downloadUrlOf('doc'), ciphertextOf(PDF))
  await deliver(h, userMessage({ items: [fileItem({ encryptQueryParam: 'doc', fileName: '报告.pdf', len: String(PDF.length) })] }))
  assert.deepEqual(h.bubbles[0], [{ type: 'file', path: '/fake/inbound/1-报告.pdf', name: '报告.pdf' }])
  assert.equal(h.stageCalls.length, 1)
  assert.equal(h.stageCalls[0]!.name, '报告.pdf')
  assert.ok(h.stageCalls[0]!.chunks.length >= 2, `the download stream is passed through chunk by chunk, got ${h.stageCalls[0]!.chunks.length}`)
  assert.deepEqual(Buffer.concat(h.stageCalls[0]!.chunks), PDF)
  assert.equal(h.fetchCalls[0]!.url, downloadUrlOf('doc'))
  // A file without file_name gets the fallback name and no name on the part
  h.downloads.set(downloadUrlOf('anon'), ciphertextOf('x'))
  await deliver(h, userMessage({ items: [fileItem({ encryptQueryParam: 'anon', fileName: null })] }))
  assert.deepEqual(h.bubbles[1], [{ type: 'file', path: '/fake/inbound/2-file' }])
  assert.equal(h.stageCalls[1]!.name, 'file')
})

test('inbound: text comes first, media follow in item_list order; a video is announced, never downloaded', async (t) => {
  const h = await started(t)
  h.downloads.set(downloadUrlOf('a'), ciphertextOf(PNG))
  h.downloads.set(downloadUrlOf('b'), ciphertextOf(PDF))
  await deliver(h,
    userMessage({ text: '看这个', items: [imageItem({ encryptQueryParam: 'a' })] }),
    userMessage({ items: [fileItem({ encryptQueryParam: 'b', fileName: 'b.bin' }), videoItem()] }),
    userMessage({ items: [videoItem()] }),
    userMessage({ text: '一段视频', items: [videoItem()] }),
  )
  assert.deepEqual(h.bubbles.map((bubble) => bubble.map((part) => part.type)), [['text', 'image'], ['file', 'text'], ['text'], ['text']])
  assert.deepEqual(h.bubbles[1]!.at(-1), { type: 'text', text: '[视频]' })
  assert.deepEqual(h.bubbles[2], [{ type: 'text', text: '[视频]' }])
  assert.deepEqual(h.bubbles[3], [{ type: 'text', text: '一段视频\n[视频]' }])
  assert.equal(h.fetchCalls.length, 2, 'the video is not fetched')
  assert.equal(h.fetchCalls[1]!.url, downloadUrlOf('b'))
})

test('inbound: media without a usable URL or key is a placeholder and nothing is downloaded', async (t) => {
  const h = await started(t)
  await deliver(h,
    userMessage({ text: '看这张图', items: [{ type: 2, image_item: { media: {} } }] }),
    userMessage({ items: [imageItem({ aeskey: null, aesKey: null })] }),
    userMessage({ items: [imageItem({ aeskey: 'zz', aesKey: 'not base64!' })] }),
    userMessage({ items: [imageItem({ fullUrl: 'https://evil.example.com/c2c/download', encryptQueryParam: null })] }),
    userMessage({ items: [imageItem({ fullUrl: 'http://novac2c.cdn.weixin.qq.com/c2c/download', encryptQueryParam: 'would-work' })] }),
    userMessage({ items: [{ type: 2, image_item: {} }] }),
  )
  assert.equal(h.fetchCalls.length, 0)
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: '看这张图\n[图片: 平台不支持下载]' }])
  assert.deepEqual(h.bubbles[1], [{ type: 'text', text: '[图片: 平台不支持下载]' }], 'a pure image that cannot be downloaded is still an input')
  for (const bubble of h.bubbles.slice(2, 5)) assert.deepEqual(bubble, [{ type: 'text', text: '[图片: 平台不支持下载]' }])
  assert.equal(h.warn.filter((line) => line.includes('download failed')).length, 6)
  assert.equal(await h.runtime.send(textBubble('pinned by the first placeholder')), true)
})

test('inbound: a failing download, decryption or stage leaves a placeholder with the reason in the log; an oversized file is not fetched', async (t) => {
  const h = await started(t)
  const url = downloadUrlOf('x')
  h.downloads.set(downloadUrlOf('http'), new Response('nope', { status: 500 }))
  h.downloads.set(downloadUrlOf('net'), new Error('connection reset'))
  h.downloads.set(downloadUrlOf('garbage'), Buffer.alloc(64, 0xab))
  h.downloads.set(downloadUrlOf('short'), ciphertextOf(PDF).subarray(0, 100))
  h.downloads.set(url, ciphertextOf(PDF))
  const cases = [
    userMessage({ text: '看这个', items: [imageItem({ encryptQueryParam: 'http' })] }),
    userMessage({ text: '看这个', items: [imageItem({ encryptQueryParam: 'net' })] }),
    userMessage({ text: '看这个', items: [imageItem({ encryptQueryParam: 'garbage' })] }),
    userMessage({ text: '看这个', items: [imageItem({ encryptQueryParam: 'short' })] }),
    userMessage({ text: '看这个', items: [fileItem({ encryptQueryParam: 'big', fileName: 'big.bin', len: String(DOWNLOAD_FILE_MAX_BYTES + 1) })] }),
  ]
  for (const message of cases) await deliver(h, message)
  for (let i = 0; i < 4; i += 1) assert.deepEqual(h.bubbles[i], [{ type: 'text', text: '看这个\n[图片: 平台不支持下载]' }], `case ${i}`)
  assert.deepEqual(h.bubbles[4], [{ type: 'text', text: '看这个\n[文件 big.bin: 平台不支持下载]' }])
  assert.equal(h.fetchCalls.length, 4, 'the oversized file is rejected before any request')
  assert.match(h.warn[0]!, /download failed with HTTP 500\)$/)
  assert.match(h.warn[1]!, /connection reset\)$/)
  assert.ok(h.warn[2]!.includes('download failed'), h.warn[2])
  assert.match(h.warn[4]!, /the limit is/)
  // stage rejecting (disk full, core closed) is the same path as a platform failure
  h.downloads.set(downloadUrlOf('doc'), ciphertextOf('x'))
  h.stageFailure = new Error('disk full')
  await deliver(h, userMessage({ text: '看这个', items: [fileItem({ encryptQueryParam: 'doc', fileName: 'a.txt' })] }))
  h.stageFailure = undefined
  assert.deepEqual(h.bubbles[5], [{ type: 'text', text: '看这个\n[文件 a.txt: 平台不支持下载]' }])
  assert.ok(h.warn.at(-1)!.includes('disk full'))
})

test('inbound: one failed media only affects its own slot; a pure media bubble of failures is still delivered', async (t) => {
  const h = await started(t)
  h.downloads.set(downloadUrlOf('good'), ciphertextOf(PNG))
  h.downloads.set(downloadUrlOf('bad'), new Response(null, { status: 404 }))
  await deliver(h, userMessage({ items: [imageItem({ encryptQueryParam: 'good' }), imageItem({ encryptQueryParam: 'bad' })] }))
  assert.equal(h.bubbles[0]!.length, 2)
  assert.equal(h.bubbles[0]![0]!.type, 'image')
  assert.deepEqual(bytesOf((h.bubbles[0]![0] as { data: Uint8Array }).data), PNG)
  assert.deepEqual(h.bubbles[0]![1], { type: 'text', text: '[图片: 平台不支持下载]' })
})

test('inbound: a download that exceeds its time limit is aborted and leaves a placeholder', async (t) => {
  const h = await started(t, { downloadTimeoutMs: 30 })
  const held = heldDownload()
  h.downloads.set(downloadUrlOf('slow'), held.script)
  h.fake.push([userMessage({ text: '慢', items: [imageItem({ encryptQueryParam: 'slow' })] })])
  await eventually(() => h.inputs.length === 1)
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: '慢\n[图片: 平台不支持下载]' }])
  assert.equal(h.fetchCalls[0]!.init!.signal!.aborted, true)
  assert.match(h.warn.at(-1)!, /download exceeded 30 ms\)$/)
  held.release()
})

test('inbound: downloads keep arrival order: a slow file holds back the text message behind it', async (t) => {
  const h = await started(t)
  const held = heldDownload()
  h.downloads.set(downloadUrlOf('slow'), held.script)
  h.fake.push([userMessage({ items: [fileItem({ encryptQueryParam: 'slow', fileName: 'slow.bin' })] })])
  await eventually(() => h.fetchCalls.length === 1)
  await deliver(h, userMessage({ text: 'second' }))
  assert.deepEqual(h.inputs, [], 'the second message waits for the first one\'s download')
  held.release()
  await eventually(() => h.inputs.length === 2)
  assert.deepEqual(h.bubbles.map((bubble) => bubble[0]!.type), ['file', 'text'])
  assert.equal(h.bubbles[1]![0]!.type === 'text' && (h.bubbles[1]![0] as { text: string }).text, 'second')
})

test('inbound: nothing is downloaded for a message the filters drop', async (t) => {
  const h = await started(t, { allowedUsers: [OWNER, OTHER] })
  h.downloads.set(downloadUrlOf('i'), ciphertextOf(PNG))
  h.downloads.set(downloadUrlOf('f'), ciphertextOf(PDF))
  const image = imageItem({ encryptQueryParam: 'i' })
  const file = fileItem({ encryptQueryParam: 'f', fileName: 'a.txt' })
  await deliver(h,
    userMessage({ text: 'bot echo', items: [image], messageType: 2 }),
    userMessage({ items: [image], from: BOT_ID }),
    userMessage({ text: 'not allowed', items: [image], from: 'someone@im.wechat' }),
    userMessage({ text: 'in a group', items: [image], groupId: 'g-1' }),
  )
  assert.equal(h.fetchCalls.length, 0)
  assert.equal(h.stageCalls.length, 0)
  assert.deepEqual(h.inputs, [])
  // The command is intercepted before its media: the receipt is text, nothing is downloaded
  await deliver(h, userMessage({ text: '/set-window-here', items: [file], from: OTHER }))
  assert.deepEqual(h.fake.sent.map((call) => [call.toUserId, call.text]), [[OTHER, '[窗口] 已固定在此处。']])
  assert.equal(h.fetchCalls.length, 0)
  assert.equal(h.stageCalls.length, 0)
  assert.deepEqual(h.inputs, [])
  // Another window than the pinned one (now OTHER's) is silent too
  await deliver(h, userMessage({ text: 'other window', items: [image], from: OWNER }))
  await deliver(h, userMessage({ text: '/set-window-here', items: [image], from: 'someone@im.wechat' }))
  assert.deepEqual(h.inputs, [])
  assert.equal(h.fetchCalls.length, 0)
})

test('inbound: stop() aborts the download in flight; nothing reaches input and no failure is logged', async (t) => {
  const h = await started(t)
  const held = heldDownload()
  h.downloads.set(downloadUrlOf('slow'), held.script)
  h.fake.push([userMessage({ items: [imageItem({ encryptQueryParam: 'slow' })] })])
  await eventually(() => h.fetchCalls.length === 1)
  await h.runtime.stop()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(h.fetchCalls[0]!.init!.signal!.aborted, true)
  assert.equal(h.bubbles.length, 0)
  assert.equal(h.warn.filter((line) => line.includes('download failed')).length, 0)
  held.release()
})

test('inbound: the bot\'s own messages and malformed messages are ignored', async (t) => {
  const h = await started(t)
  await deliver(h,
    userMessage({ text: 'bot as sender', from: 'bot@im.bot' }),
    { message_type: 1, item_list: [{ type: 1, text_item: { text: 'no sender' } }] },
    'not an object',
    null,
    userMessage({ text: 'ok' }),
  )
  assert.deepEqual(h.inputs, ['ok'])
})

test('inbound: messages from users outside allowedUsers are ignored with a warning naming the user', async (t) => {
  const h = await started(t)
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
  const h = await started(t)
  await deliver(h, userMessage({ text: '群里的消息', groupId: 'g-1', from: OWNER }), userMessage({ text: '又一个', groupId: 'g-2' }))
  await deliver(h, userMessage({ text: '私聊', from: OWNER }))
  assert.deepEqual(h.inputs, ['私聊'])
  assert.equal(h.info.filter((line) => line.includes('已忽略群聊消息')).length, 1)
})

test('inbound: a batch is processed in seq order, each message once, before the loop touches the platform again', async (t) => {
  const h = await started(t)
  h.fake.push([
    userMessage({ text: 'third', seq: 30 }),
    userMessage({ text: 'first', seq: 10 }),
    userMessage({ text: 'second', seq: 20 }),
  ])
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(h.inputs, ['first', 'second', 'third'])
})

test('inbound: a quoted message rides as its own text quote bubble (no "> "); @ is kept; quoted media is not downloaded', async (t) => {
  const h = await started(t)
  await deliver(h, userMessage({ text: '请解释', refMsg: { message_item: { text_item: { text: '@bot 原文' } }, title: 't' } }))
  assert.deepEqual(h.inputs, ['请解释'])
  assert.deepEqual(h.quotes, ['@bot 原文'])
  assert.deepEqual(h.quoteBubbles[0], [{ type: 'text', text: '@bot 原文' }])
  // Quoting an image: the quote is the platform title (if any) as text; the image itself is not fetched
  await deliver(h, userMessage({ text: '这是什么', refMsg: { message_item: imageItem({ encryptQueryParam: 'q' }), title: '[图片]' } }))
  assert.deepEqual(h.quotes[1], '[图片]')
  assert.equal(h.fetchCalls.length, 0)
  await deliver(h, userMessage({ text: '引用图片', refMsg: { message_item: { type: 2 } } }))
  assert.deepEqual(h.inputs[2], '引用图片')
  assert.deepEqual(h.quoteBubbles[2], [])
})

test('inbound: quoting a bot message by id resolves through the sent-text cache', async (t) => {
  const h = await started(t)
  h.fake.setSend(async () => ({ messageId: '777' }))
  await deliver(h, userMessage({ text: '问题' }))
  await h.runtime.send(textBubble('bot 的回答'))
  await deliver(h, userMessage({ text: '这是什么意思', refMsg: { message_item: { msg_id: 777 } } }))
  assert.deepEqual(h.inputs, ['问题', '这是什么意思'])
  assert.deepEqual(h.quotes, ['', 'bot 的回答'])
})

test('inbound: the first valid message pins the window; later messages from other chats are silently ignored', async (t) => {
  const h = await started(t, { allowedUsers: [OWNER, OTHER] })
  await deliver(h, userMessage({ text: 'hello', from: OWNER }))
  assert.equal(await h.runtime.send(textBubble('reply')), true)
  assert.equal(h.fake.sent[0]!.toUserId, OWNER)

  await deliver(h, userMessage({ text: 'me too', from: OTHER }))
  assert.deepEqual(h.inputs, ['hello'])
  assert.equal(h.warn.length, 0)
  assert.equal(await h.runtime.send(textBubble('still to owner')), true)
  assert.deepEqual(h.fake.sent.map((call) => call.toUserId), [OWNER, OWNER])
})

test('inbound: /set-window-here re-pins from any allowed chat, sends a receipt there, and later sends follow', async (t) => {
  const h = await started(t, { allowedUsers: [OWNER, OTHER] })
  await deliver(h, userMessage({ text: 'hello', from: OWNER, contextToken: 'ctx-owner' }))
  await deliver(h, userMessage({ text: ' /set-window-here ', from: OTHER, contextToken: 'ctx-other' }))
  assert.deepEqual(h.inputs, ['hello'], 'the command never reaches input')
  assert.deepEqual(h.fake.sent.map((call) => [call.toUserId, call.text, call.contextToken]), [[OTHER, '[窗口] 已固定在此处。', 'ctx-other']])
  assert.equal(await h.runtime.send(textBubble('now to other')), true)
  assert.deepEqual(h.fake.sent.at(-1)!.toUserId, OTHER)
  assert.equal(h.fake.sent.at(-1)!.contextToken, 'ctx-other')

  await deliver(h, userMessage({ text: 'owner again', from: OWNER }))
  assert.deepEqual(h.inputs, ['hello'], 'the previous window stays silent')
})

test('inbound: the command is recognized exactly; arguments, a different case or extra lines go to input', async (t) => {
  const h = await started(t)
  await deliver(h, userMessage({ text: '/set-window-here now' }))
  await deliver(h, userMessage({ text: '/Set-Window-Here' }))
  await deliver(h, userMessage({ text: '/set-window-here\nthanks' }))
  assert.deepEqual(h.inputs, ['/set-window-here now', '/Set-Window-Here', '/set-window-here\nthanks'])
  assert.equal(h.fake.sent.length, 0)

  await deliver(h, userMessage({ text: '/set-window-here', refMsg: { message_item: { text_item: { text: 'quoted' } } } }))
  assert.equal(h.fake.sent.length, 1, 'a quoted command is still the command')
})

test('inbound: repeating the command in the pinned window pins again and sends the receipt again', async (t) => {
  const h = await started(t)
  await deliver(h, userMessage({ text: '/set-window-here' }))
  await deliver(h, userMessage({ text: '/set-window-here' }))
  assert.deepEqual(h.fake.sent.map((call) => call.text), ['[窗口] 已固定在此处。', '[窗口] 已固定在此处。'])
  assert.deepEqual(h.inputs, [])
})

test('inbound: a command from a user outside allowedUsers is ignored', async (t) => {
  const h = await started(t)
  await deliver(h, userMessage({ text: '/set-window-here', from: OTHER }))
  assert.equal(h.fake.sent.length, 0)
  assert.equal(await h.runtime.send(textBubble('no window yet')), false)
})

test('inbound: a message without text and without media does not pin the window', async (t) => {
  const h = await started(t)
  await deliver(h, userMessage({ items: [] }), userMessage({ text: undefined, voiceText: ' ' }))
  assert.equal(await h.runtime.send(textBubble('nobody pinned')), false)
})

test('inbound: an empty body quoting a text is input as [] plus the quote, and pins; a blank quoted text does not pin', async (t) => {
  const h = await started(t)
  await deliver(h, userMessage({ text: '', refMsg: { message_item: { text_item: { text: 'q' } } } }))
  assert.deepEqual(h.bubbles, [[]])
  assert.deepEqual(h.quotes, ['q'])
  assert.equal(await h.runtime.send(textBubble('reply')), true, 'the quoted message alone pins the window')
  const blank = await started(t)
  await deliver(blank, userMessage({ text: '', refMsg: { message_item: { text_item: { text: '   ' } } } }))
  assert.deepEqual(blank.bubbles, [])
  assert.equal(await blank.runtime.send(textBubble('nobody pinned')), false)
})

test('inbound: input failures are logged and do not stop the rest of the batch', async (t) => {
  const accepted: string[] = []
  let calls = 0
  const h = await started(t, {
    input: (bubble) => {
      calls += 1
      if (calls === 1) throw new Error('sync boom')
      if (calls === 2) return Promise.reject(new Error('async boom'))
      accepted.push(h.bubbles.at(-1)![0]!.type === 'text' ? (h.bubbles.at(-1)![0] as { text: string }).text : '')
      return undefined
    },
  })
  h.fake.push([userMessage({ text: 'a' }), userMessage({ text: 'b' }), userMessage({ text: 'c' })])
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(h.inputs, ['a', 'b', 'c'], 'every message is still handed to input')
  assert.deepEqual(accepted, ['c'])
  assert.equal(h.warn.filter((line) => line.includes('boom')).length, 2)
})

test('inbound: the AES key is accepted in both base64 encodings and as bare hex', async (t) => {
  const h = await started(t)
  const items = [
    imageItem({ aeskey: null, aesKey: KEY.toString('base64'), encryptQueryParam: 'raw' }),
    imageItem({ aeskey: null, aesKey: Buffer.from(KEY.toString('hex')).toString('base64'), encryptQueryParam: 'hex' }),
    imageItem({ encryptQueryParam: 'top' }),
  ]
  for (const item of items) {
    const param = (item.image_item as { media: { encrypt_query_param: string } }).media.encrypt_query_param
    h.downloads.set(downloadUrlOf(param), ciphertextOf(PNG))
  }
  await deliver(h, userMessage({ items }))
  assert.equal(h.bubbles[0]!.length, 3)
  for (const part of h.bubbles[0]!) assert.equal(part.type, 'image', JSON.stringify(part))
})
