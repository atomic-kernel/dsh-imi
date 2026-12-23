import assert from 'node:assert/strict'
import test from 'node:test'
import { bubbleToText, textBubble } from '../../shared/src/bubble.js'
import { createRuntime, INBOUND_IMAGE_MAX_BYTES, UNDECRYPTABLE_WARN_INTERVAL_MS, WINDOW_RECEIPT } from '../src/runtime.js'
import {
  audioMessage,
  connectedRuntime,
  CONTACT,
  createClock,
  createFakeSessionFactory,
  createLogger,
  documentMessage,
  directMessage,
  fakeStage,
  flush,
  GROUP,
  groupMessage,
  imageMessage,
  message,
  OWNER_JID,
  OWNER_LID,
  selfMedia,
  selfMessage,
  START_MS,
  stickerMessage,
  STRANGER,
  testAuth,
  testConfig,
  textOf,
  videoMessage,
  waitFor,
} from './helpers.js'

// 对应 backends/README.md §6 的「入站过滤」「引用拼装」「窗口固定」「回执」「入站媒体」；媒体部分对应设计 §14.3–§14.5。
// 窗口固定之后，其它聊天的消息会被忽略，所以需要在多个聊天里收消息的用例各用一个 runtime。

test('入站过滤: 自聊的消息进入核心；lid 形态和备用地址两种识别方式各自生效', async () => {
  const plain = await connectedRuntime()
  plain.factory.sessions[0]!.emitMessage(selfMessage('hello'))
  await flush()
  assert.deepEqual(plain.inputs, ['hello'])

  const lid = await connectedRuntime()
  lid.factory.sessions[0]!.emitMessage(message({ remoteJid: OWNER_LID, fromMe: true }, { conversation: 'via lid' }))
  await flush()
  assert.deepEqual(lid.inputs, ['via lid'])

  const alt = await connectedRuntime()
  alt.factory.sessions[0]!.emitMessage(message({ remoteJid: '999999999@s.whatsapp.net', remoteJidAlt: OWNER_JID, fromMe: true }, { conversation: 'via alt' }))
  await flush()
  assert.deepEqual(alt.inputs, ['via alt'])
})

test('入站过滤: 名单里的联系人可以私聊；不在名单里的私聊不进入，同一个发送者只记一次日志', async () => {
  const { factory, inputs, logger } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(directMessage(CONTACT, 'hi'))
  session.emitMessage(directMessage(STRANGER, 'first'))
  session.emitMessage(directMessage(STRANGER, 'second'))
  session.emitMessage(directMessage(STRANGER, 'third'))
  await flush()
  assert.deepEqual(inputs, ['hi'])
  const warnings = logger.messages('warn').filter((text) => text.includes('allowedUsers'))
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0]!.includes(STRANGER))
})

test('入站过滤: allowedUsers 为空时，不是所有者的私聊和群聊 @ 都不进入核心，所有者的私聊和群聊 @ 都会进入', async () => {
  const others = await connectedRuntime()
  others.factory.sessions[0]!.emitMessage(directMessage(CONTACT, 'dm'))
  others.factory.sessions[0]!.emitMessage(groupMessage(CONTACT, '@8613800138000 group'))
  await flush()
  assert.deepEqual(others.inputs, [])

  const self = await connectedRuntime()
  self.factory.sessions[0]!.emitMessage(selfMessage('self chat'))
  await flush()
  assert.deepEqual(self.inputs, ['self chat'])

  const ownGroup = await connectedRuntime()
  ownGroup.factory.sessions[0]!.emitMessage(groupMessage(OWNER_JID, '@8613800138000 from my phone', { fromMe: true }))
  await flush()
  assert.deepEqual(ownGroup.inputs, ['from my phone'])
})

test('入站过滤: 所有者在手机上发给别人的消息不是输入', async () => {
  const { factory, inputs } = await connectedRuntime({ allowedUsers: [CONTACT] })
  factory.sessions[0]!.emitMessage(message({ remoteJid: CONTACT, fromMe: true }, { conversation: 'to a friend' }))
  await flush()
  assert.deepEqual(inputs, [])
})

test('入站过滤: 群里必须真正 @ 登录账号；只引用登录账号的消息不算', async () => {
  const { factory, inputs } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(groupMessage(CONTACT, 'no mention', { mention: false }))
  session.emitMessage(groupMessage(CONTACT, 'reply only', { mention: false, quoted: 'bot said' }))
  await flush()
  assert.deepEqual(inputs, [])
  session.emitMessage(groupMessage(CONTACT, '@8613800138000 real mention'))
  await flush()
  assert.deepEqual(inputs, ['real mention'])
})

test('入站过滤: 系统事件、广播和频道、没有正文也没有媒体的消息都不进入核心', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('stub', { messageStubType: 32 }))
  session.emitMessage(message({ remoteJid: 'status@broadcast', fromMe: false }, { conversation: 'status' }))
  session.emitMessage(message({ remoteJid: '123@newsletter', fromMe: false }, { conversation: 'news' }))
  session.emitMessage(selfMessage('', { message: { reactionMessage: { text: '👍' } } }))
  session.emitMessage(selfMessage('', { message: { protocolMessage: { type: 1 } } }))
  session.emitMessage(selfMessage('', { message: { pollCreationMessage: { name: '?' } } }))
  session.emitMessage(selfMessage('   '))
  await flush()
  assert.deepEqual(inputs, [])
  // stub 类型为 0 的消息不是系统事件
  session.emitMessage(selfMessage('real', { messageStubType: 0 }))
  await flush()
  assert.deepEqual(inputs, ['real'])
})

test('入站过滤: 本 backend 自己发出的消息回显时不被当成输入', async () => {
  const { factory, inputs, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  assert.equal(await runtime.send(textBubble('reply')), true)
  const sent = session.sent[0]!
  // 请求时使用的 id 与平台返回的 id 两种回显都被丢弃
  session.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true, id: sent.messageId }, { conversation: 'reply' }))
  session.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true, id: `SERVER-${sent.messageId}` }, { conversation: 'reply' }))
  assert.deepEqual(inputs, ['go'])
})

test('入站过滤: 五种类包装都能解出正文', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  for (const key of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']) {
    session.emitMessage(selfMessage('', { message: { [key]: { message: { conversation: `in ${key}` } } } }))
  }
  await flush()
  assert.deepEqual(inputs, ['in ephemeralMessage', 'in viewOnceMessage', 'in viewOnceMessageV2', 'in viewOnceMessageV2Extension'])
})

test('入站过滤: 群里只 @ 登录账号、没有其它文字时不调用 input', async () => {
  const { factory, inputs } = await connectedRuntime({ allowedUsers: [CONTACT] })
  factory.sessions[0]!.emitMessage(groupMessage(CONTACT, '@8613800138000'))
  await flush()
  assert.deepEqual(inputs, [])
})

test('入站过滤: 群里只 @ 登录账号 + 引用 → input([], quote)，并固定窗口', async () => {
  const { factory, inputs, quotes, bubbles, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  factory.sessions[0]!.emitMessage(groupMessage(CONTACT, '@8613800138000', { quoted: 'q' }))
  await flush()
  assert.deepEqual(bubbles, [[]])
  assert.deepEqual(quotes, ['q'])
  assert.equal(await runtime.send(textBubble('reply')), true, 'the quoted message alone is a valid input')
  assert.deepEqual(inputs, [''])
})

test('入站过滤: 消息按到达顺序各调用一次 input；input 抛出或拒绝只记日志', async () => {
  const factory = createFakeSessionFactory()
  const clock = createClock()
  const logger = createLogger()
  const received: string[] = []
  const runtime = createRuntime({
    config: testConfig(),
    auth: testAuth(),
    logger,
    input: (bubble) => {
      const text = bubbleToText(bubble)
      received.push(text)
      if (text === 'throw') throw new Error('core down')
      if (text === 'reject') return Promise.reject(new Error('core rejected'))
      return undefined
    },
    stage: fakeStage().stage,
    openSession: factory.openSession,
    now: clock.now,
    sleep: clock.sleep,
  })
  await runtime.start()
  await flush()
  const session = factory.sessions[0]!
  session.emitOpen()
  session.emitMessage(selfMessage('one'))
  session.emitMessage(selfMessage('two\nlines'))
  session.emitMessage(selfMessage('throw'))
  session.emitMessage(selfMessage('reject'))
  session.emitMessage(selfMessage('fine'))
  await flush()
  assert.deepEqual(received, ['one', 'two\nlines', 'throw', 'reject', 'fine'])
  assert.equal(logger.messages('warn').filter((text) => text.includes('核心处理输入失败')).length, 2)
  await runtime.stop()
})

test('引用拼装: 引用是独立的 quote 气泡（不加 >）；引用里的 @ 保留', async () => {
  const { factory, inputs, quotes } = await connectedRuntime()
  const quoted = { quotedMessage: { conversation: 'first\nsecond' } }
  factory.sessions[0]!.emitMessage(selfMessage('', { message: { extendedTextMessage: { text: 'what about this?', contextInfo: quoted } } }))
  await flush()
  assert.deepEqual(inputs, ['what about this?'])
  assert.deepEqual(quotes, ['first\nsecond'])
})

test('引用拼装: 群里先剔除正文里的 @，引用原样', async () => {
  const { factory, inputs, quotes } = await connectedRuntime({ allowedUsers: [CONTACT] })
  factory.sessions[0]!.emitMessage(groupMessage(CONTACT, '@8613800138000 explain', { quoted: '@8613800138000 earlier @15551234567' }))
  await flush()
  assert.deepEqual(inputs, ['explain'])
  assert.deepEqual(quotes, ['@8613800138000 earlier @15551234567'])
})

test('窗口固定: 首条有效消息自动固定窗口，不发回执；之后其它聊天的消息被静默忽略', async () => {
  const { factory, inputs, logger, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  assert.equal(await runtime.send(textBubble('too early')), false)

  session.emitMessage(directMessage(CONTACT, 'first'))
  await flush()
  assert.deepEqual(inputs, ['first'])
  assert.equal(session.sent.length, 0)
  assert.equal(await runtime.send(textBubble('answer')), true)
  assert.equal(session.sent[0]!.jid, CONTACT)

  session.emitMessage(selfMessage('other chat'))
  session.emitMessage(groupMessage(CONTACT, '@8613800138000 other group'))
  assert.deepEqual(inputs, ['first'])
  assert.equal(logger.messages().some((text) => text.includes('other chat') || text.includes('other group')), false)
})

test('窗口固定: /set-window-here 在任何允许的聊天里重新固定并发回执，之后的输出发往新窗口', async () => {
  const { factory, inputs, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('start'))
  await flush()
  assert.equal(await runtime.send(textBubble('to self')), true)
  assert.equal(session.sent.at(-1)!.jid, OWNER_JID)

  session.emitMessage(directMessage(CONTACT, '  /set-window-here \n'))
  assert.deepEqual(inputs, ['start'])
  assert.equal(textOf(session.sent.at(-1)!), WINDOW_RECEIPT)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)
  assert.equal(await runtime.send(textBubble('to contact')), true)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)

  // 同一个窗口重复执行也发回执
  const receipts = session.sent.filter((sent) => textOf(sent) === WINDOW_RECEIPT).length
  session.emitMessage(directMessage(CONTACT, '/set-window-here'))
  assert.equal(session.sent.filter((sent) => textOf(sent) === WINDOW_RECEIPT).length, receipts + 1)
  // 群里带 @ 的命令也算，回执发到群里
  session.emitMessage(groupMessage(CONTACT, '@8613800138000 /set-window-here'))
  assert.equal(textOf(session.sent.at(-1)!), WINDOW_RECEIPT)
  assert.equal(session.sent.at(-1)!.jid, GROUP)
  assert.equal(await runtime.send(textBubble('to group')), true)
  assert.equal(session.sent.at(-1)!.jid, GROUP)
})

test('窗口固定: 带参数、多行的 /set-window-here 不是命令；引用回复时的命令也算', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('/set-window-here now'))
  session.emitMessage(selfMessage('/set-window-here\nsecond line'))
  session.emitMessage(selfMessage('> /set-window-here'))
  await flush()
  assert.deepEqual(inputs, ['/set-window-here now', '/set-window-here\nsecond line', '> /set-window-here'])
  assert.equal(session.sent.length, 0)
  session.emitMessage(selfMessage('', { message: { extendedTextMessage: { text: '/set-window-here', contextInfo: { quotedMessage: { conversation: 'pin here' } } } } }))
  assert.equal(inputs.length, 3)
  assert.equal(session.sent.length, 1)
  assert.equal(textOf(session.sent[0]!), WINDOW_RECEIPT)
})

test('窗口固定: 同一条 /set-window-here 被重复投递时只发一次回执', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  const command = selfMessage('/set-window-here')
  session.emitMessage(command)
  session.emitMessage(command)
  session.emitMessage(command, true)
  assert.deepEqual(inputs, [])
  assert.equal(session.sent.filter((sent) => textOf(sent) === WINDOW_RECEIPT).length, 1)
})

test('窗口固定: 不在名单里的发送者发的命令被忽略', async () => {
  const { factory, inputs, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('start'))
  await flush()
  session.emitMessage(directMessage(STRANGER, '/set-window-here'))
  session.emitMessage(groupMessage(STRANGER, '@8613800138000 /set-window-here'))
  assert.deepEqual(inputs, ['start'])
  assert.equal(await runtime.send(textBubble('x')), true)
  assert.equal(session.sent.at(-1)!.jid, OWNER_JID)
})

test('窗口固定: 在途的 send 期间窗口被重新固定，剩余分段仍发往旧窗口', async () => {
  const { factory, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('start'))
  session.script.push('ok', 'hang', 'ok')
  const pending = runtime.send(textBubble('a'.repeat(9000)))
  await flush()
  // 第一段已发出，第二段在途
  assert.equal(session.sent.length, 2)
  session.emitMessage(directMessage(CONTACT, '/set-window-here'))
  session.release()
  assert.equal(await pending, true)
  const targets = session.sent.filter((sent) => textOf(sent) !== WINDOW_RECEIPT).map((sent) => sent.jid)
  assert.deepEqual(targets, [OWNER_JID, OWNER_JID, OWNER_JID])
  assert.equal(await runtime.send(textBubble('next')), true)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)
})

test('回执: 发送失败只记日志，窗口固定仍然生效，之后的输出发往新窗口', async () => {
  const { factory, logger, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('start'))
  session.script.push(new Error('rate limited'))
  session.emitMessage(directMessage(CONTACT, '/set-window-here'))
  await flush()
  assert.ok(logger.messages('warn').some((text) => text.includes('固定回执发送失败') && text.includes('rate limited')))
  assert.equal(await runtime.send(textBubble('after')), true)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)
})

test('回执: stop 时放弃在途的回执', async () => {
  const { factory, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('start'))
  session.script.push('hang')
  session.emitMessage(directMessage(CONTACT, '/set-window-here'))
  await flush()
  assert.equal(session.sent.length, 1)
  await runtime.stop()
  assert.equal(session.sent[0]!.signal.aborted, true)
})

test('回执: 断线期间发出的 /set-window-here 在重连后被处理，回执发到新的窗口', async () => {
  const { factory, clock, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  factory.sessions[0]!.emitMessage(selfMessage('start'))
  factory.sessions[0]!.emitClose(408, false)
  await flush()
  await clock.advance(1000)
  const session = factory.sessions[1]!
  session.emitOpen()
  // 断开之后到达的补投消息
  session.emitMessage(directMessage(CONTACT, '/set-window-here', { messageTimestamp: START_MS / 1000 + 1 }), true)
  assert.equal(session.sent.length, 1)
  assert.equal(textOf(session.sent[0]!), WINDOW_RECEIPT)
  assert.equal(await runtime.send(textBubble('after')), true)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)
})

// 无法解密的消息由 session 标记为 undecryptable 转交（messageStubType 为协议库的 CIPHERTEXT），没有正文。

test('无法解密: 第一条立即告警，之后 60 秒内不再告警；计入累计数，不进入 input', async () => {
  const { factory, inputs, logger, clock } = await connectedRuntime()
  const session = factory.sessions[0]!
  const lost = () => message({ remoteJid: OWNER_JID, fromMe: true }, undefined, { messageStubType: 2 })
  session.emitMessage(selfMessage('ok'))
  await flush()
  session.emitMessage(lost(), false, true)
  let warnings = logger.messages('warn').filter((text) => text.includes('无法解密'))
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0]!.includes('累计 1 条'))
  assert.ok(warnings[0]!.includes('DSH_IMI_WHATSAPP_CREDENTIALS'))
  assert.ok(warnings[0]!.includes('node dist/backends/whatsapp/login/login.js') && warnings[0]!.includes('扫码'))

  for (let i = 0; i < 100; i += 1) session.emitMessage(lost(), false, true)
  warnings = logger.messages('warn').filter((text) => text.includes('无法解密'))
  assert.equal(warnings.length, 1)
  assert.deepEqual(inputs, ['ok'])

  await clock.advance(UNDECRYPTABLE_WARN_INTERVAL_MS)
  session.emitMessage(lost(), false, true)
  warnings = logger.messages('warn').filter((text) => text.includes('无法解密'))
  assert.equal(warnings.length, 2)
  assert.ok(warnings[1]!.includes('累计 102 条'))
  assert.deepEqual(inputs, ['ok'])
})

test('无法解密: 时间戳早于断开时刻的补投占位消息同样计数；其它类型的占位消息不告警', async () => {
  const { factory, inputs, logger } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true, messageTimestamp: START_MS / 1000 - 3600 }, undefined, { messageStubType: 2 }), true, true)
  assert.equal(logger.messages('warn').filter((text) => text.includes('无法解密')).length, 1)
  // 普通的系统事件仍然静默忽略
  session.emitMessage(selfMessage('stub', { messageStubType: 32 }))
  assert.equal(logger.messages('warn').filter((text) => text.includes('无法解密')).length, 1)
  assert.deepEqual(inputs, [])
})

test('无法解密: 告警节流的边界是 60 秒，差 1 毫秒不再告警，满 60 秒才告警', async () => {
  const { factory, logger, clock } = await connectedRuntime()
  const session = factory.sessions[0]!
  const lost = () => session.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true }, undefined, { messageStubType: 2 }), false, true)
  const warnings = () => logger.messages('warn').filter((text) => text.includes('无法解密')).length
  lost()
  assert.equal(warnings(), 1)
  await clock.advance(UNDECRYPTABLE_WARN_INTERVAL_MS - 1)
  lost()
  assert.equal(warnings(), 1)
  await clock.advance(1)
  lost()
  assert.equal(warnings(), 2)
  assert.ok(logger.messages('warn').filter((text) => text.includes('无法解密')).at(-1)!.includes('累计 3 条'))
})

test('无法解密: 累计数在重连之后不清零', async () => {
  const { factory, logger, clock } = await connectedRuntime()
  const lost = (index: number) =>
    factory.sessions[index]!.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true }, undefined, { messageStubType: 2 }), false, true)
  lost(0)
  lost(0)
  factory.sessions[0]!.emitClose(515, false)
  await flush()
  factory.sessions[1]!.emitOpen()
  await clock.advance(UNDECRYPTABLE_WARN_INTERVAL_MS)
  lost(1)
  const warnings = logger.messages('warn').filter((text) => text.includes('无法解密'))
  assert.equal(warnings.length, 2)
  assert.ok(warnings[1]!.includes('累计 3 条'))
})

// 入站媒体（设计 §14.3–§14.5）：下载在到达序链上进行，input 收到的是气泡。

test('入站媒体: 自聊纯图用原始消息的 key 下载，整读成 image 部件；纯图也是有效输入并固定窗口', async () => {
  const { factory, bubbles, inputs, downloads, downloadCalls, runtime } = await connectedRuntime()
  downloads.set('IMG1', new Uint8Array([1, 2, 3, 4]))
  const raw = selfMedia('IMG1', imageMessage({ mimetype: 'image/png', url: 'https://mmg.whatsapp.net/v/t62.7118-24/x', mediaKey: 'key' }))
  factory.sessions[0]!.emitMessage(raw)
  await waitFor(() => inputs.length === 1)
  assert.deepEqual(bubbles[0], [{ type: 'image', data: new Uint8Array([1, 2, 3, 4]), mediaType: 'image/png' }])
  assert.equal(downloadCalls.length, 1)
  assert.equal(downloadCalls[0]!.message, raw)
  assert.equal(downloadCalls[0]!.signal.aborted, false)
  // 纯图固定了窗口
  assert.equal(await runtime.send(textBubble('ok')), true)
  assert.equal(factory.sessions[0]!.sent.at(-1)!.jid, OWNER_JID)
})

test('入站媒体: caption + 图 → [text, image]；以文档形式发送的图当图片并带 name；文件带 caption 的包装 → [text, file]', async () => {
  const { factory, bubbles, inputs, downloads } = await connectedRuntime()
  downloads.set('IMG1', new Uint8Array([1]))
  downloads.set('IMG2', new Uint8Array([2]))
  downloads.set('DOC1', new Uint8Array([3]))
  const session = factory.sessions[0]!
  session.emitMessage(selfMedia('IMG1', imageMessage({ caption: ' look at this ' })))
  session.emitMessage(selfMedia('IMG2', documentMessage({ mimetype: 'image/png', fileName: 'shot.png' })))
  session.emitMessage(selfMedia('DOC1', { documentWithCaptionMessage: { message: documentMessage({ mimetype: 'application/pdf', fileName: 'r.pdf', caption: 'the report' }) } }))
  await waitFor(() => inputs.length === 3)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: 'look at this' }, { type: 'image', data: new Uint8Array([1]), mediaType: 'image/jpeg' }])
  assert.deepEqual(bubbles[1], [{ type: 'image', data: new Uint8Array([2]), mediaType: 'image/png', name: 'shot.png' }])
  assert.deepEqual(bubbles[0]!.at(-1)!.type, 'image')
  assert.equal(bubbles[2]![0]!.type, 'text')
  assert.equal(bubbles[2]![1]!.type, 'file')
  assert.equal(inputs[2], 'the report\n[文件 r.pdf 未发送]')
})

test('入站媒体: 私聊文件以流交给 stage，input 在 stage 完成后才调用', async () => {
  const { factory, bubbles, inputs, downloads, downloadCalls, stageCalls } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const bytes = new Uint8Array([9, 8, 7, 6, 5])
  downloads.set('DOC1', bytes)
  const raw = message({ remoteJid: CONTACT, fromMe: false, id: 'DOC1' }, documentMessage({ mimetype: 'application/pdf', fileName: 'x.pdf' }))
  factory.sessions[0]!.emitMessage(raw)
  await waitFor(() => inputs.length === 1)
  assert.deepEqual(bubbles[0], [{ type: 'file', path: '/fake/inbound/1-x.pdf', name: 'x.pdf' }])
  assert.equal(stageCalls.length, 1)
  assert.equal(stageCalls[0]!.name, 'x.pdf')
  assert.ok(stageCalls[0]!.chunks.length >= 2, '流原样透传、不聚合')
  assert.deepEqual(Buffer.concat(stageCalls[0]!.chunks.map((chunk) => Buffer.from(chunk))), Buffer.from(bytes))
  // 下载目标就是整条原始消息（key 来自平台）
  assert.deepEqual(downloadCalls[0]!.message.key, { id: 'DOC1', remoteJid: CONTACT, fromMe: false })
  assert.equal(downloadCalls[0]!.message.message, raw.message)
})

test('入站媒体: 视频 / 语音 / 贴纸不下载，原位留一行占位；纯占位也算一次输入并固定窗口', async () => {
  const { factory, bubbles, inputs, downloadCalls, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMedia('V1', videoMessage('watch this')))
  session.emitMessage(selfMedia('V2', videoMessage()))
  session.emitMessage(selfMedia('A1', audioMessage()))
  await waitFor(() => inputs.length === 3)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: 'watch this\n[视频]' }])
  assert.deepEqual(bubbles[1], [{ type: 'text', text: '[视频]' }])
  assert.deepEqual(bubbles[2], [{ type: 'text', text: '[语音]' }])
  assert.equal(downloadCalls.length, 0)
  // 纯视频 / 纯语音也是有效输入：第一条就固定了窗口
  assert.equal(await runtime.send(textBubble('ok')), true)
  assert.equal(session.sent.at(-1)!.jid, OWNER_JID)
  // 投票 / 模板 / 按钮：整条忽略
  session.emitMessage(selfMedia('S1', stickerMessage()))
  session.emitMessage(selfMessage('', { message: { pollCreationMessage: { name: 'lunch?' } } }))
  session.emitMessage(selfMessage('', { message: { templateMessage: { hydratedTemplate: {} } } }))
  session.emitMessage(selfMessage('', { message: { buttonsMessage: { contentText: 'pick one' } } }))
  await flush()
  assert.deepEqual(bubbles[3], [{ type: 'text', text: '[贴纸]' }])
  assert.equal(inputs.length, 4)
})

test('入站媒体: 图片下载失败 → 占位并与相邻文字合并，原因只进日志；纯图失败仍调 input、仍固定窗口', async () => {
  const { factory, bubbles, logger, downloads, runtime } = await connectedRuntime()
  downloads.set('IMG1', Object.assign(new Error('Media MAC mismatch'), { statusCode: 400 }))
  downloads.set('IMG2', new Error('HTTP 404'))
  const session = factory.sessions[0]!
  session.emitMessage(selfMedia('IMG1', imageMessage({ caption: '看这个' })))
  session.emitMessage(selfMedia('IMG2', imageMessage()))
  await waitFor(() => bubbles.length === 2)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: '看这个\n[图片: 平台不支持下载]' }])
  assert.deepEqual(bubbles[1], [{ type: 'text', text: '[图片: 平台不支持下载]' }])
  const warnings = logger.messages('warn').filter((text) => text.includes('入站图片下载失败'))
  assert.equal(warnings.length, 2)
  assert.ok(warnings[0]!.includes('Media MAC mismatch') && warnings[1]!.includes('HTTP 404'))
  assert.equal(warnings.some((text) => text.includes('看这个')), false)
  assert.equal(await runtime.send(textBubble('ok')), true)
  assert.equal(session.sent.at(-1)!.jid, OWNER_JID)
})

test('入站媒体: 文件下载失败或 stage reject → 占位 [文件 <name>: 平台不支持下载]', async () => {
  const failing = await connectedRuntime()
  failing.downloads.set('DOC1', new Error('media expired'))
  failing.factory.sessions[0]!.emitMessage(selfMedia('DOC1', documentMessage({ mimetype: 'application/pdf', fileName: 'a.pdf' })))
  await waitFor(() => failing.bubbles.length === 1)
  assert.deepEqual(failing.bubbles[0], [{ type: 'text', text: '[文件 a.pdf: 平台不支持下载]' }])
  assert.ok(failing.logger.messages('warn').some((text) => text.includes('入站文件 a.pdf下载失败') && text.includes('media expired')))

  const { factory, bubbles, logger } = await connectedRuntime({ stage: async () => { throw new Error('disk full') } })
  factory.sessions[0]!.emitMessage(selfMedia('DOC2', documentMessage({ mimetype: 'text/plain', fileName: 'b.txt' })))
  await waitFor(() => bubbles.length === 1)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: '[文件 b.txt: 平台不支持下载]' }])
  assert.ok(logger.messages('warn').some((text) => text.includes('disk full')))
})

test('入站媒体: 入站图片超过 50 MiB 时中止流、留 [图片: 超过 50 MB]', async () => {
  const { factory, bubbles, downloads, logger } = await connectedRuntime()
  downloads.set('IMG1', new Uint8Array(INBOUND_IMAGE_MAX_BYTES + 1))
  factory.sessions[0]!.emitMessage(selfMedia('IMG1', imageMessage()))
  await waitFor(() => bubbles.length === 1)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: '[图片: 超过 50 MB]' }])
  assert.equal(logger.messages('warn').length, 0)
})

test('入站媒体: 下载挂起超过 downloadTimeoutMs → 占位，signal 已中止，warn 含原因', async () => {
  const { factory, bubbles, downloads, downloadCalls, logger } = await connectedRuntime({ downloadTimeoutMs: 20 })
  downloads.set('IMG1', 'hang')
  factory.sessions[0]!.emitMessage(selfMedia('IMG1', imageMessage({ caption: 'slow' })))
  await waitFor(() => bubbles.length === 1, 4000)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: 'slow\n[图片: 平台不支持下载]' }])
  assert.equal(downloadCalls[0]!.signal.aborted, true)
  assert.ok(logger.messages('warn').some((text) => text.includes('入站图片下载失败')))
})

test('引用带图: 引用一张图 → quote 气泡是 [image]，下载 key 由 stanzaId / participant 拼出，排在正文媒体之后', async () => {
  const { factory, quoteBubbles, bubbles, downloads, downloadCalls } = await connectedRuntime()
  downloads.set('IMG-BODY', new Uint8Array([1]))
  downloads.set('Q-STANZA', new Uint8Array([2, 2]))
  const quotedMessage = imageMessage({ mimetype: 'image/webp', url: 'https://mmg.whatsapp.net/q' })
  const raw = selfMedia('IMG-BODY', {
    imageMessage: { caption: 'and this?', mimetype: 'image/jpeg', contextInfo: { stanzaId: 'Q-STANZA', participant: CONTACT, quotedMessage } },
  })
  factory.sessions[0]!.emitMessage(raw)
  await waitFor(() => quoteBubbles.length === 1)
  assert.deepEqual(bubbles[0], [{ type: 'text', text: 'and this?' }, { type: 'image', data: new Uint8Array([1]), mediaType: 'image/jpeg' }])
  assert.deepEqual(quoteBubbles[0], [{ type: 'image', data: new Uint8Array([2, 2]), mediaType: 'image/webp' }])
  assert.equal(downloadCalls.length, 2)
  assert.equal(downloadCalls[0]!.message, raw)
  assert.deepEqual(downloadCalls[1]!.message, {
    key: { remoteJid: OWNER_JID, id: 'Q-STANZA', participant: CONTACT, fromMe: false },
    message: quotedMessage,
  })
})

test('引用带图: 引用「caption + 文件」→ quote 是 [text, file]；引用自己发的消息时 fromMe 为 true；引用视频 → > [视频]', async () => {
  const { factory, quoteBubbles, downloads, downloadCalls, stageCalls } = await connectedRuntime()
  downloads.set('Q-DOC', new Uint8Array([7, 7]))
  const session = factory.sessions[0]!
  session.emitMessage(
    selfMedia('T1', {
      extendedTextMessage: { text: 'see attached', contextInfo: { stanzaId: 'Q-DOC', participant: OWNER_JID, quotedMessage: documentMessage({ mimetype: 'application/pdf', fileName: 'q.pdf', caption: 'the report' }) } },
    }),
  )
  await waitFor(() => quoteBubbles.length === 1)
  assert.deepEqual(quoteBubbles[0], [{ type: 'text', text: 'the report' }, { type: 'file', path: '/fake/inbound/1-q.pdf', name: 'q.pdf' }])
  assert.deepEqual(downloadCalls[0]!.message.key, { remoteJid: OWNER_JID, id: 'Q-DOC', participant: OWNER_JID, fromMe: true })
  assert.equal(stageCalls.length, 1)
  session.emitMessage(selfMedia('T2', { extendedTextMessage: { text: 'lol', contextInfo: { stanzaId: 'Q-VID', participant: CONTACT, quotedMessage: videoMessage() } } }))
  await waitFor(() => quoteBubbles.length === 2)
  assert.deepEqual(quoteBubbles[1], [{ type: 'text', text: '[视频]' }])
  assert.equal(downloadCalls.length, 1)
})

test('引用带图: 引用的图下载失败 → quote 里留占位；没有 stanzaId 的引用媒体无法下载 → 占位且不调 downloadMedia', async () => {
  const { factory, quoteBubbles, downloads, downloadCalls, logger } = await connectedRuntime()
  downloads.set('Q-BAD', new Error('HTTP 410'))
  const session = factory.sessions[0]!
  session.emitMessage(selfMedia('T1', { extendedTextMessage: { text: 'what is this', contextInfo: { stanzaId: 'Q-BAD', participant: CONTACT, quotedMessage: imageMessage() } } }))
  session.emitMessage(selfMedia('T2', { extendedTextMessage: { text: 'no id', contextInfo: { participant: CONTACT, quotedMessage: documentMessage({ mimetype: 'application/pdf', fileName: 'n.pdf' }) } } }))
  await waitFor(() => quoteBubbles.length === 2)
  assert.deepEqual(quoteBubbles[0], [{ type: 'text', text: '[图片: 平台不支持下载]' }])
  assert.deepEqual(quoteBubbles[1], [{ type: 'text', text: '[文件 n.pdf: 平台不支持下载]' }])
  assert.equal(downloadCalls.length, 1)
  assert.ok(logger.messages('warn').some((text) => text.includes('no stanzaId')))
})

test('入站媒体: 异步下载仍按到达序调用 input——带文件的第一条推迟时，后面的纯文本等它', async () => {
  const { factory, bubbles, inputs, downloads } = await connectedRuntime()
  let release!: (bytes: Uint8Array) => void
  downloads.set('DOC1', new Promise<Uint8Array>((resolve) => { release = resolve }))
  const session = factory.sessions[0]!
  session.emitMessage(selfMedia('DOC1', documentMessage({ mimetype: 'application/pdf', fileName: 'slow.pdf' })))
  await flush()
  session.emitMessage(selfMessage('second'))
  await flush()
  assert.deepEqual(inputs, [])
  release(new Uint8Array([1]))
  await waitFor(() => inputs.length === 2)
  assert.equal(bubbles[0]![0]!.type, 'file')
  assert.deepEqual(bubbles[1], [{ type: 'text', text: 'second' }])
})

test('入站媒体: 被忽略的消息不下载、不 stage——非白名单、其它窗口、命令截获', async () => {
  const { factory, inputs, downloads, downloadCalls, stageCalls, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  for (const id of ['X1', 'X2', 'X3', 'X4']) downloads.set(id, new Uint8Array([1]))
  const session = factory.sessions[0]!
  // 窗口固定在自聊
  session.emitMessage(selfMessage('pin'))
  await flush()
  assert.deepEqual(inputs, ['pin'])
  // 非白名单的私聊：拒绝
  session.emitMessage(message({ remoteJid: STRANGER, fromMe: false, id: 'X1' }, imageMessage()))
  // 其它窗口里的图片：静默忽略
  session.emitMessage(message({ remoteJid: CONTACT, fromMe: false, id: 'X3' }, imageMessage()))
  // 带图的命令：截获，不下载
  session.emitMessage(selfMedia('X4', imageMessage({ caption: '/set-window-here' })))
  await flush()
  assert.deepEqual(inputs, ['pin'])
  assert.deepEqual(downloadCalls, [])
  assert.deepEqual(stageCalls, [])
  // 带图的命令照常截获：回执发到自聊，不调 input；窗口不变
  assert.equal(textOf(session.sent.at(-1)!), WINDOW_RECEIPT)
  assert.equal(session.sent.at(-1)!.jid, OWNER_JID)
  assert.equal(await runtime.send(textBubble('ok')), true)
  assert.equal(session.sent.at(-1)!.jid, OWNER_JID)
})

test('入站媒体: 下载进行中，另一聊天里的 /set-window-here 照常同步截获', async () => {
  const { factory, inputs, downloads, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  let release!: (bytes: Uint8Array) => void
  downloads.set('IMG1', new Promise<Uint8Array>((resolve) => { release = resolve }))
  const session = factory.sessions[0]!
  session.emitMessage(selfMedia('IMG1', imageMessage()))
  await flush()
  session.emitMessage(directMessage(CONTACT, '/set-window-here'))
  assert.equal(textOf(session.sent.at(-1)!), WINDOW_RECEIPT)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)
  assert.equal(await runtime.send(textBubble('to contact')), true)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)
  release(new Uint8Array([1]))
  await waitFor(() => inputs.length === 1)
})

test('入站媒体: 下载中连接断开而下载失败 → 占位，该消息仍进 input；stop 时在途下载被中止、不再 input、不记 warn', async () => {
  const { factory, bubbles, downloads, downloadCalls, runtime, logger } = await connectedRuntime()
  downloads.set('IMG1', 'hang')
  factory.sessions[0]!.emitMessage(selfMedia('IMG1', imageMessage()))
  await flush()
  await runtime.stop()
  assert.equal(downloadCalls[0]!.signal.aborted, true)
  await flush()
  assert.deepEqual(bubbles, [])
  assert.equal(logger.messages('warn').some((text) => text.includes('下载失败')), false)

  const live = await connectedRuntime()
  let fail!: (error: Error) => void
  live.downloads.set('IMG2', new Promise<Error>((_resolve, reject) => { fail = reject }))
  live.factory.sessions[0]!.emitMessage(selfMedia('IMG2', imageMessage()))
  await flush()
  live.factory.sessions[0]!.emitClose(408, false)
  fail(new Error('whatsapp session closed'))
  await waitFor(() => live.bubbles.length === 1)
  assert.deepEqual(live.bubbles[0], [{ type: 'text', text: '[图片: 平台不支持下载]' }])
})
