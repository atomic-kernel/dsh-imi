import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import test from 'node:test'
import type { Bubble } from '../../../src/backends.js'
import { textBubble } from '../../shared/src/bubble.js'
import { segmentText } from '../../shared/src/segment.js'
import {
  FILE_MAX_BYTES,
  IMAGE_MAX_BYTES,
  MEDIA_UPLOAD_TIMEOUT_MS,
  WINDOW_RECEIPT,
  createRuntime,
  TEXT_MAX,
} from '../src/runtime.js'
import { connectedRuntime, createFakeSessionFactory, createLogger, fakeStage, flush, message, OWNER_JID, selfMessage, tempFile, testAuth, testConfig, textOf, waitFor } from './helpers.js'
import type { Sent } from './helpers.js'

/** 媒体内容的 mimetype（文字为 undefined）。 */
const mimetypeOf = (sent: Sent): string | undefined => ('text' in sent.content ? undefined : sent.content.mimetype)

// 对应 backends/README.md §6 的「发送」「send 不调用 input」。

test('发送: 两条逻辑消息按调用顺序发出；长消息无损分段，每段不超过 4000', async () => {
  const { factory, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  const long = `${'x'.repeat(4000)}\n${'y'.repeat(4000)}😀${'z'.repeat(1500)}`
  assert.equal(await runtime.send(textBubble(long)), true)
  const chunks = session.sent.map(textOf)
  assert.equal(chunks.join(''), long)
  assert.ok(chunks.length >= 3)
  assert.equal(chunks.length, segmentText(long, TEXT_MAX).length)
  assert.ok(chunks.every((chunk) => chunk.length <= TEXT_MAX))
  assert.ok(session.sent.every((sent) => sent.jid === OWNER_JID))
  // 每段的 messageId 由本 backend 生成，用来抑制回显
  assert.ok(session.sent.every((sent) => /^[0-9A-F]{20}$/.test(sent.messageId)))
  assert.equal(new Set(session.sent.map((sent) => sent.messageId)).size, session.sent.length)

  assert.equal(await runtime.send(textBubble('second')), true)
  assert.equal(textOf(session.sent.at(-1)!), 'second')
})

test('发送: 没有输出点、未 start、未连接、已 stop 时返回 false', async () => {
  // 未 start
  const factory = createFakeSessionFactory()
  const idle = createRuntime({ config: testConfig(), auth: testAuth(), logger: createLogger(), input: () => undefined, stage: fakeStage().stage, openSession: factory.openSession })
  assert.equal(await idle.send(textBubble('x')), false)

  const { factory: live, runtime } = await connectedRuntime()
  // 还没有输出点
  assert.equal(await runtime.send(textBubble('x')), false)
  live.sessions[0]!.emitMessage(selfMessage('go'))
  assert.equal(await runtime.send(textBubble('ok')), true)
  // 未连接（重连期间）
  live.sessions[0]!.emitClose(408, false)
  await flush()
  assert.equal(await runtime.send(textBubble('x')), false)
  // 已 stop
  await runtime.stop()
  assert.equal(await runtime.send(textBubble('x')), false)
  assert.equal(live.sessions[0]!.sent.length, 1)
})

test('发送: 参数不是字符串返回 false；空字符串返回 true 且不调用平台', async () => {
  const { factory, runtime } = await connectedRuntime()
  factory.sessions[0]!.emitMessage(selfMessage('go'))
  assert.equal(await runtime.send(42 as unknown as Bubble), false)
  assert.equal(await runtime.send(null as unknown as Bubble), false)
  assert.equal(await runtime.send([]), true)
  assert.equal(factory.sessions[0]!.sent.length, 0)
})

test('发送: 平台返回错误时返回 false、不抛出，后面的分段不再发', async () => {
  const { factory, logger, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  session.script.push('ok', new Error('forbidden by server'))
  assert.equal(await runtime.send(textBubble('a'.repeat(9000))), false)
  assert.equal(session.sent.length, 2)
  assert.ok(logger.messages('warn').some((text) => text.includes('发送失败') && text.includes('forbidden by server')))
  // 失败不影响之后的发送
  assert.equal(await runtime.send(textBubble('retry by core')), true)
})

test('发送: 平台一直不响应时，到达截止时间返回 false 并中止在途请求', async () => {
  // 真实计时，截止时间设得很短。
  const factory = createFakeSessionFactory()
  const logger = createLogger()
  const runtime = createRuntime({ config: testConfig(), auth: testAuth(), logger, input: () => undefined, stage: fakeStage().stage, openSession: factory.openSession, sendDeadlineMs: 20 })
  await runtime.start()
  factory.sessions[0]!.emitOpen()
  factory.sessions[0]!.emitMessage(selfMessage('go'))
  factory.sessions[0]!.script.push('hang')
  assert.equal(await runtime.send(textBubble('x')), false)
  assert.equal(factory.sessions[0]!.sent[0]!.signal.aborted, true)
  assert.ok(logger.messages('warn').some((text) => text.includes('发送失败')))
  assert.equal(await runtime.send(textBubble('after')), true)
})

test('发送: send 的调用期间不调用 input', async () => {
  const factory = createFakeSessionFactory()
  let inSend = false
  let calledDuringSend = false
  const runtime = createRuntime({
    config: testConfig(),
    auth: testAuth(),
    logger: createLogger(),
    input: () => {
      if (inSend) calledDuringSend = true
      return undefined
    },
    stage: fakeStage().stage,
    openSession: factory.openSession,
  })
  await runtime.start()
  factory.sessions[0]!.emitOpen()
  factory.sessions[0]!.emitMessage(selfMessage('go'))
  await flush()
  inSend = true
  assert.deepEqual(await Promise.all([runtime.send(textBubble('a')), runtime.send(textBubble('b'))]), [true, true])
  inSend = false
  assert.equal(calledDuringSend, false)
  await runtime.stop()
})

test('发送: 日志里不出现消息正文', async () => {
  const { factory, logger, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('SECRET-INPUT-BODY'))
  session.script.push(new Error('SECRET-ERROR'))
  await runtime.send(textBubble('SECRET-OUTPUT-BODY'))
  const text = logger.messages().join('\n')
  assert.equal(text.includes('SECRET-INPUT-BODY'), false)
  assert.equal(text.includes('SECRET-OUTPUT-BODY'), false)
})

// 出站媒体（设计 §14.6、§14.8）：每个媒体各成一条消息、流式上传、失败原位占位。

test('发送媒体: [text, image, text, file] 按顺序各成一条消息；流式上传、mimetype 按扩展名、fileName 缺省 basename、带 mediaUploadTimeoutMs', async (t) => {
  const { factory, inputs, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  await flush()
  const png = await tempFile(t, 'shot.png', new Uint8Array([137, 80, 78, 71, 1, 2, 3]))
  const bin = await tempFile(t, 'x.bin', new Uint8Array([9, 9]))
  const pdf = await tempFile(t, '报告.pdf', new Uint8Array([37, 80, 68, 70]))
  const bubble: Bubble = [
    { type: 'text', text: 'see' },
    { type: 'image', path: png, name: 'renamed.png' },
    { type: 'text', text: 'and' },
    { type: 'file', path: bin },
    { type: 'file', path: pdf },
  ]
  assert.equal(await runtime.send(bubble), true)
  assert.deepEqual(
    session.sent.map((sent) => ('text' in sent.content ? 'text' : 'image' in sent.content ? 'image' : 'document')),
    ['text', 'image', 'text', 'document', 'document'],
  )
  const [lead, image, between, doc, named] = session.sent
  const media = [image!, doc!, named!]
  assert.equal(image!.jid, OWNER_JID)
  assert.equal(mimetypeOf(image!), 'image/png')
  assert.deepEqual([image!.bytes, image!.chunks], [(await stat(png)).size, 1])
  assert.deepEqual([mimetypeOf(doc!), 'document' in doc!.content && doc!.content.fileName], ['application/octet-stream', 'x.bin'])
  assert.deepEqual([doc!.bytes, doc!.chunks], [2, 1])
  assert.deepEqual([mimetypeOf(named!), 'document' in named!.content && named!.content.fileName], ['application/pdf', '报告.pdf'])
  // part.name 覆盖 basename：图片的 fileName 不传出站，只影响日志与占位
  assert.equal('image' in image!.content && 'fileName' in image!.content, false)
  // 文字消息不带上传超时，媒体消息带
  assert.equal(lead!.mediaUploadTimeoutMs, undefined)
  assert.equal(between!.mediaUploadTimeoutMs, undefined)
  assert.ok(media.every((sent) => sent.mediaUploadTimeoutMs === MEDIA_UPLOAD_TIMEOUT_MS))
  // 每个物理消息都登记了 messageId：用它们回显的消息不被当成输入
  assert.ok(session.sent.every((sent) => /^[0-9A-F]{20}$/.test(sent.messageId)))
  for (const sent of session.sent) {
    session.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true, id: sent.messageId }, { conversation: 'echo' }))
    session.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true, id: `SERVER-${sent.messageId}` }, { conversation: 'echo' }))
  }
  await flush()
  assert.deepEqual(inputs, ['go'])
  // 流在发送后关闭
  assert.equal('image' in image!.content && image!.content.image.stream.destroyed, true)
})

test('发送媒体: 气泡以媒体结尾时 footer 文字单独一条；回执仍是纯文字内容', async (t) => {
  const { factory, inputs, runtime } = await connectedRuntime({ allowedUsers: ['15551234567@s.whatsapp.net'] })
  const session = factory.sessions[0]!
  const png = await tempFile(t, 'a.png', new Uint8Array([1]))
  session.emitMessage(selfMessage('go'))
  await flush()
  assert.equal(await runtime.send([{ type: 'image', path: png }, { type: 'text', text: 'footer' }]), true)
  assert.deepEqual(session.sent.map(textOf), ['<image>', 'footer'])
  session.emitMessage(selfMessage('/set-window-here'))
  assert.deepEqual(session.sent.at(-1)!.content, { text: WINDOW_RECEIPT })
  await flush()
  assert.deepEqual(inputs, ['go'])
})

test('发送媒体: 平台拒绝（500 / 400 / 网络错误）→ 原位发占位文字、继续发后面的部件、返回 true', async (t) => {
  const { factory, logger, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  await flush()
  const png = await tempFile(t, 'a.png', new Uint8Array([1]))
  const bin = await tempFile(t, 'b.bin', new Uint8Array([1]))
  // 三个媒体被平台拒绝，中间的文字与占位照常发出
  session.script.push(new Error('Media upload failed on all hosts'), 'ok', 'ok', new Error('Bad Request'), 'ok', new Error('socket hang up'))
  const bubble: Bubble = [{ type: 'image', path: png }, { type: 'text', text: 'still here' }, { type: 'file', path: bin }, { type: 'file', path: png, name: 'c.bin' }]
  assert.equal(await runtime.send(bubble), true)
  assert.deepEqual(session.sent.map(textOf), ['<image>', '[图片 未发送]', 'still here', '<document>', '[文件 b.bin 未发送]', '<document>', '[文件 c.bin 未发送]'])
  const warnings = logger.messages('warn').filter((text) => text.includes('改为发送占位'))
  assert.equal(warnings.length, 3)
  assert.ok(warnings[0]!.includes('Media upload failed on all hosts') && warnings[2]!.includes('c.bin'))
})

test('发送媒体: 读不到、空文件、图片超过 16 MiB、文件超过 100 MiB → 占位，不发请求也不读文件', async (t) => {
  const { factory, logger, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  await flush()
  const empty = await tempFile(t, 'empty.png', 0)
  const bigImage = await tempFile(t, 'big.png', IMAGE_MAX_BYTES + 1)
  const bigFile = await tempFile(t, 'big.bin', FILE_MAX_BYTES + 1)
  const missing = '/nonexistent/dir/missing.png'
  const bubble: Bubble = [
    { type: 'image', path: missing },
    { type: 'image', path: empty },
    { type: 'image', path: bigImage },
    { type: 'file', path: bigFile, name: 'big.bin' },
  ]
  assert.equal(await runtime.send(bubble), true)
  assert.deepEqual(session.sent.map(textOf), [
    '[图片 未发送]',
    '[图片 未发送]',
    '[图片 未发送]',
    '[文件 big.bin 未发送]',
  ])
  assert.ok(session.sent.every((sent) => 'text' in sent.content))
  const warnings = logger.messages('warn').filter((text) => text.includes('改为发送占位'))
  assert.equal(warnings.length, 4)
  assert.ok(warnings.some((text) => text.includes('ENOENT')))
  assert.ok(warnings.some((text) => text.includes('空的')))
  assert.ok(warnings.some((text) => text.includes(String(IMAGE_MAX_BYTES))))
  assert.ok(warnings.some((text) => text.includes(String(FILE_MAX_BYTES))))
})

test('发送媒体: 恰好 16 MiB 的图片照常上传', async (t) => {
  const { factory, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  await flush()
  const png = await tempFile(t, 'edge.jpg', IMAGE_MAX_BYTES)
  assert.equal(await runtime.send([{ type: 'image', path: png }]), true)
  const sent = session.sent.at(-1)!
  assert.equal(textOf(sent), '<image>')
  assert.equal(sent.bytes, IMAGE_MAX_BYTES)
  assert.ok(sent.chunks >= 1)
})

test('发送媒体: 截止时间随媒体数增加；到点后返回 false 并中止在途上传', async (t) => {
  const factory = createFakeSessionFactory()
  const logger = createLogger()
  const png = await tempFile(t, 'slow.png', new Uint8Array([1]))
  // 真实计时：文字预算 30ms，每个媒体追加 150ms
  const runtime = createRuntime({
    config: testConfig(),
    auth: testAuth(),
    logger,
    input: () => undefined,
    stage: fakeStage().stage,
    openSession: factory.openSession,
    sendDeadlineMs: 30,
    mediaBudgetMs: 150,
  })
  await runtime.start()
  factory.sessions[0]!.emitOpen()
  factory.sessions[0]!.emitMessage(selfMessage('go'))
  await flush()
  factory.sessions[0]!.script.push('hang')
  const started = Date.now()
  const pending = runtime.send([{ type: 'image', path: png }])
  await new Promise<void>((resolve) => setTimeout(resolve, 80))
  // 纯文字的预算已经过了，带一个媒体的还在等
  assert.deepEqual(factory.sessions[0]!.sent.map(textOf), ['<image>'])
  assert.equal(await pending, false)
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 170 && elapsed < 1000, `elapsed ${elapsed}`)
  assert.equal(factory.sessions[0]!.sent[0]!.signal.aborted, true)
  // 截止后不再发占位
  assert.equal(factory.sessions[0]!.sent.length, 1)
  assert.equal(logger.messages('warn').some((text) => text.includes('改为发送占位')), false)
  await runtime.stop()
})

test('发送媒体: stop 中止在途上传 → send 立即 false、不记 warn、不发占位', async (t) => {
  const { factory, logger, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  await flush()
  const pdf = await tempFile(t, 'x.pdf', new Uint8Array([1]))
  session.script.push('hang')
  const pending = runtime.send([{ type: 'file', path: pdf, name: 'x.pdf' }])
  await waitFor(() => session.sent.length === 1)
  await runtime.stop()
  assert.equal(await pending, false)
  assert.equal(session.sent[0]!.signal.aborted, true)
  assert.equal(session.sent.length, 1)
  assert.equal(logger.messages('warn').some((text) => text.includes('发送失败') || text.includes('占位')), false)
})

test('发送媒体: 占位文字自身发送失败时返回 false；之后的部件不再发', async (t) => {
  const { factory, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  await flush()
  const png = await tempFile(t, 'a.png', new Uint8Array([1]))
  // 媒体：拒绝；占位文字：也拒绝
  session.script.push(new Error('upload rejected'), new Error('text rejected'))
  assert.equal(await runtime.send([{ type: 'file', path: png }, { type: 'text', text: 'never' }]), false)
  assert.deepEqual(session.sent.map(textOf), ['<document>', '[文件 a.png 未发送]'])
})
