import assert from 'node:assert/strict'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { textBubble } from '../../shared/src/bubble.js'
import type { Bubble, BubblePart } from '../../../src/backends.js'
import { VOICE_TRANSCRIPT_PREFIX } from '../src/inbound.js'
import {
  DOWNLOAD_URL_PATH,
  FILE_BYTES,
  GROUP_SEND_PATH,
  IMAGE_BYTES,
  OTO_SEND_PATH,
  OTHER_WEBHOOK,
  TOKEN_URL,
  WEBHOOK,
  UPLOAD_URL,
  advance,
  asGroup,
  audioPayload,
  deferred,
  filePayload,
  flush,
  groupPayload,
  hang,
  latest,
  payload,
  picturePayload,
  pinWindow,
  platformReply,
  requestHeaders,
  richTextPayload,
  startHarness,
  textOf,
  useTimers,
  warnings,
} from './helpers.js'
import type { FetchCall, FetchHandler, Harness } from './helpers.js'

/** 出站用例读的真实临时文件；出站路径只读磁盘，这些文件是测试自己写的。 */
async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-dingtalk-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function tempFile(t: TestContext, name: string, bytes: Uint8Array): Promise<string> {
  const path = join(await tempDir(t), name)
  await writeFile(path, bytes)
  return path
}

/** 解析一次 multipart 上传：返回请求头、正文字节数与表单。 */
async function uploaded(call: FetchCall): Promise<{ headers: Record<string, string>; bytes: Uint8Array; form: FormData }> {
  const headers = requestHeaders(call)
  const bytes = new Uint8Array(await new Response(call.rawBody as RequestInit['body'], { headers }).arrayBuffer())
  const form = await new Response(bytes, { headers }).formData()
  return { headers, bytes, form }
}

/** 把窗口固定在一个群里（媒体经接口方式发到 openConversationId）。 */
const GROUP_PIN: Parameters<typeof pinWindow>[1] = { conversationType: '2', isInAtList: true, conversationId: 'cid_group' }

/** 一次测试里全部请求的 URL。 */
function urls(h: Harness): string[] {
  return h.fetch.calls.map((call) => call.url)
}

/** 只把下载 GET 换成 `download`，其余按平台默认成功。 */
function withDownload(download: FetchHandler): FetchHandler {
  return (call, index) => (new URL(call.url).hostname === 'dl.test' ? download(call, index) : platformReply(call))
}

/** 只把某一步换成 `reply`，其余按平台默认成功。 */
function withStep(step: 'token' | 'url' | 'download', reply: FetchHandler): FetchHandler {
  const matches: Record<typeof step, (url: string) => boolean> = {
    token: (url) => url === TOKEN_URL,
    url: (url) => url === DOWNLOAD_URL_PATH,
    download: (url) => new URL(url).hostname === 'dl.test',
  }
  return (call, index) => (matches[step](call.url) ? reply(call, index) : platformReply(call))
}

function joined(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

const IMAGE_PLACEHOLDER = '[图片: 平台不支持下载]'

// ---- 入站：图片 / 文件 ----

test('a private picture goes token → download URL → GET and reaches input as image bytes without mediaType', async (t) => {
  const h = startHarness(t)
  const client = latest(h.fake)
  client.emit(picturePayload({ downloadCode: 'img_1' }))
  await h.nextInput()
  assert.deepEqual(h.bubbles[0], [{ type: 'image', data: IMAGE_BYTES }])
  assert.deepEqual(urls(h), [TOKEN_URL, DOWNLOAD_URL_PATH, 'https://dl.test/img_1'])
  assert.deepEqual(h.fetch.calls[0]!.body, { appKey: 'dingtest1234', appSecret: 'test-secret' })
  assert.deepEqual(h.fetch.calls[1]!.body, { downloadCode: 'img_1', robotCode: 'dingtest1234' })
  assert.equal(requestHeaders(h.fetch.calls[1]!)['x-acs-dingtalk-access-token'], 'tok_fake')
  assert.equal(h.fetch.calls[2]!.init.method, 'GET', 'the http URL is upgraded to https and fetched with a bare GET')
  assert.equal(h.fetch.calls[2]!.init.redirect, 'follow')
  assert.equal(client.acks.length, 1, 'the ACK went out before any request')
  // 第二张图：token 已缓存。
  client.emit(picturePayload({ downloadCode: 'img_2' }))
  await h.nextInput()
  assert.deepEqual(urls(h).slice(3), [DOWNLOAD_URL_PATH, 'https://dl.test/img_2'])
  assert.equal(h.fetch.calls.filter((call) => call.url === TOKEN_URL).length, 1)
})

test('a private file is staged as a stream under its fileName and reaches input only after stage resolves', async (t) => {
  const gate = deferred<void>()
  let staged = false
  const h = startHarness(t, {
    stage: async (name) => {
      await gate.promise
      staged = true
      return `/fake/late/${name}`
    },
  })
  latest(h.fake).emit(filePayload({ downloadCode: 'doc_1', fileName: 'x.pdf', asJsonString: true }))
  await flush()
  assert.deepEqual(h.bubbles, [], 'input waits for stage')
  assert.deepEqual(urls(h), [TOKEN_URL, DOWNLOAD_URL_PATH, 'https://dl.test/doc_1'])
  gate.resolve()
  await h.nextInput()
  assert.equal(staged, true)
  assert.deepEqual(h.bubbles[0], [{ type: 'file', path: '/fake/late/x.pdf', name: 'x.pdf' }])
})

test('the download stream is handed to stage chunk by chunk; a missing fileName becomes file', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(filePayload({ downloadCode: 'doc_1', fileName: 'x.pdf' }))
  latest(h.fake).emit(filePayload({ downloadCode: 'doc_2' }))
  await h.nextInput()
  await h.nextInput()
  assert.equal(h.stageCalls.length, 2)
  assert.equal(h.stageCalls[0]!.name, 'x.pdf')
  assert.equal(h.stageCalls[0]!.chunks.length, 2, 'the two chunks of the fake download arrive as two chunks')
  assert.deepEqual(joined(h.stageCalls[0]!.chunks), FILE_BYTES)
  assert.equal(h.stageCalls[1]!.name, 'file')
  assert.deepEqual(h.bubbles[0], [{ type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }])
  assert.deepEqual(h.bubbles[1], [{ type: 'file', path: '/fake/inbound/2-file', name: 'file' }])
})

test('richText: text first, then the pictures in array order; in a group the @bot is stripped from the text', async (t) => {
  const h = startHarness(t, { config: { botName: 'bot' } })
  latest(h.fake).emit(asGroup(richTextPayload([
    { type: 'picture', downloadCode: 'img_1' },
    { text: '@bot 看这个' },
    { msgType: 'picture', downloadCode: 'img_2' },
  ])))
  await h.nextInput()
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: '看这个' }, { type: 'image', data: IMAGE_BYTES }, { type: 'image', data: IMAGE_BYTES }])
  assert.deepEqual(urls(h).filter((url) => url.startsWith('https://dl.test/')), ['https://dl.test/img_1', 'https://dl.test/img_2'])
})

test('a pure picture is a valid input and pins the window', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
  await h.nextInput()
  assert.deepEqual(h.bubbles[0], [{ type: 'image', data: IMAGE_BYTES }])
  latest(h.fake).emit(payload({ content: 'elsewhere', conversationId: 'cid_other' }))
  await flush()
  assert.equal(h.bubbles.length, 1, 'another chat stays silent once the window is pinned')
})

test('voice with a transcript is text; without one, and for video, nothing is input and nothing is requested', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(audioPayload({ recognition: '帮我查一下' }))
  await h.nextInput()
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: `${VOICE_TRANSCRIPT_PREFIX}帮我查一下` }])
  latest(h.fake).emit(audioPayload())
  latest(h.fake).emit(payload({ msgtype: 'video', content: undefined }))
  await flush()
  assert.equal(h.bubbles.length, 1)
  assert.deepEqual(h.fetch.calls, [], 'a transcript needs no download')
})

// ---- 入站：失败 → 占位 ----

test('a missing downloadCode or robotCode leaves a placeholder and sends no request', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(picturePayload())
  latest(h.fake).emit(picturePayload({ downloadCode: 'img_1', robotCode: undefined }))
  latest(h.fake).emit(filePayload({ downloadCode: 'doc_1', fileName: 'y.pdf', robotCode: undefined }))
  await h.nextInput()
  await h.nextInput()
  await h.nextInput()
  assert.deepEqual(h.bubbles, [
    [{ type: 'text', text: IMAGE_PLACEHOLDER }],
    [{ type: 'text', text: IMAGE_PLACEHOLDER }],
    [{ type: 'text', text: '[文件 y.pdf: 平台不支持下载]' }],
  ])
  assert.deepEqual(h.fetch.calls, [])
  const logs = warnings(h.logger).join('\n')
  assert.ok(logs.includes('下载入站图片失败：回调没有带 image 的 downloadCode'))
  assert.ok(logs.includes('下载入站文件失败：回调没有带 robotCode'))
})

test('token, download-URL, GET, network and stage failures leave a placeholder merged with the body; logs carry the reason only', async (t) => {
  // 1. token rejected
  {
    const h = startHarness(t, { fetch: withStep('token', () => ({ status: 200, body: { code: 'invalidClientIdOrSecret' } })) })
    latest(h.fake).emit(richTextPayload([{ text: '看这个' }, { type: 'picture', downloadCode: 'img_1' }]))
    await h.nextInput()
    assert.deepEqual(h.bubbles[0], [{ type: 'text', text: `看这个\n${IMAGE_PLACEHOLDER}` }])
    assert.ok(warnings(h.logger).some((message) => message.includes('下载入站图片失败：平台拒绝（invalidClientIdOrSecret）')))
    assert.equal(urls(h).length, 1, 'no download attempt after a token failure')
  }
  // 2. download URL rejected
  {
    const h = startHarness(t, { fetch: withStep('url', () => ({ status: 200, body: { code: 'invalidParameter.robotCode.downloadCode' } })) })
    latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
    await h.nextInput()
    assert.deepEqual(h.bubbles[0], [{ type: 'text', text: IMAGE_PLACEHOLDER }])
    assert.ok(warnings(h.logger).some((message) => message.includes('下载入站图片失败：平台拒绝（invalidParameter.robotCode.downloadCode）')))
  }
  // 3. GET 500
  {
    const h = startHarness(t, { fetch: withDownload(() => ({ status: 500 })) })
    latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
    await h.nextInput()
    assert.deepEqual(h.bubbles[0], [{ type: 'text', text: IMAGE_PLACEHOLDER }])
    assert.ok(warnings(h.logger).some((message) => message.includes('下载入站图片失败：下载失败（HTTP 500）')))
  }
  // 4. network error on the GET
  {
    const h = startHarness(t, { fetch: withDownload(() => { throw new TypeError('fetch failed') }) })
    latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
    await h.nextInput()
    assert.deepEqual(h.bubbles[0], [{ type: 'text', text: IMAGE_PLACEHOLDER }])
    assert.ok(warnings(h.logger).some((message) => message.includes('下载入站图片失败：网络错误（TypeError）')))
  }
  // 5. stage rejects
  {
    const h = startHarness(t, { stage: async () => { throw new Error('disk full') } })
    latest(h.fake).emit(richTextPayload([{ text: '收好' }, { type: 'picture', downloadCode: 'img_1' }]))
    latest(h.fake).emit(filePayload({ downloadCode: 'doc_1', fileName: 'y.pdf' }))
    await h.nextInput()
    await h.nextInput()
    assert.deepEqual(h.bubbles[1], [{ type: 'text', text: '[文件 y.pdf: 平台不支持下载]' }])
    assert.ok(warnings(h.logger).some((message) => message.includes('下载入站文件失败：disk full')))
  }
})

test('a token request that hangs is cut off after apiTimeoutMs', async (t) => {
  useTimers(t)
  const h = startHarness(t, { apiTimeoutMs: 50, fetch: withStep('token', () => hang()) })
  latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
  const delivered = h.nextInput()
  await flush()
  await advance(t, 50)
  await delivered
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: IMAGE_PLACEHOLDER }])
  assert.ok(warnings(h.logger).some((message) => message.includes('下载入站图片失败：超过 50 毫秒仍未完成')))
  assert.equal(h.fetch.calls[0]!.init.signal?.aborted, true)
})

test('failure logs never contain the secret, the token or the download URL', async (t) => {
  const h = startHarness(t, { fetch: withDownload(() => ({ status: 403 })) })
  latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
  await h.nextInput()
  const logs = h.logger.entries.map((entry) => entry.message).join('\n')
  assert.ok(logs.includes('下载失败（HTTP 403）'))
  for (const secret of ['test-secret', 'tok_fake', 'dl.test', 'sendBySession']) assert.ok(!logs.includes(secret), secret)
})

test('a pure picture whose download fails is still an input and still pins the window', async (t) => {
  const h = startHarness(t, { fetch: withDownload(() => ({ status: 500 })) })
  latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
  await h.nextInput()
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: IMAGE_PLACEHOLDER }])
  latest(h.fake).emit(payload({ content: 'elsewhere', conversationId: 'cid_other' }))
  await flush()
  assert.equal(h.bubbles.length, 1)
})

test('two pictures: the second failing leaves the first intact and a placeholder after it', async (t) => {
  const h = startHarness(t, { fetch: withDownload((call) => (call.url.endsWith('/img_2') ? { status: 500 } : platformReply(call))) })
  latest(h.fake).emit(richTextPayload([{ type: 'picture', downloadCode: 'img_1' }, { type: 'picture', downloadCode: 'img_2' }]))
  await h.nextInput()
  assert.deepEqual(h.bubbles[0], [{ type: 'image', data: IMAGE_BYTES }, { type: 'text', text: IMAGE_PLACEHOLDER }])
})

test('a download hanging past downloadTimeoutMs is aborted and leaves a placeholder', async (t) => {
  useTimers(t)
  const h = startHarness(t, { downloadTimeoutMs: 20, fetch: withDownload(() => hang()) })
  latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
  const delivered = h.nextInput()
  await flush()
  assert.equal(urls(h).at(-1), 'https://dl.test/img_1')
  await advance(t, 20)
  await delivered
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: IMAGE_PLACEHOLDER }])
  assert.equal(h.fetch.calls.at(-1)!.init.signal?.aborted, true)
  assert.ok(warnings(h.logger).some((message) => message.includes('下载入站图片失败：下载超过 20 毫秒仍未完成')))
})

// ---- 入站：引用带图 ----

test('a quoted picture is downloaded with this message\'s robotCode and becomes the quote bubble', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(payload({
    robotCode: 'dingother9999',
    text: { content: '这是什么', isReplyMsg: true, repliedMsg: { msgType: 'picture', content: JSON.stringify({ downloadCode: 'q_img' }) } },
  }))
  await h.nextInput()
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: '这是什么' }])
  assert.deepEqual(h.quoteBubbles[0], [{ type: 'image', data: IMAGE_BYTES }])
  assert.deepEqual(h.fetch.calls[1]!.body, { downloadCode: 'q_img', robotCode: 'dingother9999' })
  assert.equal(h.fetch.calls[2]!.url, 'https://dl.test/q_img')
})

test('a quoted file becomes a staged file in the quote bubble; a quoted "text + picture" richText keeps both', async (t) => {
  const h = startHarness(t)
  latest(h.fake).emit(payload({
    text: { content: '对比下', isReplyMsg: true, repliedMsg: { msgType: 'file', content: { downloadCode: 'q_doc', fileName: 'y.xlsx' } } },
  }))
  await h.nextInput()
  assert.deepEqual(h.quoteBubbles[0], [{ type: 'file', path: '/fake/inbound/1-y.xlsx', name: 'y.xlsx' }])
  assert.equal(h.stageCalls[0]!.name, 'y.xlsx')
  latest(h.fake).emit(payload({
    text: { content: '再看这个', isReplyMsg: true, repliedMsg: { msgType: 'richText', content: JSON.stringify({ richText: [{ msgType: 'text', content: '引用的字' }, { msgType: 'picture', downloadCode: 'q_img' }] }) } },
  }))
  await h.nextInput()
  assert.deepEqual(h.quoteBubbles[1], [{ type: 'text', text: '引用的字' }, { type: 'image', data: IMAGE_BYTES }])
})

test('a quoted picture that cannot be downloaded leaves a placeholder line in the quote bubble; a quoted video is omitted', async (t) => {
  const h = startHarness(t, { fetch: withDownload(() => ({ status: 500 })) })
  latest(h.fake).emit(payload({
    text: { content: '这是什么', isReplyMsg: true, repliedMsg: { msgType: 'picture', content: { downloadCode: 'q_img' } } },
  }))
  await h.nextInput()
  assert.deepEqual(h.bubbles[0], [{ type: 'text', text: '这是什么' }])
  assert.deepEqual(h.quoteBubbles[0], [{ type: 'text', text: IMAGE_PLACEHOLDER }])
  const requests = h.fetch.calls.length
  latest(h.fake).emit(payload({
    text: { content: '这段视频', isReplyMsg: true, repliedMsg: { msgType: 'video', content: { downloadCode: 'q_v' } } },
  }))
  await h.nextInput()
  assert.equal(h.quoteBubbles[1], undefined)
  assert.equal(h.fetch.calls.length, requests, 'nothing is requested for a quoted video')
})

// ---- 入站：顺序、过滤、stop ----

test('downloads run in arrival order: a slow file does not let a later text message overtake it', async (t) => {
  const gate = deferred<void>()
  const h = startHarness(t, { fetch: withDownload((call) => gate.promise.then(() => platformReply(call))) })
  latest(h.fake).emit(filePayload({ downloadCode: 'doc_1', fileName: 'a.pdf' }))
  latest(h.fake).emit(payload({ content: 'second' }))
  await flush()
  assert.equal(h.bubbles.length, 0, 'the text message waits behind the file')
  gate.resolve()
  await h.nextInput()
  await h.nextInput()
  assert.deepEqual(h.bubbles.map((bubble) => bubble[0]?.type), ['file', 'text'])
  assert.deepEqual(h.bubbles[1], [{ type: 'text', text: 'second' }])
})

test('nothing is downloaded for messages that are filtered out or intercepted', async (t) => {
  const h = startHarness(t, { config: { allowedUsers: ['staff_1'], botName: 'bot' } })
  const client = latest(h.fake)
  await pinWindow(h)
  client.emit(picturePayload({ downloadCode: 'img_1', senderStaffId: 'staff_2' }))
  client.emit(picturePayload({ downloadCode: 'img_1', senderId: 'bot_1', senderStaffId: 'bot_1' }))
  client.emit(picturePayload({ downloadCode: 'img_1', conversationId: 'cid_other' }))
  client.emit(groupPayload({ content: 'no mention', isInAtList: false, msgtype: 'picture' }))
  client.emit(asGroup(richTextPayload([{ text: '@bot /set-window-here' }, { type: 'picture', downloadCode: 'img_9' }])))
  await flush()
  assert.deepEqual(h.bubbles, [])
  assert.deepEqual(h.stageCalls, [])
  assert.ok(!urls(h).includes(TOKEN_URL), 'no token request')
  assert.deepEqual(urls(h), [WEBHOOK], 'only the receipt went out')
})

test('stop during a download aborts it: no input, no warn', async (t) => {
  const h = startHarness(t, { fetch: withDownload(() => hang()) })
  latest(h.fake).emit(picturePayload({ downloadCode: 'img_1' }))
  await flush()
  assert.equal(urls(h).at(-1), 'https://dl.test/img_1')
  const before = warnings(h.logger).length
  h.runtime.stop()
  await flush()
  assert.equal(h.fetch.calls.at(-1)!.init.signal?.aborted, true)
  assert.deepEqual(h.bubbles, [])
  assert.equal(warnings(h.logger).length, before)
})

// ---- 出站：文字走 sessionWebhook，媒体走服务端 API（设计 §13.6）----

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

test('[text, image, text, file] goes out in part order: webhook, token, upload, group send, webhook, upload, group send', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const filePath = await tempFile(t, 'report.pdf', FILE_BYTES)
  const h = startHarness(t)
  await pinWindow(h, GROUP_PIN)
  const bubble: Bubble = [
    { type: 'text', text: '看图' },
    { type: 'image', path: imagePath },
    { type: 'text', text: '再看文件' },
    { type: 'file', path: filePath, name: '报告.pdf' },
  ]
  assert.equal(await h.runtime.send(bubble), true)
  const calls = h.fetch.calls
  assert.deepEqual(urls(h), [
    WEBHOOK, TOKEN_URL, `${UPLOAD_URL}?access_token=tok_fake&type=image`, GROUP_SEND_PATH,
    WEBHOOK, `${UPLOAD_URL}?access_token=tok_fake&type=file`, GROUP_SEND_PATH,
  ])
  assert.equal(textOf(calls[0]!), '看图')
  assert.equal(textOf(calls[4]!), '再看文件')

  // 图片上传：multipart、一个 media 部件、文件名 = basename、类型按扩展名、content-length 等于实际字节数。
  const image = await uploaded(calls[2]!)
  assert.match(image.headers['content-type']!, /^multipart\/form-data; boundary=----dshimi[0-9a-f]{24}$/)
  assert.equal(image.headers['content-length'], String(image.bytes.byteLength))
  assert.equal(calls[2]!.init.method, 'POST')
  assert.equal(calls[2]!.init.redirect, 'error')
  assert.equal(calls[2]!.init.duplex, 'half')
  assert.deepEqual([...image.form.keys()], ['media'])
  const media = image.form.get('media') as File
  assert.equal(media.name, 'shot.png')
  assert.equal(media.type, 'image/png')
  assert.equal(media.size, PNG_BYTES.byteLength)
  assert.deepEqual(new Uint8Array(await media.arrayBuffer()), PNG_BYTES)
  assert.deepEqual(calls[3]!.body, { robotCode: 'dingtest1234', msgKey: 'sampleImageMsg', msgParam: '{"photoURL":"media-fake"}', openConversationId: 'cid_group' })
  assert.equal(requestHeaders(calls[3]!)['x-acs-dingtalk-access-token'], 'tok_fake')

  // 文件上传：类型 application/octet-stream，文件名取核心给的 name；token 已缓存，不再请求。
  const file = await uploaded(calls[5]!)
  assert.equal((file.form.get('media') as File).name, '报告.pdf')
  assert.equal((file.form.get('media') as File).type, 'application/octet-stream')
  assert.equal(file.headers['content-length'], String(file.bytes.byteLength))
  assert.deepEqual(calls[6]!.body, {
    robotCode: 'dingtest1234',
    msgKey: 'sampleFile',
    msgParam: JSON.stringify({ mediaId: 'media-fake', fileName: '报告.pdf', fileType: 'pdf' }),
    openConversationId: 'cid_group',
  })
  assert.equal(calls.filter((call) => call.url === TOKEN_URL).length, 1)
  assert.equal(warnings(h.logger).length, 0)
})

test('a single-chat target sends media through oToMessages/batchSend with userIds: [senderStaffId]', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const h = startHarness(t)
  await pinWindow(h)
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }]), true)
  assert.deepEqual(urls(h), [TOKEN_URL, `${UPLOAD_URL}?access_token=tok_fake&type=image`, OTO_SEND_PATH])
  assert.deepEqual(h.fetch.calls[2]!.body, { robotCode: 'dingtest1234', msgKey: 'sampleImageMsg', msgParam: '{"photoURL":"media-fake"}', userIds: ['staff_1'] })
  assert.ok(!('openConversationId' in h.fetch.calls[2]!.body))
})

test('a bubble ending in media still sends its trailing text as its own webhook message; markdown mode leaves media alone', async (t) => {
  const imagePath = await tempFile(t, 'shot.PNG', PNG_BYTES)
  const h = startHarness(t, { config: { markdown: true } })
  await pinWindow(h)
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }, textBubble('footer')[0]!]), true)
  assert.deepEqual(urls(h), [TOKEN_URL, `${UPLOAD_URL}?access_token=tok_fake&type=image`, OTO_SEND_PATH, WEBHOOK])
  assert.equal(h.fetch.calls[3]!.body.msgtype, 'markdown')
  const { form } = await uploaded(h.fetch.calls[1]!)
  assert.equal((form.get('media') as File).type, 'image/png', 'the extension match is case-insensitive')
})

test('an upload rejected by the platform becomes "[图片 未发送]" on the webhook and the send is still true', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const h = startHarness(t, {
    fetch: (call) => (call.url.startsWith(UPLOAD_URL) ? { status: 200, body: { errcode: 40004, errmsg: '不合法的媒体文件类型' } } : platformReply(call)),
  })
  await pinWindow(h)
  assert.equal(await h.runtime.send([textBubble('看')[0]!, { type: 'image', path: imagePath }]), true)
  assert.deepEqual(urls(h), [WEBHOOK, TOKEN_URL, `${UPLOAD_URL}?access_token=tok_fake&type=image`, WEBHOOK])
  assert.equal(textOf(h.fetch.calls[3]!), '[图片 未发送]')
  assert.ok(warnings(h.logger).some((message) => message.includes('发送 image') && message.includes('平台拒绝（40004）') && message.includes('改发占位')))
})

test('a media send in flight when the window is re-pinned still addresses the old conversation (target snapshot)', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const gate = deferred()
  const isUpload = (call: { url: string }) => call.url.startsWith(UPLOAD_URL)
  const h = startHarness(t, { fetch: (call) => (isUpload(call) ? gate.promise.then(() => platformReply(call)) : platformReply(call)) })
  await pinWindow(h, GROUP_PIN)
  const pending = h.runtime.send([{ type: 'image', path: imagePath }])
  // stat/readFile/token are real I/O before the (gated) upload is issued: wait for the call, not a fixed turn count.
  for (const deadline = Date.now() + 5_000; !h.fetch.calls.some(isUpload); ) {
    if (Date.now() > deadline) break
    await flush(1)
  }
  assert.ok(h.fetch.calls.some(isUpload), 'the upload is in flight')
  latest(h.fake).emit(payload({ content: '/set-window-here', conversationType: '2', conversationId: 'cid_group_2', isInAtList: true, sessionWebhook: OTHER_WEBHOOK }))
  await flush()
  gate.resolve()
  assert.equal(await pending, true)
  const sent = h.fetch.calls.find((call) => call.url === GROUP_SEND_PATH)
  assert.equal(sent?.body.openConversationId, 'cid_group', 'the robot send addresses the conversation pinned when the send started')
})

test('a media message rejected by the robot API (permission, invalid staff, flow control) becomes a placeholder and the send is true', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const rejections: Array<Record<string, unknown>> = [
    { code: 'Forbidden.AccessDenied.AccessTokenPermissionDenied' },
    { processQueryKey: 'q', invalidStaffIdList: ['staff_1'] },
    { processQueryKey: 'q', flowControlledStaffIdList: ['staff_1'] },
  ]
  for (const body of rejections) {
    const h = startHarness(t, { fetch: (call) => (call.url === OTO_SEND_PATH ? { status: 200, body } : platformReply(call)) })
    await pinWindow(h)
    assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }]), true, JSON.stringify(body))
    assert.equal(urls(h).at(-1), WEBHOOK)
    assert.equal(textOf(h.fetch.calls.at(-1)!), '[图片 未发送]')
  }
  const http = startHarness(t, { fetch: (call) => (call.url === OTO_SEND_PATH ? { status: 429 } : platformReply(call)) })
  await pinWindow(http)
  assert.equal(await http.runtime.send([{ type: 'image', path: imagePath }]), true)
  assert.equal(textOf(http.fetch.calls.at(-1)!), '[图片 未发送]')
  assert.ok(warnings(http.logger).some((message) => message.includes('平台返回 HTTP 429')))
})

test('stat precheck: an unreadable, empty or oversized file becomes a placeholder without a single request', async (t) => {
  const dir = await tempDir(t)
  const empty = join(dir, 'empty.png')
  await writeFile(empty, new Uint8Array(0))
  const big = join(dir, 'big.pdf')
  await writeFile(big, new Uint8Array(1))
  await truncate(big, 20 * 1024 * 1024 + 1) // 稀疏文件：没有真正写出 20 MiB
  const missing = join(dir, 'missing.png')
  const h = startHarness(t)
  await pinWindow(h)
  const bubble: BubblePart[] = [
    { type: 'image', path: missing },
    { type: 'image', path: empty },
    { type: 'file', path: big, name: 'big.pdf' },
    { type: 'image', path: join(dir, 'exact.png') },
  ]
  await writeFile(join(dir, 'exact.png'), new Uint8Array(20 * 1024 * 1024))
  assert.equal(await h.runtime.send(bubble), true)
  assert.deepEqual(h.fetch.calls.slice(0, 3).map(textOf), ['[图片 未发送]', '[图片 未发送]', '[文件 big.pdf 未发送]'])
  assert.deepEqual(urls(h).slice(3), [TOKEN_URL, `${UPLOAD_URL}?access_token=tok_fake&type=image`, OTO_SEND_PATH], 'a file exactly at the limit is uploaded, not pre-rejected')
  const logs = warnings(h.logger).join('\n')
  assert.ok(logs.includes('ENOENT'))
  assert.ok(logs.includes('文件是空的'))
  assert.ok(logs.includes('钉钉最多接受'))
})

test('a single chat without senderStaffId (unpublished app) or a callback without robotCode leaves a placeholder without a request', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const h = startHarness(t)
  await pinWindow(h, { senderStaffId: undefined })
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }]), true)
  assert.deepEqual(urls(h), [WEBHOOK])
  assert.equal(textOf(h.fetch.calls[0]!), '[图片 未发送]')
  assert.ok(warnings(h.logger).some((message) => message.includes('发布')))

  const k = startHarness(t)
  await pinWindow(k, { robotCode: undefined })
  assert.equal(await k.runtime.send([{ type: 'file', path: imagePath, name: 'x.png' }]), true)
  assert.deepEqual(urls(k), [WEBHOOK])
  assert.equal(textOf(k.fetch.calls[0]!), '[文件 x.png 未发送]')
})

test('a webp image is uploaded as a byte stream; the platform\'s rejection turns into a placeholder', async (t) => {
  const imagePath = await tempFile(t, 'shot.webp', PNG_BYTES)
  const h = startHarness(t, {
    fetch: (call) => (call.url.startsWith(UPLOAD_URL) ? { status: 200, body: { errcode: 40004, errmsg: '不合法的媒体文件类型' } } : platformReply(call)),
  })
  await pinWindow(h)
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }]), true)
  const { form } = await uploaded(h.fetch.calls[1]!)
  assert.equal((form.get('media') as File).type, 'application/octet-stream')
  assert.equal(textOf(h.fetch.calls.at(-1)!), '[图片 未发送]')
})

test('a placeholder that cannot itself be sent fails the whole send', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  let webhookDown = false
  const h = startHarness(t, {
    fetch: (call) => {
      if (call.url === WEBHOOK) return webhookDown ? { status: 500 } : platformReply(call)
      return call.url.startsWith(UPLOAD_URL) ? { status: 500 } : platformReply(call)
    },
  })
  await pinWindow(h)
  webhookDown = true
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }]), false)
  assert.deepEqual(urls(h), [TOKEN_URL, `${UPLOAD_URL}?access_token=tok_fake&type=image`, WEBHOOK])
})

test('an expired webhook with [image, text]: the image still goes out through the API, the text fails the send', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const h = startHarness(t)
  await pinWindow(h, { expiresAt: Date.now() - 1 })
  assert.equal(await h.runtime.send([{ type: 'image', path: imagePath }, textBubble('after')[0]!]), false)
  assert.deepEqual(urls(h), [TOKEN_URL, `${UPLOAD_URL}?access_token=tok_fake&type=image`, OTO_SEND_PATH])
  assert.ok(warnings(h.logger).some((message) => message.includes('会话 Webhook 已过期')))
})

test('every media part adds mediaBudgetMs to the deadline: a send with media outlives sendTimeoutMs', async (t) => {
  useTimers(t)
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const gate = deferred<void>()
  const h = startHarness(t, {
    config: { sendTimeoutMs: 50 },
    mediaBudgetMs: 1_000,
    fetch: (call) => (call.url.startsWith(UPLOAD_URL) ? gate.promise.then(() => platformReply(call)) : platformReply(call)),
  })
  await pinWindow(h)
  const pending = h.runtime.send([{ type: 'image', path: imagePath }])
  await flush()
  await advance(t, 49)
  assert.equal(await Promise.race([pending, 'pending']), 'pending', 'still in flight past sendTimeoutMs')
  await advance(t, 1)
  assert.equal(await Promise.race([pending, 'pending']), 'pending')
  gate.resolve()
  assert.equal(await pending, true)
  assert.equal(urls(h).at(-1), OTO_SEND_PATH)
})

test('an upload that outlives its budget gives up: the send is false, the placeholder is not sent', async (t) => {
  useTimers(t)
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const h = startHarness(t, {
    config: { sendTimeoutMs: 20 },
    mediaBudgetMs: 40,
    fetch: (call) => (call.url.startsWith(UPLOAD_URL) ? hang() : platformReply(call)),
  })
  await pinWindow(h)
  const pending = h.runtime.send([{ type: 'image', path: imagePath }])
  await flush()
  await advance(t, 60)
  assert.equal(await pending, false)
  assert.equal(h.fetch.calls.at(-1)!.init.signal?.aborted, true)
  assert.equal(urls(h).at(-1)!.startsWith(UPLOAD_URL), true, 'no placeholder after the deadline')
})

test('stop aborts an in-flight upload: the send settles false at once, no placeholder, no warn', async (t) => {
  const imagePath = await tempFile(t, 'shot.png', PNG_BYTES)
  const h = startHarness(t, { fetch: (call) => (call.url.startsWith(UPLOAD_URL) ? hang() : platformReply(call)) })
  await pinWindow(h)
  const pending = h.runtime.send([{ type: 'image', path: imagePath }])
  await flush()
  assert.equal(urls(h).at(-1)!.startsWith(UPLOAD_URL), true)
  const before = warnings(h.logger).length
  h.runtime.stop()
  assert.equal(await pending, false)
  assert.equal(h.fetch.calls.at(-1)!.init.signal?.aborted, true)
  assert.equal(urls(h).at(-1)!.startsWith(UPLOAD_URL), true, 'no placeholder after stop')
  assert.equal(warnings(h.logger).length, before)
})
