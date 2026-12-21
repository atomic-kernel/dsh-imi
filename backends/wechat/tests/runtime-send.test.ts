import { textBubble } from '../../shared/src/bubble.js'
import assert from 'node:assert/strict'
import { truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { NOTICE_TEXT, UPLOAD_MAX_BYTES } from '../src/runtime.js'
import { aesEcbPaddedSize, decryptEcb, md5Hex } from '../src/crypto.js'
import { FAKE_DOWNLOAD_PARAM, hangsMedia, hangsUpload, tempDirFor } from './helpers.js'
import { createTestRuntime, errors, eventually, hangs, OWNER, OTHER, settle, userMessage } from './helpers.js'
import type { TestRuntime } from './helpers.js'
import type { Bubble } from '../../../src/backends.js'

async function pinned(t: TestContext, options: Parameters<typeof createTestRuntime>[1] = {}): Promise<TestRuntime> {
  const harness = await createTestRuntime(t, options)
  await harness.runtime.start()
  harness.fake.push([userMessage({ text: 'hello', contextToken: 'ctx-1' })])
  await settle()
  assert.deepEqual(harness.inputs, ['hello'])
  return harness
}

test('send: logical messages go out in call order, each segment carrying the user\'s context_token', async (t) => {
  const h = await pinned(t, )
  assert.equal(await h.runtime.send(textBubble('first')), true)
  assert.equal(await h.runtime.send(textBubble('second')), true)
  assert.deepEqual(h.fake.sent.map((call) => [call.text, call.contextToken, call.timeoutMs]), [
    ['first', 'ctx-1', 15_000],
    ['second', 'ctx-1', 15_000],
  ])
})

test('send: a long message is segmented losslessly, in order, with the footer whole in the last bubble', async (t) => {
  const h = await pinned(t, )
  const text = `${'a'.repeat(1799)}\n${'b'.repeat(3600)}\n${'c'.repeat(2000)}\nfooter line`
  assert.equal(await h.runtime.send(textBubble(text)), true)
  const chunks = h.fake.sent.map((call) => call.text)
  assert.ok(chunks.length >= 4, `expected several chunks, got ${chunks.length}`)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) assert.ok(chunk.length <= 1800 && chunk.length > 0)
  assert.ok(chunks.at(-1)!.endsWith('\nfooter line'))
  assert.equal(h.fake.sent.length, chunks.length)
})

test('send: half-width "<" is rewritten to the full-width "＜" in every segment', async (t) => {
  const h = await pinned(t, )
  assert.equal(await h.runtime.send(textBubble('a < b <c\n<80%')), true)
  assert.equal(h.fake.sent[0]!.text, 'a ＜ b ＜c\n＜80%')
})

test('send: no output point, not started, stopped, or a non-string yields false; an empty string is true', async (t) => {
  const fresh = await createTestRuntime(t)
  assert.equal(await fresh.runtime.send(textBubble('too early')), false)

  const h = await pinned(t, )
  assert.equal(await h.runtime.send([]), true)
  assert.equal(await h.runtime.send(42 as unknown as Bubble), false)
  assert.equal(await h.runtime.send(undefined as unknown as Bubble), false)
  assert.equal(h.fake.sent.length, 0)

  const unpinned = await createTestRuntime(t)
  await unpinned.runtime.start()
  assert.equal(await unpinned.runtime.send(textBubble('nobody pinned')), false)

  await h.runtime.stop()
  assert.equal(await h.runtime.send(textBubble('after stop')), false)
})

test('send: a platform rejection, HTTP error, network error or timeout returns false without throwing', async (t) => {
  const h = await pinned(t, )
  for (const error of [errors.rejected('1'), errors.http(500), errors.network(), errors.timeout()]) {
    h.fake.setSend(async () => {
      throw error
    })
    assert.equal(await h.runtime.send(textBubble(`x ${error.code}`)), false, error.code)
    h.fake.setSend(async () => ({}))
    assert.equal(await h.runtime.send(textBubble('still works after a non-gating failure')), true, 'a retry on the next logical message')
  }
  assert.equal(h.warn.length, 4)
})

test('send: a request that ignores its abort ends as false at the 60-second deadline', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(hangs)
  const result = h.runtime.send(textBubble('slow'))
  await settle(2)
  assert.equal(h.fake.sent.length, 1)
  await h.clock.advance(60_000)
  assert.equal(await result, false)
  assert.equal(h.fake.sent[0]!.signal.aborted, true)
})

test('send: a multi-segment message stops at the first failed segment and reports false', async (t) => {
  const h = await pinned(t, )
  let calls = 0
  h.fake.setSend(async () => {
    calls += 1
    if (calls === 2) throw errors.network()
    return {}
  })
  assert.equal(await h.runtime.send(textBubble('x'.repeat(4000))), false)
  assert.equal(calls, 2)
  assert.equal(h.fake.sent.length, 2)
})

test('budget: after ten requests the gate closes; the next send returns false without touching the platform', async (t) => {
  const h = await pinned(t, )
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(await h.runtime.send(textBubble(`m${i}`)), true, `message ${i}`)
  }
  assert.equal(h.fake.sent.length, 10)
  assert.equal(await h.runtime.send(textBubble('m11')), false)
  assert.equal(h.fake.sent.length, 10)
  assert.ok(h.warn.some((line) => line.includes('回复名额已用完')))
})

test('budget: a segmented message is cut after the tenth segment', async (t) => {
  const h = await pinned(t, )
  assert.equal(await h.runtime.send(textBubble('x'.repeat(1800 * 12))), false)
  assert.equal(h.fake.sent.length, 10)
  assert.equal(await h.runtime.send(textBubble('more')), false)
  assert.equal(h.fake.sent.length, 10)
})

test('budget: the user\'s next message opens the gate and first delivers the budget notice', async (t) => {
  const h = await pinned(t, )
  for (let i = 0; i < 10; i += 1) await h.runtime.send(textBubble(`m${i}`))
  assert.equal(await h.runtime.send(textBubble('dropped')), false)
  h.fake.push([userMessage({ text: '继续', contextToken: 'ctx-2' })])
  await settle()
  assert.deepEqual(h.inputs, ['hello', '继续'])
  assert.deepEqual(h.fake.sent.slice(10).map((call) => [call.text, call.contextToken]), [[NOTICE_TEXT.budget, 'ctx-2']])
  assert.equal(await h.runtime.send(textBubble('answer')), true)
  assert.equal(h.fake.sent.at(-1)!.text, 'answer')
})

test('budget: a ret=-2 rejection closes the gate until the next message, which first gets the rejection notice', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(async () => {
    throw errors.rejected('-2')
  })
  assert.equal(await h.runtime.send(textBubble('rejected')), false)
  assert.equal(await h.runtime.send(textBubble('no platform call')), false)
  assert.equal(h.fake.sent.length, 1)
  h.fake.setSend(async () => ({}))
  h.fake.push([userMessage({ text: 'again', contextToken: 'ctx-3' })])
  await settle()
  assert.deepEqual(h.fake.sent.slice(1).map((call) => [call.text, call.contextToken]), [[NOTICE_TEXT.rejected, 'ctx-3']])
  assert.equal(await h.runtime.send(textBubble('works')), true)
})

test('budget: the fixed-window receipt uses one of the ten slots', async (t) => {
  const h = await pinned(t, )
  h.fake.push([userMessage({ text: '/set-window-here', contextToken: 'ctx-r' })])
  await settle()
  assert.equal(h.fake.sent.length, 1)
  for (let i = 0; i < 9; i += 1) assert.equal(await h.runtime.send(textBubble(`m${i}`)), true)
  assert.equal(await h.runtime.send(textBubble('tenth content')), false)
  assert.equal(h.fake.sent.length, 10)
})

test('send: ret=-14 while sending closes the gate as stale and logs the recovery hint', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(async () => {
    throw errors.stale()
  })
  assert.equal(await h.runtime.send(textBubble('x')), false)
  h.fake.setSend(async () => ({}))
  assert.equal(await h.runtime.send(textBubble('y')), false)
  assert.equal(h.fake.sent.length, 1)
  assert.ok(h.warn.some((line) => line.includes('-14') && line.includes('login.js')))
})

test('send: an in-flight send settles false immediately when the runtime stops', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(hangs)
  const result = h.runtime.send(textBubble('in flight'))
  await settle(2)
  await h.runtime.stop()
  assert.equal(await result, false)
  assert.equal(h.fake.sent[0]!.signal.aborted, true)
})

test('send: re-pinning during an in-flight send keeps the old target and the old token for the remaining segments', async (t) => {
  const h = await pinned(t, { allowedUsers: [OWNER, OTHER] })
  let release: (() => void) | undefined
  let calls = 0
  h.fake.setSend(async (call) => {
    calls += 1
    if (calls === 1) {
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
    return {}
  })
  const result = h.runtime.send(textBubble(`${'a'.repeat(1800)}${'b'.repeat(10)}`))
  await settle(2)
  h.fake.push([userMessage({ text: '/set-window-here', from: OTHER, contextToken: 'ctx-other' })])
  await settle()
  assert.equal(typeof release, 'function')
  release!()
  assert.equal(await result, true)
  const texts = h.fake.sent.map((call) => [call.toUserId, call.contextToken])
  assert.deepEqual(texts.filter(([, token]) => token === 'ctx-1'), [[OWNER, 'ctx-1'], [OWNER, 'ctx-1']], 'both segments go to the old user with the old token')
  assert.deepEqual(texts.filter(([user]) => user === OTHER), [[OTHER, 'ctx-other']], 'the receipt goes to the new window')
  assert.equal(await h.runtime.send(textBubble('next')), true)
  assert.deepEqual([h.fake.sent.at(-1)!.toUserId, h.fake.sent.at(-1)!.contextToken], [OTHER, 'ctx-other'])
})

test('send: send never calls input', async (t) => {
  const h = await pinned(t, )
  const before = h.inputs.length
  assert.equal(await h.runtime.send(textBubble('x'.repeat(4000))), true)
  assert.equal(h.inputs.length, before)
})

test('send: a failed receipt only logs; the window stays pinned to the new chat', async (t) => {
  const h = await pinned(t, { allowedUsers: [OWNER, OTHER] })
  let fail = true
  h.fake.setSend(async () => {
    if (fail) throw errors.network()
    return {}
  })
  h.fake.push([userMessage({ text: '/set-window-here', from: OTHER, contextToken: 'ctx-other' })])
  await settle()
  assert.deepEqual(h.fake.sent.map((call) => call.text), ['[窗口] 已固定在此处。'])
  assert.ok(h.warn.some((line) => line.includes('sendmessage')))
  fail = false
  assert.equal(await h.runtime.send(textBubble('goes to the new window')), true)
  assert.deepEqual([h.fake.sent.at(-1)!.toUserId, h.fake.sent.at(-1)!.contextToken], [OTHER, 'ctx-other'])
})

test('send: the stale gate stays closed when the user writes again or re-pins', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(async () => {
    throw errors.stale()
  })
  assert.equal(await h.runtime.send(textBubble('x')), false)
  h.fake.setSend(async () => ({}))
  h.fake.push([userMessage({ text: 'still there?', contextToken: 'ctx-2' }), userMessage({ text: '/set-window-here' })])
  await settle()
  assert.deepEqual(h.inputs, ['hello', 'still there?'], 'inbound messages still reach the core')
  assert.equal(h.fake.sent.length, 1, 'no notice, no receipt and no reply while stale')
  assert.equal(await h.runtime.send(textBubble('y')), false)
  assert.equal(h.fake.sent.length, 1)
})

// ---- media parts (design §13.6) ----

/** A file on disk for an outbound media part. */
async function mediaFile(t: TestContext, name: string, bytes: Uint8Array): Promise<string> {
  const path = join(await tempDirFor(t, 'dsh-imi-wechat-media-'), name)
  await writeFile(path, bytes)
  return path
}

/** A `sendMedia` / `uploadCdn` handler that fails with the platform's timeout once `timeoutMs` passed. */
const timesOut = (call: { timeoutMs: number; signal: AbortSignal }): Promise<never> => new Promise((_, reject) => {
  const timer = setTimeout(() => reject(errors.timeout()), call.timeoutMs)
  call.signal.addEventListener('abort', () => {
    clearTimeout(timer)
    reject(errors.aborted())
  }, { once: true })
})

const PNG = Buffer.alloc(1000, 0x5a)
const PDF = Buffer.alloc(2500, 0x11)

test('send: text and media parts go out in bubble order, each media after its three-step upload with the protocol fields', async (t) => {
  const h = await pinned(t)
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  const filePath = await mediaFile(t, '报告.pdf', PDF)
  const bubble: Bubble = [{ type: 'text', text: 'before' }, { type: 'image', path: imagePath, name: 'alt text' }, { type: 'text', text: 'between' }, { type: 'file', path: filePath }]
  assert.equal(await h.runtime.send(bubble), true)
  assert.deepEqual(h.fake.order, ['text before', 'media 2', 'text between', 'media 4'])

  assert.equal(h.fake.uploadUrlCalls.length, 2)
  const [image, file] = h.fake.uploadUrlCalls
  assert.equal(image!.mediaType, 1)
  assert.equal(file!.mediaType, 3)
  assert.equal(image!.rawSize, PNG.length)
  assert.equal(file!.rawSize, PDF.length)
  assert.equal(image!.rawFileMd5, md5Hex(PNG))
  assert.equal(file!.rawFileMd5, md5Hex(PDF))
  for (const call of [image!, file!]) {
    assert.equal(call.toUserId, OWNER)
    assert.equal(call.baseUrl, h.credentials.baseUrl)
    assert.equal(call.token, h.credentials.botToken)
    assert.equal(call.aesKey.byteLength, 16)
    assert.match(call.fileKey, /^[0-9a-f]{32}$/)
    assert.ok(call.timeoutMs > 0 && call.timeoutMs <= 300_000)
  }
  assert.notDeepEqual(image!.aesKey, file!.aesKey, 'a fresh key per media')

  assert.equal(h.fake.uploadCdnCalls.length, 2)
  for (const [index, plain] of [[0, PNG], [1, PDF]] as const) {
    const upload = h.fake.uploadCdnCalls[index]!
    const description = h.fake.uploadUrlCalls[index]!
    assert.equal(upload.url.href, 'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=up_fake&filekey=fk_fake')
    assert.equal(upload.bytes.byteLength, aesEcbPaddedSize(plain.length), 'the ciphertext length is what getuploadurl announced')
    assert.deepEqual(Buffer.from(decryptEcb(upload.bytes, description.aesKey)), Buffer.from(plain), 'the CDN receives the AES-ECB ciphertext of the plaintext')
  }

  const mediaOf = (index: number): Record<string, unknown> => ({
    encrypt_query_param: FAKE_DOWNLOAD_PARAM,
    aes_key: Buffer.from(Buffer.from(h.fake.uploadUrlCalls[index]!.aesKey).toString('hex')).toString('base64'),
    encrypt_type: 1,
  })
  assert.deepEqual(h.fake.mediaSent[0]!.item, { type: 2, image_item: { media: mediaOf(0), mid_size: aesEcbPaddedSize(PNG.length) } }, 'an image item carries no file name')
  assert.deepEqual(h.fake.mediaSent[1]!.item, { type: 4, file_item: { media: mediaOf(1), file_name: '报告.pdf', len: String(PDF.length) } }, 'the file name falls back to the basename')
  for (const call of h.fake.mediaSent) {
    assert.equal(call.toUserId, OWNER)
    assert.equal(call.contextToken, 'ctx-1')
    assert.equal(call.timeoutMs, 15_000)
  }
  assert.equal(h.warn.length, 0)
})

test('send: a media whose upload fails is replaced in place by one placeholder line and the rest still goes out', async (t) => {
  const h = await pinned(t)
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  const filePath = await mediaFile(t, 'notes.txt', PDF)
  const bubble: Bubble = [{ type: 'image', path: imagePath }, { type: 'text', text: 'after' }]
  const fileBubble: Bubble = [{ type: 'file', path: filePath, name: '笔记.txt' }]

  h.fake.setGetUploadUrl(async () => {
    throw errors.rejected('-1')
  })
  assert.equal(await h.runtime.send(bubble), true)
  assert.deepEqual(h.fake.order, ['text [图片 未发送]', 'text after'])
  assert.equal(h.fake.uploadCdnCalls.length, 0)
  assert.equal(h.fake.mediaSent.length, 0)
  assert.ok(h.warn.some((line) => line.includes('rejected -1')), h.warn.join('\n'))

  for (const failure of [errors.http(413), errors.invalid()]) {
    h.fake.setGetUploadUrl(async () => ({ uploadUrl: new URL('https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=u&filekey=f') }))
    h.fake.setUploadCdn(async () => {
      throw failure
    })
    assert.equal(await h.runtime.send(fileBubble), true, failure.code)
    assert.deepEqual(h.fake.order.at(-1), `text [文件 笔记.txt 未发送]`)
    assert.equal(h.fake.mediaSent.length, 0, 'no message is sent for a media that did not upload')
  }
  // A media message the platform refuses without closing the gate is a placeholder too
  h.fake.setUploadCdn(async () => ({ downloadParam: 'dp' }))
  h.fake.setSendMedia(async () => {
    throw errors.network()
  })
  assert.equal(await h.runtime.send(bubble), true)
  assert.deepEqual(h.fake.order.slice(-2), ['text [图片 未发送]', 'text after'])
})

test('send: ret=-2 or -14 on the way to a media message closes the gate; nothing more goes out and the send is false', async (t) => {
  const h = await pinned(t)
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  const bubble: Bubble = [{ type: 'image', path: imagePath }, { type: 'text', text: 'after' }]

  h.fake.setSendMedia(async () => {
    throw errors.rejected('-2')
  })
  assert.equal(await h.runtime.send(bubble), false, 'the gate is closed, so the placeholder cannot go out either')
  assert.equal(h.fake.sent.length, 0)
  assert.equal(await h.runtime.send(textBubble('blocked')), false)
  h.fake.push([userMessage({ text: 'again', contextToken: 'ctx-3' })])
  await settle()
  assert.deepEqual(h.fake.sent.map((call) => [call.text, call.contextToken]), [[NOTICE_TEXT.rejected, 'ctx-3']])

  h.fake.setGetUploadUrl(async () => {
    throw errors.rejected('-2')
  })
  h.fake.setSendMedia(async () => ({ messageId: 'm' }))
  assert.equal(await h.runtime.send(bubble), false, '-2 from getuploadurl closes the gate as well')
  assert.equal(h.fake.sent.length, 1)

  const stale = await pinned(t)
  stale.fake.setSendMedia(async () => {
    throw errors.stale()
  })
  assert.equal(await stale.runtime.send(bubble), false)
  assert.equal(stale.fake.sent.length, 0)
  assert.ok(stale.warn.some((line) => line.includes('-14') && line.includes('login.js')))
  stale.fake.setSendMedia(async () => ({ messageId: 'm' }))
  assert.equal(await stale.runtime.send(textBubble('still stale')), false)
})

test('send: an unreadable, empty or oversized media is a placeholder without any request', async (t) => {
  const h = await pinned(t)
  const emptyPath = await mediaFile(t, 'empty.png', new Uint8Array(0))
  const bigPath = await mediaFile(t, 'big.bin', new Uint8Array(0))
  await truncate(bigPath, UPLOAD_MAX_BYTES + 1)
  const missing = join(await tempDirFor(t, 'dsh-imi-wechat-missing-'), 'gone.txt')
  assert.equal(await h.runtime.send([{ type: 'file', path: missing }]), true)
  assert.deepEqual(h.fake.order, ['text [文件 gone.txt 未发送]'])
  assert.equal(await h.runtime.send([{ type: 'image', path: emptyPath }]), true)
  assert.equal(await h.runtime.send([{ type: 'file', path: bigPath, name: 'big.bin' }]), true)
  assert.deepEqual(h.fake.order, ['text [文件 gone.txt 未发送]', 'text [图片 未发送]', 'text [文件 big.bin 未发送]'])
  assert.equal(h.fake.uploadUrlCalls.length, 0)
  assert.equal(h.warn.length, 3)
  assert.ok(h.warn[1]!.includes('file is empty'))
  assert.ok(h.warn[2]!.includes('the whole-file limit is'))
})

test('send: an upload that exceeds its time limit becomes a placeholder and the send goes on', async (t) => {
  const h = await pinned(t, { uploadTimeoutMs: 40 })
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  h.fake.setUploadCdn(timesOut)
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }, { type: 'text', text: 'after' }]), true)
  assert.deepEqual(h.fake.order, ['text [图片 未发送]', 'text after'])
  assert.equal(h.fake.uploadCdnCalls[0]!.timeoutMs, 40)
  assert.ok(h.warn.some((line) => line.includes('timeout')), h.warn.join('\n'))
})

test('send: a placeholder line that cannot be sent fails the send', async (t) => {
  const h = await pinned(t)
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  h.fake.setGetUploadUrl(async () => {
    throw errors.network()
  })
  h.fake.setSend(async () => {
    throw errors.network()
  })
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }]), false)
  assert.deepEqual(h.fake.sent.map((call) => call.text), ['[图片 未发送]'])
})

test('send: each media part adds its budget to the deadline; past it the send is false and the upload is aborted', async (t) => {
  const h = await pinned(t)
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  h.fake.setGetUploadUrl(hangsUpload)
  let settled = false
  const result = h.runtime.send([{ type: 'image', path: imagePath }]).then((value) => {
    settled = true
    return value
  })
  await settle(2)
  // stat/readFile are real I/O before the (hanging) upload arms its timer: wait for the call, not a fixed turn count.
  await eventually(() => h.fake.uploadUrlCalls.length === 1)
  await h.clock.advance(60_000)
  assert.equal(settled, false, 'a media part has 60 s + 120 s')
  await h.clock.advance(119_999)
  assert.equal(settled, false)
  await h.clock.advance(1)
  assert.equal(await result, false)
  assert.equal(h.fake.uploadUrlCalls[0]!.signal.aborted, true)
  assert.equal(h.fake.sent.length, 0, 'no placeholder once the deadline passed')
  assert.equal(h.warn.filter((line) => line.includes('占位')).length, 0)
})

test('budget: uploads do not count; each media message does', async (t) => {
  const h = await pinned(t)
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  for (let i = 0; i < 10; i += 1) assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }]), true, `media ${i}`)
  assert.equal(h.fake.uploadUrlCalls.length, 10)
  assert.equal(h.fake.uploadCdnCalls.length, 10)
  assert.equal(h.fake.mediaSent.length, 10)
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }]), false, 'the eleventh message is not attempted')
  assert.equal(h.fake.uploadUrlCalls.length, 10, 'the gate is checked before any upload')
  assert.ok(h.warn.some((line) => line.includes('回复名额已用完')))

  const g = await pinned(t)
  const filePath = await mediaFile(t, 'notes.txt', PDF)
  for (let i = 0; i < 9; i += 1) assert.equal(await g.runtime.send(textBubble(`m${i}`)), true)
  assert.equal(await g.runtime.send([{ type: 'file', path: filePath }, { type: 'text', text: 'cut here' }]), false, 'the media takes the last slot, the text behind it is not sent')
  assert.deepEqual(g.fake.order.slice(-1), ['media 4'])
  assert.equal(await g.runtime.send(textBubble('more')), false)
})

test('send: a media message id is remembered, so quoting it resolves to a label', async (t) => {
  const h = await pinned(t)
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  const filePath = await mediaFile(t, 'notes.txt', PDF)
  h.fake.setSendMedia(async (call) => ({ messageId: call.item.type === 2 ? '900' : '901' }))
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }, { type: 'file', path: filePath }]), true)
  h.fake.push([
    userMessage({ text: 'the image?', refMsg: { message_item: { msg_id: '900' } } }),
    userMessage({ text: 'the file?', refMsg: { message_item: { msg_id: 901 } } }),
  ])
  await settle()
  assert.deepEqual(h.quotes.slice(1), ['[图片]', '[文件 notes.txt]'])
})

test('send: stop() during an upload or a media message settles false at once, with no placeholder and no warning', async (t) => {
  const h = await pinned(t)
  const imagePath = await mediaFile(t, 'shot.png', PNG)
  h.fake.setGetUploadUrl(hangsUpload)
  const uploading = h.runtime.send([{ type: 'image', path: imagePath }])
  await eventually(() => h.fake.uploadUrlCalls.length === 1) // the file is read (real I/O) before the upload starts
  await h.runtime.stop()
  assert.equal(await uploading, false)
  assert.equal(h.fake.uploadUrlCalls[0]!.signal.aborted, true)
  assert.equal(h.fake.sent.length, 0)

  const m = await pinned(t)
  m.fake.setSendMedia(hangsMedia)
  const sending = m.runtime.send([{ type: 'image', path: imagePath }, { type: 'text', text: 'after' }])
  await eventually(() => m.fake.mediaSent.length === 1)
  await m.runtime.stop()
  assert.equal(await sending, false)
  assert.equal(m.fake.mediaSent[0]!.signal.aborted, true)
  assert.equal(m.fake.sent.length, 0, 'neither a placeholder nor the text behind the media')
  assert.equal(m.warn.filter((line) => line.includes('占位')).length, 0)
})
