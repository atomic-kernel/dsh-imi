import assert from 'node:assert/strict'
import test from 'node:test'
import { bubbleToText, textBubble } from '../../shared/src/bubble.js'
import type { BaileysModule } from '../src/session.js'
import { restoreAuth } from '../src/session.js'
import { APPEND_SKEW_MS, createRuntime, RECONNECT_MAX_MS } from '../src/runtime.js'
import {
  connectedRuntime,
  CONTACT,
  createClock,
  createFakeSessionFactory,
  createLogger,
  directMessage,
  fakeBufferJSON,
  fakeStage,
  flush,
  selfMessage,
  START_MS,
  testAuth,
  testConfig,
} from './helpers.js'

// 对应 backends/README.md §6 的「stop」，以及设计 §3.1 的连接结局和 §3.2 的补投消息。

test('生命周期: start 在建立连接后立即返回，不等上线；上线之前不收不发', async () => {
  const factory = createFakeSessionFactory()
  const clock = createClock()
  const logger = createLogger()
  const inputs: string[] = []
  const runtime = createRuntime({
    config: testConfig(),
    auth: testAuth(),
    logger,
    input: (bubble) => {
      inputs.push(bubbleToText(bubble))
    },
    stage: fakeStage().stage,
    openSession: factory.openSession,
    now: clock.now,
    sleep: clock.sleep,
  })
  await runtime.start()
  assert.equal(factory.calls.length, 1)
  assert.equal(await runtime.send(textBubble('x')), false)
  factory.sessions[0]!.emitMessage(selfMessage('too early'))
  assert.deepEqual(inputs, [])
  assert.ok(logger.messages('info').some((text) => text.includes('已开始，等待连接')))
  await runtime.stop()
})

test('生命周期: 上线后记一条脱敏的日志', async () => {
  const { logger } = await connectedRuntime()
  const line = logger.messages('info').find((text) => text.includes('已连接'))
  assert.ok(line !== undefined)
  assert.equal(line.includes('8613800138000'), false)
  assert.ok(line.includes('••••'))
})

test('生命周期: 515 立即重连；408 按 1、2、4 秒退避，上限 30 秒；上线后退避归零', async () => {
  const { factory, clock, logger } = await connectedRuntime()
  assert.equal(factory.calls.length, 1)

  factory.sessions[0]!.emitClose(515, false)
  await flush()
  assert.equal(factory.calls.length, 2)
  assert.equal(clock.pending(), 0)

  factory.sessions[1]!.emitClose(408, false)
  await flush()
  assert.equal(factory.calls.length, 2)
  assert.equal(clock.pending(), 1)
  await clock.advance(999)
  assert.equal(factory.calls.length, 2)
  await clock.advance(1)
  assert.equal(factory.calls.length, 3)
  factory.sessions[2]!.emitClose(undefined as unknown as number, false)
  await flush()
  await clock.advance(1999)
  assert.equal(factory.calls.length, 3)
  await clock.advance(1)
  assert.equal(factory.calls.length, 4)
  factory.sessions[3]!.emitClose(503, false)
  await flush()
  await clock.advance(3999)
  assert.equal(factory.calls.length, 4)
  await clock.advance(1)
  assert.equal(factory.calls.length, 5)
  assert.ok(logger.messages('warn').filter((text) => text.includes('后重连')).length >= 3)

  // 一直失败：延迟不超过 30 秒
  for (let i = 0; i < 6; i += 1) {
    factory.sessions[factory.sessions.length - 1]!.emitClose(408, false)
    await flush()
    await clock.advance(RECONNECT_MAX_MS)
  }
  factory.sessions[factory.sessions.length - 1]!.emitClose(408, false)
  await flush()
  await clock.advance(RECONNECT_MAX_MS - 1)
  const before = factory.calls.length
  await clock.advance(1)
  assert.equal(factory.calls.length, before + 1)

  // 上线之后重新从 1 秒开始
  factory.sessions[factory.sessions.length - 1]!.emitOpen()
  factory.sessions[factory.sessions.length - 1]!.emitClose(408, false)
  await flush()
  await clock.advance(1000)
  assert.equal(factory.calls.length, before + 2)
})

test('生命周期: 平台连续要求立即重连（515）时最多重连 3 次，之后停止并记 warn', async () => {
  const { factory, clock, logger, runtime } = await connectedRuntime()
  for (let i = 0; i < 3; i += 1) {
    factory.sessions[i]!.emitClose(515, false)
    await flush()
    assert.equal(factory.calls.length, i + 2)
    assert.equal(clock.pending(), 0)
  }
  assert.equal(logger.messages('warn').filter((text) => text.includes('立即重连')).length, 3)
  factory.sessions[3]!.emitClose(515, false)
  await flush()
  await clock.advance(120_000)
  assert.equal(factory.calls.length, 4)
  assert.ok(logger.messages('warn').some((text) => text.includes('已停止重连') && text.includes('515')))
  assert.equal(await runtime.send(textBubble('x')), false)
})

test('生命周期: 中间成功连上之后，515 的次数重新计算', async () => {
  const { factory } = await connectedRuntime()
  for (let i = 0; i < 3; i += 1) {
    factory.sessions[factory.sessions.length - 1]!.emitClose(515, false)
    await flush()
    factory.sessions[factory.sessions.length - 1]!.emitOpen()
  }
  factory.sessions[3]!.emitClose(515, false)
  await flush()
  assert.equal(factory.calls.length, 5)
})

test('生命周期: 401、403、411、419、440 之后不再重连，日志给出处理办法', async () => {
  for (const [code, hint] of [
    [401, '登录已失效'],
    [403, '升级 @whiskeysockets/baileys'],
    [411, '升级 @whiskeysockets/baileys'],
    [419, '升级 @whiskeysockets/baileys'],
    [440, '另一个进程'],
  ] as const) {
    const { factory, clock, logger, runtime } = await connectedRuntime()
    factory.sessions[0]!.emitClose(code, false)
    await flush()
    await clock.advance(120_000)
    assert.equal(factory.calls.length, 1, String(code))
    const warning = logger.messages('warn').find((text) => text.includes(hint))
    assert.ok(warning !== undefined, `${code}: ${hint}`)
    assert.ok(warning.includes(String(code)))
    assert.equal(await runtime.send(textBubble('x')), false)
  }
  const { factory, logger } = await connectedRuntime()
  factory.sessions[0]!.emitClose(401, false)
  await flush()
  assert.ok(logger.messages('warn').some((text) => text.includes('node dist/backends/whatsapp/login/login.js')))
})

test('生命周期: 运行中出现二维码时停止，日志里没有二维码的内容', async () => {
  const { factory, clock, logger } = await connectedRuntime()
  factory.sessions[0]!.emitClose(null, true)
  await flush()
  await clock.advance(120_000)
  assert.equal(factory.calls.length, 1)
  assert.ok(logger.messages('warn').some((text) => text.includes('重新扫码')))
  assert.equal(logger.messages().some((text) => text.includes('QR-CONTENT')), false)
})

test('生命周期: 重连时无法建立连接就停止，并记下原因', async () => {
  const { factory, clock, logger } = await connectedRuntime({ script: [undefined, new Error('cannot create socket')] })
  factory.sessions[0]!.emitClose(408, false)
  await flush()
  await clock.advance(1000)
  assert.equal(factory.calls.length, 2)
  await clock.advance(120_000)
  assert.equal(factory.calls.length, 2)
  assert.ok(logger.messages('warn').some((text) => text.includes('无法重新建立连接') && text.includes('cannot create socket')))
})

test('stop: 之后不再调用 input，在途的 send 以 false 结束，不再重连', async () => {
  const { factory, inputs, runtime } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('go'))
  session.script.push('hang')
  const pending = runtime.send(textBubble('in flight'))
  await flush()
  session.emitClose(408, false)
  await flush()
  await runtime.stop()
  assert.equal(await pending, false)
  assert.equal(session.endCalls, 1)
  session.emitMessage(selfMessage('after stop'))
  assert.deepEqual(inputs, ['go'])
  // 再次 stop 没有副作用
  await runtime.stop()
  assert.equal(session.endCalls, 1)
})

test('stop: 发生在重连建连期间时，关掉刚建好的连接', async () => {
  const factory = createFakeSessionFactory()
  const logger = createLogger()
  let releaseConnect: (() => void) | null = null
  let connects = 0
  const runtime = createRuntime({
    config: testConfig(),
    auth: testAuth(),
    logger,
    input: () => undefined,
    stage: fakeStage().stage,
    openSession: async (deps) => {
      connects += 1
      const session = await factory.openSession(deps)
      if (connects === 2) await new Promise<void>((resolve) => { releaseConnect = resolve })
      return session
    },
  })
  await runtime.start()
  factory.sessions[0]!.emitOpen()
  factory.sessions[0]!.emitClose(515, false)
  await flush()
  assert.equal(factory.sessions.length, 2)
  await runtime.stop()
  releaseConnect!()
  await flush()
  assert.equal(factory.sessions[1]!.endCalls, 1)
  assert.equal(factory.calls.length, 2)
})

test('生命周期: 上线但拿不到账号别名时保持未连接', async () => {
  const { factory, inputs, logger, runtime } = await connectedRuntime()
  factory.sessions[0]!.emitOpen({ id: 'not-a-jid' })
  assert.ok(logger.messages('warn').some((text) => text.includes('没有返回有效的登录账号')))
  factory.sessions[0]!.emitMessage(selfMessage('ignored'))
  assert.deepEqual(inputs, [])
  assert.equal(await runtime.send(textBubble('x')), false)
})

test('补投的消息: 断线期间到达的消息在重连后被处理；断开之前的和没有时间戳的不处理', async () => {
  const { factory, inputs, clock } = await connectedRuntime()
  factory.sessions[0]!.emitMessage(selfMessage('before'))
  factory.sessions[0]!.emitClose(408, false)
  await flush()
  await clock.advance(1000)
  const session = factory.sessions[1]!
  session.emitOpen()
  const cutoff = (START_MS - APPEND_SKEW_MS) / 1000
  session.emitMessage(selfMessage('during outage', { messageTimestamp: START_MS / 1000 + 5 }), true)
  session.emitMessage(selfMessage('too old', { messageTimestamp: cutoff - 1 }), true)
  session.emitMessage(selfMessage('no timestamp', { messageTimestamp: undefined }), true)
  session.emitMessage(directMessage(CONTACT, 'live again'))
  await flush()
  assert.deepEqual(inputs, ['before', 'during outage'])
})

test('补投的消息: dsh 启动之前的消息不处理；同一条消息先 notify 后 append 只处理一次', async () => {
  const { factory, inputs } = await connectedRuntime()
  const session = factory.sessions[0]!
  session.emitMessage(selfMessage('before dsh started', { messageTimestamp: START_MS / 1000 - APPEND_SKEW_MS / 1000 - 1 }), true)
  assert.deepEqual(inputs, [])
  session.emitMessage(selfMessage('just before start', { messageTimestamp: START_MS / 1000 - 30 }), true)
  await flush()
  assert.deepEqual(inputs, ['just before start'])
  const once = selfMessage('only once')
  session.emitMessage(once)
  session.emitMessage(once, true)
  session.emitMessage(once)
  await flush()
  assert.deepEqual(inputs, ['just before start', 'only once'])
})

test('两个实例: 各用自己的密钥和登录凭据，互不影响；重连时复用同一个登录状态', async () => {
  // 两个进程各用自己的环境变量值启动：这里用两段不同的快照各恢复一份登录状态。
  const sdk = { BufferJSON: fakeBufferJSON } as unknown as BaileysModule
  // 两份快照里的密钥值各不相同，断言才能分出每个实例装的是哪一份
  const snapshot = (user: string, byte: number) =>
    JSON.stringify(
      {
        creds: { me: { id: `${user}:2@s.whatsapp.net` }, nextPreKeyId: byte },
        keys: { session: { own: Buffer.from([byte]) }, 'sender-key': { group: Buffer.from([byte, byte]) } },
      },
      fakeBufferJSON.replacer,
    )
  const authA = await restoreAuth(sdk, snapshot('1111111', 1))
  const authB = await restoreAuth(sdk, snapshot('2222222', 2))
  const a = await connectedRuntime({ auth: authA })
  const b = await connectedRuntime({ auth: authB })
  assert.equal(a.factory.calls[0]!.auth, authA)
  assert.equal(b.factory.calls[0]!.auth, authB)
  assert.notEqual(authA, authB)

  // 协议库在 A 的连接上写入了密钥和登录凭据
  await a.factory.calls[0]!.auth.keys.set({ session: { 'peer.1:0': Buffer.from([1]) } })
  Object.assign(a.factory.calls[0]!.auth.creds, { nextPreKeyId: 9 })
  assert.deepEqual(await authB.keys.get('session', ['peer.1:0']), {})
  assert.equal(authB.creds.nextPreKeyId, 2)
  // B 的连接上写入的密钥不会出现在 A 里；两个实例各自装的是自己的快照
  await b.factory.calls[0]!.auth.keys.set({ 'sender-key': { fresh: Buffer.from([2]) } })
  assert.deepEqual(await authA.keys.get('sender-key', ['fresh']), {})
  assert.deepEqual(await authA.keys.get('session', ['own']), { own: Buffer.from([1]) })
  assert.deepEqual(await authA.keys.get('sender-key', ['group']), { group: Buffer.from([1, 1]) })
  assert.deepEqual(await authB.keys.get('session', ['own']), { own: Buffer.from([2]) })
  assert.deepEqual(await authB.keys.get('sender-key', ['group']), { group: Buffer.from([2, 2]) })
  assert.deepEqual(await authA.keys.get('sender-key', ['fresh']), {})
  assert.deepEqual(await authB.keys.get('sender-key', ['fresh']), { fresh: Buffer.from([2]) })

  // A 重连：新连接拿到的仍是同一个登录状态，之前写入的密钥还在；B 不受影响
  a.factory.sessions[0]!.emitClose(515, false)
  await flush()
  assert.equal(a.factory.calls[1]!.auth, authA)
  assert.deepEqual(await a.factory.calls[1]!.auth.keys.get('session', ['peer.1:0']), { 'peer.1:0': Buffer.from([1]) })
  assert.equal(a.factory.calls[1]!.auth.creds.nextPreKeyId, 9)
  assert.equal(b.factory.calls.length, 1)
  await a.runtime.stop()
  await b.runtime.stop()
})
