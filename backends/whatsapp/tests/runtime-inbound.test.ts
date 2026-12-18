import assert from 'node:assert/strict'
import test from 'node:test'
import { createRuntime, UNDECRYPTABLE_WARN_INTERVAL_MS, WINDOW_RECEIPT } from '../src/runtime.js'
import {
  connectedRuntime,
  CONTACT,
  createClock,
  createFakeSessionFactory,
  createLogger,
  directMessage,
  flush,
  GROUP,
  groupMessage,
  message,
  OWNER_JID,
  OWNER_LID,
  selfMessage,
  START_MS,
  STRANGER,
  testAuth,
  testConfig,
} from './helpers.js'

// 对应 backends/README.md §6 的「入站过滤」「引用拼装」「窗口固定」「回执」。
// 窗口固定之后，其它聊天的消息会被忽略，所以需要在多个聊天里收消息的用例各用一个 runtime。

test('入站过滤: 自聊的消息进入核心；lid 形态和备用地址两种识别方式各自生效', async () => {
  const plain = await connectedRuntime()
  plain.factory.sessions[0]!.emitMessage(selfMessage('hello'))
  assert.deepEqual(plain.inputs, ['hello'])

  const lid = await connectedRuntime()
  lid.factory.sessions[0]!.emitMessage(message({ remoteJid: OWNER_LID, fromMe: true }, { conversation: 'via lid' }))
  assert.deepEqual(lid.inputs, ['via lid'])

  const alt = await connectedRuntime()
  alt.factory.sessions[0]!.emitMessage(message({ remoteJid: '999999999@s.whatsapp.net', remoteJidAlt: OWNER_JID, fromMe: true }, { conversation: 'via alt' }))
  assert.deepEqual(alt.inputs, ['via alt'])
})

test('入站过滤: 名单里的联系人可以私聊；不在名单里的私聊不进入，同一个发送者只记一次日志', async () => {
  const { factory, inputs, logger } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(directMessage(CONTACT, 'hi'))
  assert.deepEqual(inputs, ['hi'])
  session.emitMessage(directMessage(STRANGER, 'first'))
  session.emitMessage(directMessage(STRANGER, 'second'))
  session.emitMessage(directMessage(STRANGER, 'third'))
  assert.deepEqual(inputs, ['hi'])
  const warnings = logger.messages('warn').filter((text) => text.includes('allowedUsers'))
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0]!.includes(STRANGER))
})

test('入站过滤: allowedUsers 为空时，不是所有者的私聊和群聊 @ 都不进入核心，所有者的私聊和群聊 @ 都会进入', async () => {
  const others = await connectedRuntime()
  others.factory.sessions[0]!.emitMessage(directMessage(CONTACT, 'dm'))
  others.factory.sessions[0]!.emitMessage(groupMessage(CONTACT, '@8613800138000 group'))
  assert.deepEqual(others.inputs, [])

  const self = await connectedRuntime()
  self.factory.sessions[0]!.emitMessage(selfMessage('self chat'))
  assert.deepEqual(self.inputs, ['self chat'])

  const ownGroup = await connectedRuntime()
  ownGroup.factory.sessions[0]!.emitMessage(groupMessage(OWNER_JID, '@8613800138000 from my phone', { fromMe: true }))
  assert.deepEqual(ownGroup.inputs, ['from my phone'])
})

test('入站过滤: 所有者在手机上发给别人的消息不是输入', async () => {
  const { factory, inputs } = await connectedRuntime({ allowedUsers: [CONTACT] })
  factory.sessions[0]!.emitMessage(message({ remoteJid: CONTACT, fromMe: true }, { conversation: 'to a friend' }))
  assert.deepEqual(inputs, [])
})

test('入站过滤: 群里必须真正 @ 登录账号；只引用登录账号的消息不算', async () => {
  const { factory, inputs } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(groupMessage(CONTACT, 'no mention', { mention: false }))
  session.emitMessage(groupMessage(CONTACT, 'reply only', { mention: false, quoted: 'bot said' }))
  assert.deepEqual(inputs, [])
  session.emitMessage(groupMessage(CONTACT, '@8613800138000 real mention'))
  assert.deepEqual(inputs, ['real mention'])
})

test('入站过滤: 系统事件、广播和频道、没有正文的消息都不进入核心', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('stub', { messageStubType: 32 }))
  session.emitMessage(message({ remoteJid: 'status@broadcast', fromMe: false }, { conversation: 'status' }))
  session.emitMessage(message({ remoteJid: '123@newsletter', fromMe: false }, { conversation: 'news' }))
  session.emitMessage(selfMessage('', { message: { imageMessage: {} } }))
  session.emitMessage(selfMessage('', { message: { stickerMessage: {} } }))
  session.emitMessage(selfMessage('', { message: { reactionMessage: { text: '👍' } } }))
  session.emitMessage(selfMessage('', { message: { protocolMessage: { type: 1 } } }))
  session.emitMessage(selfMessage('   '))
  assert.deepEqual(inputs, [])
  // stub 类型为 0 的消息不是系统事件
  session.emitMessage(selfMessage('real', { messageStubType: 0 }))
  assert.deepEqual(inputs, ['real'])
})

test('入站过滤: 本 backend 自己发出的消息回显时不被当成输入', async () => {
  const { factory, inputs, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  assert.equal(await runtime.send('reply'), true)
  const sent = session.sent[0]!
  // 请求时使用的 id 与平台返回的 id 两种回显都被丢弃
  session.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true, id: sent.messageId }, { conversation: 'reply' }))
  session.emitMessage(message({ remoteJid: OWNER_JID, fromMe: true, id: `SERVER-${sent.messageId}` }, { conversation: 'reply' }))
  assert.deepEqual(inputs, ['go'])
})

test('入站过滤: 带附件的消息只取说明文字；五种类包装都能解出正文', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('', { message: { imageMessage: { caption: 'look at this' } } }))
  session.emitMessage(selfMessage('', { message: { documentWithCaptionMessage: { message: { documentMessage: { caption: 'the report' } } } } }))
  for (const key of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']) {
    session.emitMessage(selfMessage('', { message: { [key]: { message: { conversation: `in ${key}` } } } }))
  }
  assert.deepEqual(inputs, ['look at this', 'the report', 'in ephemeralMessage', 'in viewOnceMessage', 'in viewOnceMessageV2', 'in viewOnceMessageV2Extension'])
})

test('入站过滤: 群里只 @ 登录账号、没有其它文字时不调用 input', async () => {
  const { factory, inputs } = await connectedRuntime({ allowedUsers: [CONTACT] })
  factory.sessions[0]!.emitMessage(groupMessage(CONTACT, '@8613800138000'))
  assert.deepEqual(inputs, [])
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
    input: (text) => {
      received.push(text)
      if (text === 'throw') throw new Error('core down')
      if (text === 'reject') return Promise.reject(new Error('core rejected'))
      return undefined
    },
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

test('引用拼装: 引用块以 > 开头、放在正文前；引用里的 @ 保留', async () => {
  const { factory, inputs } = await connectedRuntime()
  const quoted = { quotedMessage: { conversation: 'first\nsecond' } }
  factory.sessions[0]!.emitMessage(selfMessage('', { message: { extendedTextMessage: { text: 'what about this?', contextInfo: quoted } } }))
  assert.deepEqual(inputs, ['> first\n> second\nwhat about this?'])
})

test('引用拼装: 群里先剔除 @ 再拼引用', async () => {
  const { factory, inputs } = await connectedRuntime({ allowedUsers: [CONTACT] })
  factory.sessions[0]!.emitMessage(groupMessage(CONTACT, '@8613800138000 explain', { quoted: '@8613800138000 earlier @15551234567' }))
  assert.deepEqual(inputs, ['> @8613800138000 earlier @15551234567\nexplain'])
})

test('窗口固定: 首条有效消息自动固定窗口，不发回执；之后其它聊天的消息被静默忽略', async () => {
  const { factory, inputs, logger, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  assert.equal(await runtime.send('too early'), false)

  session.emitMessage(directMessage(CONTACT, 'first'))
  assert.deepEqual(inputs, ['first'])
  assert.equal(session.sent.length, 0)
  assert.equal(await runtime.send('answer'), true)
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
  assert.equal(await runtime.send('to self'), true)
  assert.equal(session.sent.at(-1)!.jid, OWNER_JID)

  session.emitMessage(directMessage(CONTACT, '  /set-window-here \n'))
  assert.deepEqual(inputs, ['start'])
  assert.equal(session.sent.at(-1)!.text, WINDOW_RECEIPT)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)
  assert.equal(await runtime.send('to contact'), true)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)

  // 同一个窗口重复执行也发回执
  const receipts = session.sent.filter((sent) => sent.text === WINDOW_RECEIPT).length
  session.emitMessage(directMessage(CONTACT, '/set-window-here'))
  assert.equal(session.sent.filter((sent) => sent.text === WINDOW_RECEIPT).length, receipts + 1)
  // 群里带 @ 的命令也算，回执发到群里
  session.emitMessage(groupMessage(CONTACT, '@8613800138000 /set-window-here'))
  assert.equal(session.sent.at(-1)!.text, WINDOW_RECEIPT)
  assert.equal(session.sent.at(-1)!.jid, GROUP)
  assert.equal(await runtime.send('to group'), true)
  assert.equal(session.sent.at(-1)!.jid, GROUP)
})

test('窗口固定: 带参数、多行的 /set-window-here 不是命令；引用回复时的命令也算', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('/set-window-here now'))
  session.emitMessage(selfMessage('/set-window-here\nsecond line'))
  session.emitMessage(selfMessage('> /set-window-here'))
  assert.deepEqual(inputs, ['/set-window-here now', '/set-window-here\nsecond line', '> /set-window-here'])
  assert.equal(session.sent.length, 0)
  session.emitMessage(selfMessage('', { message: { extendedTextMessage: { text: '/set-window-here', contextInfo: { quotedMessage: { conversation: 'pin here' } } } } }))
  assert.equal(inputs.length, 3)
  assert.equal(session.sent.length, 1)
  assert.equal(session.sent[0]!.text, WINDOW_RECEIPT)
})

test('窗口固定: 同一条 /set-window-here 被重复投递时只发一次回执', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  const command = selfMessage('/set-window-here')
  session.emitMessage(command)
  session.emitMessage(command)
  session.emitMessage(command, true)
  assert.deepEqual(inputs, [])
  assert.equal(session.sent.filter((sent) => sent.text === WINDOW_RECEIPT).length, 1)
})

test('窗口固定: 不在名单里的发送者发的命令被忽略', async () => {
  const { factory, inputs, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('start'))
  session.emitMessage(directMessage(STRANGER, '/set-window-here'))
  session.emitMessage(groupMessage(STRANGER, '@8613800138000 /set-window-here'))
  assert.deepEqual(inputs, ['start'])
  assert.equal(await runtime.send('x'), true)
  assert.equal(session.sent.at(-1)!.jid, OWNER_JID)
})

test('窗口固定: 在途的 send 期间窗口被重新固定，剩余分段仍发往旧窗口', async () => {
  const { factory, runtime } = await connectedRuntime({ allowedUsers: [CONTACT] })
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('start'))
  session.script.push('ok', 'hang', 'ok')
  const pending = runtime.send('a'.repeat(9000))
  await flush()
  // 第一段已发出，第二段在途
  assert.equal(session.sent.length, 2)
  session.emitMessage(directMessage(CONTACT, '/set-window-here'))
  session.release()
  assert.equal(await pending, true)
  const targets = session.sent.filter((sent) => sent.text !== WINDOW_RECEIPT).map((sent) => sent.jid)
  assert.deepEqual(targets, [OWNER_JID, OWNER_JID, OWNER_JID])
  assert.equal(await runtime.send('next'), true)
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
  assert.equal(await runtime.send('after'), true)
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
  assert.equal(session.sent[0]!.text, WINDOW_RECEIPT)
  assert.equal(await runtime.send('after'), true)
  assert.equal(session.sent.at(-1)!.jid, CONTACT)
})

// 无法解密的消息由 session 标记为 undecryptable 转交（messageStubType 为协议库的 CIPHERTEXT），没有正文。

test('无法解密: 第一条立即告警，之后 60 秒内不再告警；计入累计数，不进入 input', async () => {
  const { factory, inputs, logger, clock } = await connectedRuntime()
  const session = factory.sessions[0]!
  const lost = () => message({ remoteJid: OWNER_JID, fromMe: true }, undefined, { messageStubType: 2 })
  session.emitMessage(selfMessage('ok'))
  session.emitMessage(lost(), false, true)
  let warnings = logger.messages('warn').filter((text) => text.includes('无法解密'))
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0]!.includes('累计 1 条'))
  assert.ok(warnings[0]!.includes('DSH_IMI_WHATSAPP_CREDENTIALS'))
  assert.ok(warnings[0]!.includes('node backends/whatsapp/login/login.js') && warnings[0]!.includes('扫码'))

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
