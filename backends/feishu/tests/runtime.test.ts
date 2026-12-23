import assert from 'node:assert/strict'
import { closeSync, openSync, rmSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'

import type { Bubble, BubblePart } from '../../../src/backends.js'
import { textBubble } from '../../shared/src/bubble.js'
import { CHUNK_MAX_BYTES } from '../src/outbound.js'
import { createRuntime } from '../src/runtime.js'
import {
  createFakeSdk,
  emit,
  fakeConfig,
  fileEvent,
  flush,
  gatedStream,
  groupEvent,
  hang,
  imageEvent,
  mention,
  postEvent,
  receiveEvent,
  startHarness,
  stallingStream,
  waitFor,
  warnings,
} from './helpers.js'
import type { Call, Harness, PostNode } from './helpers.js'
import { createLogger } from './helpers.js'

const RECEIPT = '[窗口] 已固定在此处。'
const OK = { code: 0, msg: 'ok' }
const LIMITED = { code: 230020, msg: 'This operation triggers the frequency limit' }
const PNG_BYTES = '\x89PNG-first-second-chunk'

/** 出站气泡部件的简写。 */
const T = (text: string): BubblePart => ({ type: 'text', text })
const M = (path: string, type: 'image' | 'file', name?: string): BubblePart => {
  const named = name === undefined ? {} : { name }
  return type === 'image' ? { type: 'image', path, ...named } : { type: 'file', path, ...named }
}

function textOf(call: Call): string {
  const content = JSON.parse(call.args.data.content) as { text?: string }
  assert.ok(typeof content.text === 'string', 'a text message carries content.text')
  return content.text
}

function imageOf(part: BubblePart | undefined): Extract<BubblePart, { type: 'image'; data: Uint8Array }> {
  assert.ok(part !== undefined && part.type === 'image' && 'data' in part, `expected an inbound image part, got ${JSON.stringify(part)}`)
  return part
}

/** 一个稀疏文件（不占磁盘块），测试结束即删除；只有测试会写磁盘，backend 运行时不写。 */
function tmpFile(t: TestContext, bytes: number, name: string): string {
  const path = join(tmpdir(), `dsh-imi-feishu-test-${randomUUID()}-${name}`)
  closeSync(openSync(path, 'w'))
  truncateSync(path, bytes)
  t.after(() => rmSync(path, { force: true }))
  return path
}

/** SDK 对 HTTP 4xx 抛出的错误形状；`data` 已解析（json 响应）或是未消费的流（stream 响应）。 */
function axiosError(status: number, data: unknown): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } })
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

/** pending 在当前微任务排空后仍未结束 → true。 */
async function stillPending(pending: Promise<unknown>): Promise<boolean> {
  const outcome = await Promise.race([pending.then(() => false, () => false), flush().then(() => true)])
  return outcome
}

function useTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
}

async function pinWindow(h: Harness, chatId = 'oc_chat'): Promise<void> {
  emit(h.fake, receiveEvent({ messageId: `om_pin_${chatId}`, chatId }))
  await flush()
  h.bubbles.length = 0
  h.quotes.length = 0
  h.inputs.length = 0
  h.quoteTexts.length = 0
}

// ---- 入站过滤（backends/README.md §6）----

test('the handler returns synchronously: nothing is requested before it returns', async (t) => {
  const h = startHarness(t)
  const result = emit(h.fake, groupEvent({ parentId: 'om_src' }))
  assert.equal(result, undefined, 'the handler must not return a Promise (the SDK ACKs after it returns)')
  assert.equal(h.fake.requests.length, 0)
  assert.equal(h.fake.gets.length, 0)
  await flush()
  assert.deepEqual(h.inputs, ['hello'])
  assert.deepEqual(h.quoteTexts, ['quoted'])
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
  // 群里的图片 / 文件消息没有 mentions，永远不算 @bot；内容为空的 post / image 也不是输入。
  for (const messageType of ['post', 'image']) emit(h.fake, groupEvent({ messageId: `om_${messageType}`, messageType }))
  emit(h.fake, imageEvent({ messageId: 'om_img', chatType: 'group' }))
  emit(h.fake, fileEvent({ messageId: 'om_file', chatType: 'group' }))
  emit(h.fake, receiveEvent({ messageId: 'om_7', text: '   ' }))
  emit(h.fake, groupEvent({ messageId: 'om_8', text: '@_user_1' }))
  emit(h.fake, groupEvent({ messageId: 'om_9', text: '@_user_1 hello @_user_2', mentions: [mention(), mention('ou_other', '@_user_2', 'Other')] }))
  emit(h.fake, groupEvent({ messageId: 'om_10', text: '@_user_1 @_all go', mentions: [mention(), all] }))
  await flush()
  assert.deepEqual(h.inputs, ['from dm', 'from group', 'hello @Other', '@所有人 go'])
  assert.equal(h.fake.resources.length, 0, 'rejected messages download nothing')
})

test('allowedUsers: messages from other senders are ignored and logged with their open_id', async (t) => {
  const h = startHarness(t, { config: { allowedUsers: ['ou_admin'] } })
  emit(h.fake, receiveEvent({ messageId: 'om_1', text: 'hi' }))
  emit(h.fake, receiveEvent({ messageId: 'om_2', text: '/set-window-here' }))
  emit(h.fake, imageEvent({ messageId: 'om_3' }))
  await flush()
  assert.deepEqual(h.inputs, [])
  assert.equal(h.fake.creates.length, 0, 'a command from a non-whitelisted user is ignored too')
  assert.equal(h.fake.resources.length, 0, 'media of a rejected message is never downloaded')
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

const quoted = (content: unknown, extra: Record<string, unknown> = {}): unknown => ({ code: 0, msg: 'ok', data: { items: [{ msg_type: 'text', deleted: false, body: { content }, ...extra }] } })

test('quote assembly: a reply carries the quoted message as its own quote bubble', async (t) => {
  const h = startHarness(t, { fake: { onGet: () => quoted(JSON.stringify({ text: 'quoted\r\nsecond' })) } })
  emit(h.fake, receiveEvent({ messageId: 'om_q', parentId: 'om_src', text: 'body' }))
  await flush()
  assert.deepEqual(h.inputs, ['body'])
  assert.deepEqual(h.quoteTexts, ['quoted\nsecond'])
  assert.deepEqual(h.quotes, [[{ type: 'text', text: 'quoted\nsecond' }]], 'no "> " prefix: the core quotes it')
  assert.equal(h.fake.gets[0]?.args.path?.message_id, 'om_src')
})

test('quote + group @bot: the quote keeps its @bot placeholder, the body loses it', async (t) => {
  const h = startHarness(t, { fake: { onGet: () => quoted(JSON.stringify({ text: '@_user_1 quoted' })) } })
  emit(h.fake, groupEvent({ messageId: 'om_q', parentId: 'om_src', text: '@_user_1 body' }))
  await flush()
  assert.deepEqual(h.inputs, ['body'])
  assert.deepEqual(h.quoteTexts, ['@_user_1 quoted'])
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

// ---- 引用即输入（合同 §5 / §6：正文空 + 引用有内容）----

test('quote-only: an empty body whose quote reads back as text is input as [] plus the quote, and pins; the quote is read exactly once', async (t) => {
  const h = startHarness(t, { fake: { onGet: () => quoted(JSON.stringify({ text: 'quoted' })) } })
  emit(h.fake, groupEvent({ messageId: 'om_q', parentId: 'om_src', text: '@_user_1' }))
  await flush()
  assert.deepEqual(h.bubbles, [[]])
  assert.deepEqual(h.quotes, [[{ type: 'text', text: 'quoted' }]])
  assert.equal(h.fake.gets.length, 1)
  assert.equal(await h.runtime.send(textBubble('reply')), true, 'the quoted message alone pins the window')
})

test('quote-only: an empty body whose quote is deleted, a card or unreadable is ignored and does not pin', async (t) => {
  const h = startHarness(t, {
    fake: {
      onGet: (call) => {
        if (call === 1) return { code: 0, msg: 'ok', data: { items: [{ msg_type: 'text', deleted: true }] } }
        if (call === 2) return quoted(JSON.stringify({ title: 'card', elements: [] }), { msg_type: 'interactive' })
        return { code: 99991672, msg: 'no permission' }
      },
    },
  })
  for (const messageId of ['om_1', 'om_2', 'om_3']) emit(h.fake, receiveEvent({ messageId, parentId: 'om_src', text: '' }))
  await flush()
  assert.deepEqual(h.bubbles, [])
  assert.equal(await h.runtime.send(textBubble('nobody pinned')), false)
  // 窗口没有被固定：另一个聊天的消息仍然可以成为第一条输入。
  emit(h.fake, receiveEvent({ messageId: 'om_4', chatId: 'oc_b', text: 'first' }))
  await flush()
  assert.deepEqual(h.inputs, ['first'])
  assert.equal(await h.runtime.send(textBubble('reply')), true)
})

test('quote-only: in another window the quote is never read; with a body the quote is read exactly once', async (t) => {
  const h = startHarness(t, { fake: { onGet: () => quoted(JSON.stringify({ text: 'quoted' })) } })
  await pinWindow(h, 'oc_home')
  emit(h.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_other', parentId: 'om_src', text: '@_user_1' }))
  await flush()
  assert.equal(h.fake.gets.length, 0, 'another window: the quote is not even read')
  assert.deepEqual(h.bubbles, [])
  emit(h.fake, receiveEvent({ messageId: 'om_2', chatId: 'oc_home', parentId: 'om_src', text: 'body' }))
  await flush()
  assert.equal(h.fake.gets.length, 1)
  assert.deepEqual(h.inputs, ['body'])
  assert.deepEqual(h.quoteTexts, ['quoted'])
})

// ---- 入站媒体（设计 §13.3、§13.4、§13.5）----

test('inbound image: downloaded into bytes, mediaType from the response header, nothing staged', async (t) => {
  const h = startHarness(t)
  const got = h.nextInput()
  emit(h.fake, imageEvent({ messageId: 'om_img' }))
  await got
  assert.equal(h.fake.resources.length, 1)
  assert.deepEqual({ ...h.fake.resources[0], at: 0 }, { path: { message_id: 'om_img', file_key: 'img_1' }, params: { type: 'image' }, at: 0 })
  const part = imageOf(h.bubbles[0]?.[0])
  assert.equal(Buffer.from(part.data).toString(), PNG_BYTES, 'both chunks arrive, in order')
  assert.equal(part.mediaType, 'image/png')
  assert.equal(h.stageCalls.length, 0, 'an image is held as bytes, not staged')
})

test('inbound file: the download stream is handed to stage chunk by chunk; input waits for staging', async (t) => {
  let release = (): void => {}
  const staged: Array<{ name: string; chunks: number }> = []
  const h = startHarness(t, {
    stage: async (name, data) => {
      let chunks = 0
      for await (const _chunk of data) chunks += 1
      staged.push({ name, chunks })
      await new Promise<void>((resolve) => { release = resolve })
      return `/staged/${name}`
    },
  })
  emit(h.fake, fileEvent({ messageId: 'om_f' }))
  await flush()
  assert.deepEqual(staged, [{ name: 'report.pdf', chunks: 2 }], 'the stream is consumed as it arrives, not buffered first')
  assert.deepEqual(h.bubbles, [], 'input is not called before stage resolves')
  assert.deepEqual({ ...h.fake.resources[0], at: 0 }, { path: { message_id: 'om_f', file_key: 'file_1' }, params: { type: 'file' }, at: 0 })
  const got = h.nextInput()
  release()
  await got
  assert.deepEqual(h.bubbles, [[{ type: 'file', path: '/staged/report.pdf', name: 'report.pdf' }]])
})

test('inbound post: text and image keep their reading order; a failed download leaves a placeholder in place', async (t) => {
  const t1: PostNode = { tag: 'text', text: '看这个' }
  const img = (key: string): PostNode => ({ tag: 'img', image_key: key })
  const h = startHarness(t, { fake: { resources: { 'om_p2/img_bad': new Error('boom') } } })
  const got = h.nextInput()
  emit(h.fake, postEvent({ messageId: 'om_p1', paragraphs: [[t1], [img('img_a')]] }))
  await got
  const got2 = h.nextInput()
  emit(h.fake, postEvent({ messageId: 'om_p2', paragraphs: [[img('img_ok')], [img('img_bad')], [t1]] }))
  await got2
  assert.equal(h.bubbles[0]?.length, 2)
  assert.deepEqual(h.bubbles[0]?.[0], { type: 'text', text: '看这个' })
  imageOf(h.bubbles[0]?.[1])
  assert.deepEqual(h.bubbles[1]?.slice(1), [{ type: 'text', text: '[图片: 平台不支持下载]\n看这个' }], 'the placeholder merges with the text after it')
  imageOf(h.bubbles[1]?.[0])
  assert.match(warnings(h.logger)[0] ?? '', /inbound image img_bad download failed \(boom\)/)
})

test('inbound: a 4xx download whose error body is a stream is reported with the platform code', async (t) => {
  const error = axiosError(400, Readable.from([Buffer.from('{"code":234037,"msg":"file too large"}')]))
  const h = startHarness(t, { fake: { resources: { 'om_f/file_1': error } } })
  emit(h.fake, fileEvent({ messageId: 'om_f' }))
  await flush()
  assert.deepEqual(h.bubbles, [[{ type: 'text', text: '[文件 report.pdf: 平台不支持下载]' }]])
  assert.match(warnings(h.logger)[0] ?? '', /inbound file file_1 download failed \(code 234037 file too large\)/)
})

test('inbound: a rejected stage is treated like a failed download', async (t) => {
  const h = startHarness(t, { stage: async () => { throw new Error('disk full') } })
  emit(h.fake, fileEvent({ messageId: 'om_f', fileName: 'spec v2.pdf' }))
  await flush()
  assert.deepEqual(h.bubbles, [[{ type: 'text', text: '[文件 spec v2.pdf: 平台不支持下载]' }]])
  assert.match(warnings(h.logger)[0] ?? '', /disk full/)
})

test('inbound quote with media: the quoted image is downloaded with the quoted message id', async (t) => {
  const h = startHarness(t, { fake: { onGet: () => quoted(JSON.stringify({ image_key: 'img_q' }), { msg_type: 'image' }) } })
  emit(h.fake, receiveEvent({ messageId: 'om_q', parentId: 'om_src', text: '这是什么' }))
  await flush()
  assert.deepEqual(h.bubbles, [[{ type: 'text', text: '这是什么' }]])
  assert.equal(h.quotes[0]?.length, 1)
  imageOf(h.quotes[0]?.[0])
  assert.deepEqual(h.fake.resources.map((call) => [call.path.message_id, call.path.file_key]), [['om_src', 'img_q']])
})

test('inbound quote with media: a failed quoted download leaves a placeholder inside the quote bubble', async (t) => {
  const h = startHarness(t, {
    fake: { onGet: () => quoted(JSON.stringify({ image_key: 'img_q' }), { msg_type: 'image' }), resources: { 'om_src/img_q': new Error('boom') } },
  })
  emit(h.fake, receiveEvent({ messageId: 'om_q', parentId: 'om_src', text: '这是什么' }))
  await flush()
  assert.deepEqual(h.bubbles, [[{ type: 'text', text: '这是什么' }]])
  assert.deepEqual(h.quotes[0], [{ type: 'text', text: '[图片: 平台不支持下载]' }])
})

test('inbound quote with media: a quoted post gives [text, image]; deleted or card quotes are omitted silently', async (t) => {
  const post = { title: '看这个', zh_cn: { title: '看这个', content: [[{ tag: 'img', image_key: 'img_q' }]] } }
  const h = startHarness(t, {
    fake: {
      onGet: (call) => {
        if (call === 1) return quoted(JSON.stringify(post), { msg_type: 'post' })
        if (call === 2) return { code: 0, msg: 'ok', data: { items: [{ msg_type: 'text', deleted: true }] } }
        return quoted(JSON.stringify({ title: 'card', elements: [] }), { msg_type: 'interactive' })
      },
    },
  })
  for (const messageId of ['om_1', 'om_2', 'om_3']) emit(h.fake, receiveEvent({ messageId, parentId: 'om_src' }))
  await flush()
  assert.deepEqual(h.quoteTexts, ['看这个\n[图片 未发送]', '', ''], 'the quote bubble is [text, image]; a missing quote is []')
  assert.equal(h.quotes[0]?.[0]?.type, 'text')
  imageOf(h.quotes[0]?.[1])
  assert.deepEqual(warnings(h.logger), [], 'a missing quote is normal, not an anomaly')
})

test('inbound ordering: a later plain message waits behind an earlier one whose download is pending', async (t) => {
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const h = startHarness(t, { fake: { resources: { 'om_a/file_1': { chunks: gatedStream(Buffer.from('part'), gate) } } } })
  const bubbles = h.bubbles
  emit(h.fake, fileEvent({ messageId: 'om_a' }))
  emit(h.fake, receiveEvent({ messageId: 'om_b', text: 'second' }))
  await flush()
  assert.equal(bubbles.length, 0, 'B waits behind A')
  const got = h.nextInput()
  release()
  await got
  await flush()
  assert.equal(bubbles.length, 2)
  assert.equal(bubbles[0]?.[0]?.type, 'file')
  assert.deepEqual(bubbles[1], [{ type: 'text', text: 'second' }])
})

test('inbound: nothing is downloaded for messages that are filtered out', async (t) => {
  const denied = startHarness(t, { config: { allowedUsers: ['ou_admin'] } })
  emit(denied.fake, imageEvent({ messageId: 'om_1' }))
  await flush()
  assert.equal(denied.fake.resources.length, 0, 'allowlist')

  const h = startHarness(t)
  await pinWindow(h, 'oc_home')
  emit(h.fake, imageEvent({ messageId: 'om_2', chatId: 'oc_other' }))
  emit(h.fake, postEvent({ messageId: 'om_3', chatId: 'oc_cmd', paragraphs: [[{ tag: 'text', text: '/set-window-here' }], [{ tag: 'img', image_key: 'img_x' }]] }))
  await flush()
  assert.equal(h.fake.resources.length, 0, 'other window and /set-window-here')
  assert.deepEqual(h.bubbles, [])
  assert.equal(h.fake.creates.length, 1, 'the command still pins and answers')
  assert.equal(h.fake.creates[0]?.args.data.receive_id, 'oc_cmd')
})

test('inbound: a group post that only @bots plus an image delivers just the image', async (t) => {
  const h = startHarness(t)
  const got = h.nextInput()
  emit(h.fake, postEvent({ messageId: 'om_g', chatType: 'group', mentions: [mention()], paragraphs: [[{ tag: 'at', user_id: '@_user_1' }], [{ tag: 'img', image_key: 'img_g' }]] }))
  await got
  assert.equal(h.bubbles[0]?.length, 1)
  imageOf(h.bubbles[0]?.[0])
})

test('inbound: a download body that stalls times out into a placeholder', async (t) => {
  useTimers(t)
  const h = startHarness(t, { fake: { resources: { 'om_s/img_1': { chunks: stallingStream() } } } })
  emit(h.fake, imageEvent({ messageId: 'om_s' }))
  await flush()
  assert.deepEqual(h.bubbles, [], 'still reading')
  await advance(t, 60_000)
  assert.deepEqual(h.bubbles, [[{ type: 'text', text: '[图片: 平台不支持下载]' }]])
  assert.match(warnings(h.logger)[0] ?? '', /inbound image img_1 download failed \(下载超过 60000 毫秒未完成\)/)
  assert.equal(h.fake.downloadStreams[0]?.destroyed, true)
})

test('inbound: stop during a download aborts the stream and nothing reaches input', async (t) => {
  const h = startHarness(t, { fake: { resources: { 'om_s/file_1': { chunks: stallingStream() } } } })
  emit(h.fake, fileEvent({ messageId: 'om_s' }))
  await flush()
  assert.equal(h.fake.resources.length, 1, 'the download started')
  h.runtime.stop()
  await flush()
  assert.deepEqual(h.bubbles, [], 'no input after stop')
  assert.equal(h.fake.downloadStreams[0]?.destroyed, true)
  assert.equal(h.fake.downloadStreams[0]?.errored?.message, 'stopped')
  assert.deepEqual(warnings(h.logger), [], 'a stop is not a download failure')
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
  assert.equal(await h.runtime.send(textBubble('out')), true)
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
  assert.equal(await h.runtime.send(textBubble('out')), false, 'still rate limited, but aimed at the new window')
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
  assert.equal(await h.runtime.send(textBubble('out')), true)
  assert.equal(h.fake.creates.at(-1)?.args.data.receive_id, 'oc_b')
})

// ---- 发送 ----

test('send: false before start, without a window, after stop, and for non-arrays; an empty bubble is true', async (t) => {
  const { sdk, state } = createFakeSdk()
  const runtime = createRuntime({ config: fakeConfig(), logger: createLogger(), input: () => {}, stage: async () => '', sdk })
  assert.equal(await runtime.send(textBubble('x')), false, 'before start')
  runtime.start()
  t.after(() => runtime.stop())
  assert.equal(await runtime.send(textBubble('x')), false, 'no window')
  emit(state, receiveEvent())
  await flush()
  assert.equal(await runtime.send('x' as unknown as Bubble), false)
  assert.equal(await runtime.send(7 as unknown as Bubble), false)
  assert.equal(await runtime.send([]), true, 'nothing to send is not a failure')
  assert.equal(state.creates.length, 0)
  runtime.stop()
  assert.equal(await runtime.send(textBubble('x')), false, 'after stop')
})

test('send: logical messages are delivered in call order and long ones are segmented losslessly', async (t) => {
  const h = startHarness(t)
  await pinWindow(h)
  const long = `${'x'.repeat(CHUNK_MAX_BYTES * 2 + 10)}\nfooter`
  assert.equal(await h.runtime.send(textBubble('first')), true)
  assert.equal(await h.runtime.send(textBubble(long)), true)
  const sent = h.fake.creates.map(textOf)
  assert.equal(sent.length, 4)
  assert.equal(sent[0], 'first')
  assert.equal(sent.slice(1).join(''), long)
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
  assert.equal(await h.runtime.send(textBubble('**bold**')), true)
  assert.equal(h.fake.creates[0]?.args.data.msg_type, 'post')
  assert.deepEqual(JSON.parse(h.fake.creates[0]!.args.data.content), { zh_cn: { content: [[{ tag: 'md', text: '**bold**' }]] } })
})

test('send: platform rejections, network errors and timeouts return false without throwing', async (t) => {
  useTimers(t)
  let outcome = (): unknown => ({ code: 230001, msg: 'nope' })
  const h = startHarness(t, { fake: { onCreate: () => outcome() } })
  await pinWindow(h)
  assert.equal(await h.runtime.send(textBubble('a')), false)
  assert.match(warnings(h.logger).at(-1) ?? '', /发送失败：create 返回 code 230001 nope/)

  outcome = () => { throw new Error('read ECONNRESET') }
  assert.equal(await h.runtime.send(textBubble('b')), false)
  assert.match(warnings(h.logger).at(-1) ?? '', /发送失败：create 请求失败（read ECONNRESET）/)

  outcome = () => hang()
  const pending = h.runtime.send(textBubble('c'))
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
  const pending = h.runtime.send(textBubble('a'))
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
  const http429 = (): unknown => axiosError(429, { code: 99991400, msg: 'request trigger frequency limit' })
  for (const [name, outcome, code] of [['business code', (): unknown => LIMITED, 230020], ['HTTP 429', http429, 99991400]] as const) {
    // 预算要容得下两次 500 毫秒的等待，否则第三次尝试没有预算（重试受剩余预算约束）。
    const h = startHarness(t, { config: { sendTimeoutMs: 5_000 }, fake: { onCreate: outcome } })
    await pinWindow(h)
    const pending = h.runtime.send(textBubble('a'))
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
  assert.equal(await h.runtime.send(textBubble('a')), false)
  assert.equal(h.fake.creates.length, 1)
  assert.match(warnings(h.logger).at(-1) ?? '', /code 230006.*机器人能力/)
})

test('send never calls input; an inbound message during an in-flight send still reaches input', async (t) => {
  let release = (): void => {}
  const h = startHarness(t, { fake: { onCreate: (call) => (call === 1 ? new Promise<void>((resolve) => { release = resolve }).then(() => OK) : OK) } })
  await pinWindow(h)
  const pending = h.runtime.send(textBubble('x'))
  await flush()
  assert.deepEqual(h.inputs, [], 'send alone never calls input')
  emit(h.fake, receiveEvent({ messageId: 'om_2', text: 'during' }))
  await flush()
  assert.deepEqual(h.inputs, ['during'], 'inbound is not gated by the in-flight send')
  release()
  assert.equal(await pending, true)
  assert.deepEqual(h.inputs, ['during'])
})

// ---- 出站媒体（设计 §13.6、§13.7）----

test('send media: [text, image, text, file] becomes four physical messages in order; uploads read the file as a stream', async (t) => {
  const png = tmpFile(t, 150_000, 'shot.png')
  const pdf = tmpFile(t, 3_000, 'spec.pdf')
  const h = startHarness(t)
  await pinWindow(h)
  assert.equal(await h.runtime.send([T('看这个'), M(png, 'image', 'shot.png'), T('再见'), M(pdf, 'file', 'spec v2.pdf')]), true)
  assert.deepEqual(h.fake.creates.map((call) => call.args.data.msg_type), ['text', 'image', 'text', 'file'])
  assert.equal(textOf(h.fake.creates[0]!), '看这个')
  assert.deepEqual(JSON.parse(h.fake.creates[1]!.args.data.content), { image_key: 'img_fake' })
  assert.equal(textOf(h.fake.creates[2]!), '再见')
  assert.deepEqual(JSON.parse(h.fake.creates[3]!.args.data.content), { file_key: 'file_fake' })
  for (const call of h.fake.creates) {
    assert.equal(call.args.params?.receive_id_type, 'chat_id')
    assert.equal(call.args.data.receive_id, 'oc_chat')
  }
  const [image, file] = h.fake.uploads
  assert.equal(image?.kind, 'image')
  assert.equal(image?.stream, true, 'a ReadStream, not a Buffer')
  assert.equal(image?.imageType, 'message')
  assert.equal(image?.bytes, 150_000)
  assert.ok((image?.chunks ?? 0) > 1, 'the bytes arrive in several chunks')
  assert.equal(file?.stream, true)
  assert.equal(file?.fileName, 'spec v2.pdf')
  assert.equal(file?.fileType, 'pdf')
  assert.equal(file?.bytes, 3_000)
})

test('send media: file_type follows the name\'s extension; everything else uploads as a stream and takes basename as the name', async (t) => {
  const h = startHarness(t)
  await pinWindow(h)
  const clip = tmpFile(t, 10, 'clip.mp4')
  const doc = tmpFile(t, 10, 'paper.DOC')
  const plain = tmpFile(t, 10, 'plain')
  assert.equal(await h.runtime.send([M(clip, 'file', 'clip.mp4'), M(doc, 'file', 'paper.DOC'), M(plain, 'file')]), true)
  assert.deepEqual(h.fake.uploads.map((call) => [call.fileName, call.fileType]), [['clip.mp4', 'stream'], ['paper.DOC', 'doc'], [basename(plain), 'stream']])
  assert.deepEqual(h.fake.creates.map((call) => call.args.data.msg_type), ['file', 'file', 'file'])
})

test('send media: a rejected upload degrades to a placeholder text in place and the bubble still succeeds', async (t) => {
  const png = tmpFile(t, 10, 'x.png')
  const rejected = startHarness(t, { fake: { onUpload: () => { throw axiosError(400, { code: 234006, msg: 'image too large' }) } } })
  await pinWindow(rejected)
  assert.equal(await rejected.runtime.send([T('a'), M(png, 'image'), T('b')]), true)
  assert.deepEqual(rejected.fake.creates.map((call) => call.args.data.msg_type), ['text', 'text', 'text'])
  assert.deepEqual(rejected.fake.creates.map(textOf), ['a', '[图片 未发送]', 'b'])
  assert.match(warnings(rejected.logger)[0] ?? '', /send image .* failed \(code 234006 image too large\); sending a placeholder instead/)

  // 2xx 但 code ≠ 0（SDK 返回 null）与包装形 { code, data } 都按平台拒绝处理。
  const wrapped = startHarness(t, { fake: { onUpload: (call) => (call === 1 ? { code: 0, data: { file_key: 'file_ok' } } : { code: 234011, msg: 'bad image' }) } })
  await pinWindow(wrapped)
  const pdf = tmpFile(t, 10, 'spec.pdf')
  assert.equal(await wrapped.runtime.send([M(pdf, 'file', 'spec.pdf'), M(png, 'image')]), true)
  assert.deepEqual(JSON.parse(wrapped.fake.creates[0]!.args.data.content), { file_key: 'file_ok' }, 'the wrapped key shape is read too')
  assert.equal(textOf(wrapped.fake.creates[1]!), '[图片 未发送]')
  assert.match(warnings(wrapped.logger)[0] ?? '', /failed \(code 234011 bad image\)/)

  const empty = startHarness(t, { fake: { onUpload: () => null } })
  await pinWindow(empty)
  assert.equal(await empty.runtime.send([M(png, 'image')]), true)
  assert.equal(textOf(empty.fake.creates[0]!), '[图片 未发送]')
  assert.match(warnings(empty.logger)[0] ?? '', /上传没有返回 image_key/)
})

test('send media: a missing, empty or oversized file becomes a placeholder without any upload', async (t) => {
  const empty = tmpFile(t, 0, 'empty.txt')
  const big = tmpFile(t, 31 * 1024 * 1024, 'big.bin')
  const bigImage = tmpFile(t, 11 * 1024 * 1024, 'big.png')
  const h = startHarness(t)
  await pinWindow(h)
  assert.equal(await h.runtime.send([M('/nonexistent/dir/x.png', 'image'), M(empty, 'file', 'empty.txt'), M(big, 'file'), M(bigImage, 'image')]), true)
  assert.equal(h.fake.uploads.length, 0, 'nothing is uploaded when stat already says no')
  assert.deepEqual(h.fake.creates.map(textOf), ['[图片 未发送]', '[文件 empty.txt 未发送]', `[文件 ${basename(big)} 未发送]`, '[图片 未发送]'])
  const warned = warnings(h.logger).join('\n')
  assert.match(warned, /ENOENT/)
  assert.match(warned, /file is empty/)
  assert.match(warned, /Feishu accepts at most 31457280/)
  assert.match(warned, /Feishu accepts at most 10485760/)
})

test('send media: an upload that never finishes times out into a placeholder and its stream is destroyed', async (t) => {
  useTimers(t)
  const png = tmpFile(t, 10, 'x.png')
  const h = startHarness(t, { fake: { onUpload: () => hang() } })
  await pinWindow(h)
  const pending = h.runtime.send([M(png, 'image'), T('tail')])
  await waitFor(() => h.fake.uploads.length === 1)
  assert.equal(h.fake.uploads.length, 1)
  assert.equal(await stillPending(pending), true)
  await advance(t, 60_000)
  assert.equal(await pending, true, 'a media timeout is not a bubble failure')
  assert.deepEqual(h.fake.creates.map(textOf), ['[图片 未发送]', 'tail'])
  assert.match(warnings(h.logger)[0] ?? '', /upload did not finish within 60000 ms; sending a placeholder instead/)
  const source = h.fake.uploads[0]?.source
  assert.ok(source instanceof Readable)
  assert.equal(source.errored?.message, 'upload finished', 'giving up destroys the stream so the request aborts')
})

test('send media: a rate-limited upload is not retried', async (t) => {
  const png = tmpFile(t, 10, 'x.png')
  const h = startHarness(t, { fake: { onUpload: () => ({ code: 230020, msg: 'limited' }) } })
  await pinWindow(h)
  assert.equal(await h.runtime.send([M(png, 'image')]), true)
  assert.equal(h.fake.uploads.length, 1)
  assert.equal(textOf(h.fake.creates[0]!), '[图片 未发送]')
})

test('send media: when the uploaded image or file message itself cannot be delivered, the bubble fails', async (t) => {
  const png = tmpFile(t, 10, 'x.png')
  const rejected = startHarness(t, { fake: { onCreate: (call) => (call === 2 ? { code: 230001, msg: 'nope' } : OK) } })
  await pinWindow(rejected)
  assert.equal(await rejected.runtime.send([T('a'), M(png, 'image'), T('b')]), false)
  assert.deepEqual(rejected.fake.creates.map((call) => call.args.data.msg_type), ['text', 'image'], 'nothing after the failed image')
  assert.equal(rejected.fake.uploads.length, 1)

  const network = startHarness(t, { fake: { onCreate: () => { throw new Error('read ECONNRESET') } } })
  await pinWindow(network)
  assert.equal(await network.runtime.send([M(png, 'image')]), false)
  assert.match(warnings(network.logger)[0] ?? '', /发送失败：create 请求失败（read ECONNRESET）/)
})

test('send media: the deadline grows by 60 s per media part', async (t) => {
  useTimers(t)
  const png = tmpFile(t, 10, 'x.png')
  const h = startHarness(t, { fake: { onCreate: (call) => (call === 1 ? hang() : OK) } })
  await pinWindow(h)
  const pending = h.runtime.send([M(png, 'image'), T('tail')])
  await waitFor(() => h.fake.creates.length === 1)
  assert.equal(h.fake.uploads.length, 1, 'the upload went through')
  assert.equal(h.fake.creates.length, 1, 'the image message is hanging')
  await advance(t, 30_000)
  assert.equal(await stillPending(pending), true, 'a media bubble waits longer than sendTimeoutMs')
  await advance(t, 31_000)
  assert.equal(await pending, false)
  assert.match(warnings(h.logger).at(-1) ?? '', /发送失败：超过 61000 毫秒仍未完成/)
})

test('send media: in a topic window the image message replies inside the thread', async (t) => {
  const png = tmpFile(t, 10, 'x.png')
  const h = startHarness(t)
  emit(h.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root' }))
  await flush()
  assert.equal(await h.runtime.send([M(png, 'image')]), true)
  assert.equal(h.fake.creates.length, 0)
  assert.equal(h.fake.replies.length, 1)
  assert.equal(h.fake.replies[0]?.args.path?.message_id, 'om_root')
  assert.equal(h.fake.replies[0]?.args.data.reply_in_thread, true)
  assert.equal(h.fake.replies[0]?.args.data.msg_type, 'image')
})

test('send media: stop aborts an in-flight upload and the send settles false', async (t) => {
  const png = tmpFile(t, 10, 'x.png')
  const h = startHarness(t, { fake: { onUpload: () => hang() } })
  await pinWindow(h)
  const pending = h.runtime.send([M(png, 'image')])
  await waitFor(() => h.fake.uploads.length === 1)
  assert.equal(h.fake.uploads.length, 1)
  h.runtime.stop()
  assert.equal(await pending, false)
  const source = h.fake.uploads[0]?.source
  assert.ok(source instanceof Readable)
  assert.equal(source.errored?.message, 'stopped')
  assert.equal(h.fake.creates.length, 0)
})

// ---- 发送节奏 ----

test('pacing: consecutive sends to one chat keep the minimum interval', async (t) => {
  useTimers(t)
  const h = startHarness(t, { config: { sendIntervalMs: 250 } })
  await pinWindow(h)
  assert.equal(await h.runtime.send(textBubble('a')), true)
  const second = h.runtime.send(textBubble('b'))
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
  const inflight = h.runtime.send(textBubble('a'))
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
  // 话题内的消息带 root_id，按设计会带上根消息的引用；主时间线是另一个窗口，被忽略。
  assert.deepEqual(h.inputs, ['topic'], 'the main timeline is another window')
  assert.deepEqual(h.quoteTexts, ['quoted'])
  assert.equal(await h.runtime.send(textBubble('out')), true)
  assert.equal(h.fake.creates.length, 0)
  assert.equal(h.fake.replies.length, 1)
  assert.equal(h.fake.replies[0]?.args.path?.message_id, 'om_root')
  assert.equal(h.fake.replies[0]?.args.data.reply_in_thread, true)
})

test('a topic message without root_id anchors on the message itself', async (t) => {
  const h = startHarness(t)
  emit(h.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', text: '@_user_1 topic' }))
  await flush()
  assert.equal(await h.runtime.send(textBubble('out')), true)
  assert.equal(h.fake.replies[0]?.args.path?.message_id, 'om_1')
})

test('a failed topic reply falls back to the group; a rate-limited one does not', async (t) => {
  useTimers(t)
  const rejected = startHarness(t, { fake: { onReply: () => ({ code: 230001, msg: 'gone' }) } })
  emit(rejected.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root' }))
  await flush()
  assert.equal(await rejected.runtime.send(textBubble('out')), true)
  assert.equal(rejected.fake.replies.length, 1)
  assert.equal(rejected.fake.creates[0]?.args.data.receive_id, 'oc_g')
  assert.match(warnings(rejected.logger).at(-1) ?? '', /话题内回复失败（code 230001 gone），改发到群主时间线/)

  const limited = startHarness(t, { config: { sendTimeoutMs: 5_000 }, fake: { onReply: () => LIMITED } })
  emit(limited.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root' }))
  await flush()
  const pending = limited.runtime.send(textBubble('out'))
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
  assert.equal(await network.runtime.send(textBubble('out')), false)
  assert.equal(network.fake.replies.length, 1)
  assert.equal(network.fake.creates.length, 0, 'the platform may have received the reply: no second copy')
  assert.match(warnings(network.logger).at(-1) ?? '', /发送失败：reply 请求失败（read ECONNRESET）/)

  const timeout = startHarness(t, { fake: { onReply: () => hang() } })
  emit(timeout.fake, groupEvent({ messageId: 'om_1', chatId: 'oc_g', threadId: 'omt_1', rootId: 'om_root' }))
  await flush()
  assert.equal(await settle(t, timeout.runtime.send(textBubble('out'))), false)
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
  assert.equal(await h.runtime.send(textBubble('x')), true)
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
  const pending = h.runtime.send(textBubble('x'))
  await flush()
  assert.equal(h.fake.creates.length, 1)
  h.runtime.stop()
  assert.equal(await pending, false)
  emit(h.fake, receiveEvent({ messageId: 'om_after', text: 'late' }))
  await flush()
  assert.deepEqual(h.inputs, [], 'no input after stop')
  assert.equal(await h.runtime.send(textBubble('y')), false)
  h.runtime.stop()
  assert.deepEqual(h.fake.closes, [{ force: true }])
})

test('the runtime refuses to start twice or to start after stop', (t) => {
  const { sdk } = createFakeSdk()
  const runtime = createRuntime({ config: fakeConfig(), logger: createLogger(), input: () => {}, stage: async () => '', sdk })
  runtime.start()
  assert.throws(() => runtime.start(), /already started/)
  runtime.stop()
  assert.throws(() => runtime.start(), /already stopped/)
})

test('createRuntime fails fast on a missing sdk', () => {
  const { sdk } = createFakeSdk()
  assert.throws(
    () => createRuntime({ config: fakeConfig(), logger: createLogger(), input: () => {}, stage: async () => '', sdk: null as unknown as typeof sdk }),
    /sdk/,
  )
})
