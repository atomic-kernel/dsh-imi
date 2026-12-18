import assert from 'node:assert/strict'
import test from 'node:test'
import { segmentText } from '../../shared/src/segment.js'
import { createRuntime, TEXT_MAX } from '../src/runtime.js'
import { connectedRuntime, createFakeSessionFactory, createLogger, flush, OWNER_JID, selfMessage, testAuth, testConfig } from './helpers.js'

// 对应 backends/README.md §6 的「发送」「send 不调用 input」。

test('发送: 两条逻辑消息按调用顺序发出；长消息无损分段，每段不超过 4000', async () => {
  const { factory, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  const long = `${'x'.repeat(4000)}\n${'y'.repeat(4000)}😀${'z'.repeat(1500)}`
  assert.equal(await runtime.send(long), true)
  const chunks = session.sent.map((sent) => sent.text)
  assert.equal(chunks.join(''), long)
  assert.ok(chunks.length >= 3)
  assert.equal(chunks.length, segmentText(long, TEXT_MAX).length)
  assert.ok(chunks.every((chunk) => chunk.length <= TEXT_MAX))
  assert.ok(session.sent.every((sent) => sent.jid === OWNER_JID))
  // 每段的 messageId 由本 backend 生成，用来抑制回显
  assert.ok(session.sent.every((sent) => /^[0-9A-F]{20}$/.test(sent.messageId)))
  assert.equal(new Set(session.sent.map((sent) => sent.messageId)).size, session.sent.length)

  assert.equal(await runtime.send('second'), true)
  assert.equal(session.sent.at(-1)!.text, 'second')
})

test('发送: 没有输出点、未 start、未连接、已 stop 时返回 false', async () => {
  // 未 start
  const factory = createFakeSessionFactory()
  const idle = createRuntime({ config: testConfig(), auth: testAuth(), logger: createLogger(), input: () => undefined, openSession: factory.openSession })
  assert.equal(await idle.send('x'), false)

  const { factory: live, runtime } = await connectedRuntime()
  // 还没有输出点
  assert.equal(await runtime.send('x'), false)
  live.sessions[0]!.emitMessage(selfMessage('go'))
  assert.equal(await runtime.send('ok'), true)
  // 未连接（重连期间）
  live.sessions[0]!.emitClose(408, false)
  await flush()
  assert.equal(await runtime.send('x'), false)
  // 已 stop
  await runtime.stop()
  assert.equal(await runtime.send('x'), false)
  assert.equal(live.sessions[0]!.sent.length, 1)
})

test('发送: 参数不是字符串返回 false；空字符串返回 true 且不调用平台', async () => {
  const { factory, runtime } = await connectedRuntime()
  factory.sessions[0]!.emitMessage(selfMessage('go'))
  assert.equal(await runtime.send(42 as unknown as string), false)
  assert.equal(await runtime.send(null as unknown as string), false)
  assert.equal(await runtime.send(''), true)
  assert.equal(factory.sessions[0]!.sent.length, 0)
})

test('发送: 平台返回错误时返回 false、不抛出，后面的分段不再发', async () => {
  const { factory, logger, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  session.script.push('ok', new Error('forbidden by server'))
  assert.equal(await runtime.send('a'.repeat(9000)), false)
  assert.equal(session.sent.length, 2)
  assert.ok(logger.messages('warn').some((text) => text.includes('发送失败') && text.includes('forbidden by server')))
  // 失败不影响之后的发送
  assert.equal(await runtime.send('retry by core'), true)
})

test('发送: 平台一直不响应时，到达截止时间返回 false 并中止在途请求', async () => {
  // 真实计时，截止时间设得很短。
  const factory = createFakeSessionFactory()
  const logger = createLogger()
  const runtime = createRuntime({ config: testConfig(), auth: testAuth(), logger, input: () => undefined, openSession: factory.openSession, sendDeadlineMs: 20 })
  await runtime.start()
  factory.sessions[0]!.emitOpen()
  factory.sessions[0]!.emitMessage(selfMessage('go'))
  factory.sessions[0]!.script.push('hang')
  assert.equal(await runtime.send('x'), false)
  assert.equal(factory.sessions[0]!.sent[0]!.signal.aborted, true)
  assert.ok(logger.messages('warn').some((text) => text.includes('发送失败')))
  assert.equal(await runtime.send('after'), true)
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
    openSession: factory.openSession,
  })
  await runtime.start()
  factory.sessions[0]!.emitOpen()
  factory.sessions[0]!.emitMessage(selfMessage('go'))
  inSend = true
  assert.deepEqual(await Promise.all([runtime.send('a'), runtime.send('b')]), [true, true])
  inSend = false
  assert.equal(calledDuringSend, false)
  await runtime.stop()
})

test('发送: 日志里不出现消息正文', async () => {
  const { factory, logger, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('SECRET-INPUT-BODY'))
  session.script.push(new Error('SECRET-ERROR'))
  await runtime.send('SECRET-OUTPUT-BODY')
  const text = logger.messages().join('\n')
  assert.equal(text.includes('SECRET-INPUT-BODY'), false)
  assert.equal(text.includes('SECRET-OUTPUT-BODY'), false)
})
