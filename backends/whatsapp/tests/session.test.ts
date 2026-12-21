import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createMemoryKeyStore, disconnectCodeOf, isSdkMissing, loadBaileys, openSession, restoreAuth, SDK_MISSING_MESSAGE, sdkLoadError, socketOptions } from '../src/session.js'
import type { BaileysModule, MemoryKeyStore, SessionEvents } from '../src/session.js'
import type { AuthenticationState, SignalDataSet } from '@whiskeysockets/baileys'
import { createLogger, fakeBufferJSON, testAuth, waitFor } from './helpers.js'

/** 协议库里 CIPHERTEXT 的实际数值；openSession 必须从协议库的枚举读取它，而不是写死。 */
const CIPHERTEXT_STUB = 2

interface FakeSocket {
  config: Record<string, unknown>
  handlers: Record<string, Array<(payload: unknown) => void>>
  user: { id: string; lid?: string; phoneNumber?: string } | undefined
  sent: Array<{ jid: string; content: Record<string, unknown>; options: { messageId?: string; mediaUploadTimeoutMs?: number } | undefined }>
  downloads: Array<{ message: unknown; type: string; options: unknown; ctx: unknown }>
  reuploads: unknown[]
  groupMetadataCalls: string[]
  endCalls: number
  logoutCalls: number
  emit(event: string, payload?: unknown): void
}

function createFakeSocket(config: Record<string, unknown>): FakeSocket {
  const socket: FakeSocket = {
    config,
    handlers: {},
    user: { id: '8613800138000:2@s.whatsapp.net', lid: '123456789012@lid', phoneNumber: '8613800138000@s.whatsapp.net' },
    sent: [],
    downloads: [],
    reuploads: [],
    groupMetadataCalls: [],
    endCalls: 0,
    logoutCalls: 0,
    emit(event, payload) {
      for (const handler of socket.handlers[event] ?? []) handler(payload)
    },
  }
  const ev = {
    on(event: string, handler: (payload: unknown) => void) {
      ;(socket.handlers[event] ??= []).push(handler)
    },
  }
  return Object.assign(socket, {
    ev,
    async sendMessage(jid: string, content: Record<string, unknown>, options?: { messageId?: string; mediaUploadTimeoutMs?: number }) {
      socket.sent.push({ jid, content, options })
      return { key: { id: options?.messageId ? `SERVER-${options.messageId}` : 'SERVER-X' } }
    },
    async downloadMediaMessage(message: unknown, type: string, options: unknown, ctx: unknown) {
      socket.downloads.push({ message, type, options, ctx })
      return Readable.from([Buffer.from([1, 2]), Buffer.from([3])])
    },
    async updateMediaMessage(message: unknown) {
      socket.reuploads.push(message)
      return message
    },
    async groupMetadata(jid: string) {
      socket.groupMetadataCalls.push(jid)
      return { id: jid, participants: [] }
    },
    async end() {
      socket.endCalls += 1
    },
    async logout() {
      socket.logoutCalls += 1
    },
  })
}

function createFakeSdk(options: { fail?: Error; ciphertextStub?: number } = {}) {
  const sockets: FakeSocket[] = []
  const configCalls: Array<Record<string, unknown>> = []
  const sdk = {
    sockets,
    Browsers: { macOS: (name: string) => ['Mac OS', 'Desktop', name] as [string, string, string] },
    BufferJSON: fakeBufferJSON,
    initAuthCreds: () => ({ noiseKey: { public: Buffer.from([1, 2]), private: Buffer.from([3, 4]) }, registered: false }),
    proto: { WebMessageInfo: { StubType: { CIPHERTEXT: options.ciphertextStub ?? CIPHERTEXT_STUB } } },
    makeWASocket(config: Record<string, unknown>) {
      if (options.fail) throw options.fail
      configCalls.push(config)
      const socket = createFakeSocket(config)
      sockets.push(socket)
      return socket
    },
  }
  return Object.assign(sdk, { configCalls })
}

type FakeSdk = ReturnType<typeof createFakeSdk>
const asSdk = (sdk: FakeSdk) => sdk as unknown as BaileysModule

function harness() {
  const events: Array<{ type: string; args: unknown[] }> = []
  const sessionEvents: SessionEvents = {
    open: (user) => events.push({ type: 'open', args: [user] }),
    close: (code, qr) => events.push({ type: 'close', args: [code, qr] }),
    message: (raw, appended, undecryptable) => events.push({ type: 'message', args: [raw, appended, undecryptable] }),
  }
  return { events, sessionEvents }
}

async function openWith(sdk: FakeSdk, auth: AuthenticationState = testAuth()) {
  const { events, sessionEvents } = harness()
  const session = await openSession({ auth, logger: createLogger(), events: sessionEvents, loadSdk: async () => asSdk(sdk) })
  return { session, events, socket: sdk.sockets[0]! }
}

const notInstalled = Object.assign(new Error("Cannot find package '@whiskeysockets/baileys' imported from /x/session.js"), {
  code: 'ERR_MODULE_NOT_FOUND',
})

test('session: isSdkMissing 只认 Baileys 本身没有安装', () => {
  assert.equal(isSdkMissing(notInstalled), true)
  assert.equal(
    isSdkMissing(Object.assign(new Error("Cannot find package 'libsignal' imported from /node_modules/@whiskeysockets/baileys/lib/index.js"), { code: 'ERR_MODULE_NOT_FOUND' })),
    false,
  )
  assert.equal(isSdkMissing(new Error('boom')), false)
  assert.equal(isSdkMissing(undefined), false)
})

test('session: 没安装 Baileys 时 loadBaileys 抛出带安装命令的错误', async (t) => {
  // 装了 Baileys 的开发环境里跳过：那会真的去加载它。
  const installed = await import('@whiskeysockets/baileys').then(() => true, () => false)
  if (installed) return t.skip('Baileys 已安装')
  await assert.rejects(loadBaileys(), (error: unknown) => error instanceof Error && error.message === SDK_MISSING_MESSAGE)
})

test('session: 装了 Baileys 时它的 StubType.CIPHERTEXT 是一个数值', async (t) => {
  const sdk = await import('@whiskeysockets/baileys').catch(() => null)
  if (sdk === null) return t.skip('Baileys 未安装')
  assert.equal(typeof sdk.proto.WebMessageInfo.StubType.CIPHERTEXT, 'number')
})

test('session: 没安装 Baileys 时 openSession 抛出带安装命令的错误', async () => {
  await assert.rejects(
    openSession({ auth: testAuth(), logger: createLogger(), events: harness().sessionEvents, loadSdk: async () => { throw sdkLoadError(notInstalled) } }),
    (error: unknown) => error instanceof Error && error.message === SDK_MISSING_MESSAGE,
  )
  // Baileys 的依赖缺失：不是「没有安装」，保留原因
  await assert.rejects(
    openSession({
      auth: testAuth(),
      logger: createLogger(),
      events: harness().sessionEvents,
      loadSdk: async () => {
        throw sdkLoadError(new Error('libsignal missing'))
      },
    }),
    (error: unknown) => error instanceof Error && error.message.includes('Baileys 加载失败') && error.message.includes('libsignal missing'),
  )
})

test('session: 无法创建 socket 时抛错', async () => {
  await assert.rejects(
    openSession({ auth: testAuth(), logger: createLogger(), events: harness().sessionEvents, loadSdk: async () => asSdk(createFakeSdk({ fail: new Error('boom') })) }),
    /无法创建 WhatsApp 连接.*boom/,
  )
})

test('session: 传给 makeWASocket 的选项与设计 §3.1 一致，auth 就是传入的登录状态', async () => {
  const sdk = createFakeSdk()
  const auth = testAuth()
  await openWith(sdk, auth)
  const config = sdk.configCalls[0]!
  assert.equal(config.markOnlineOnConnect, false)
  assert.equal(config.syncFullHistory, false)
  assert.equal(config.generateHighQualityLinkPreview, false)
  assert.equal(config.emitOwnEvents, false)
  assert.equal((config.shouldSyncHistoryMessage as (msg: unknown) => boolean)({}), false)
  assert.deepEqual(await (config.getMessage as (key: unknown) => Promise<unknown>)({}), undefined)
  assert.deepEqual(config.browser, ['Mac OS', 'Desktop', 'dsh-imi'])
  assert.equal(config.auth, auth)
  assert.equal((config.logger as { level: string }).level, 'silent')
  assert.equal(typeof config.cachedGroupMetadata, 'function')
})

test('session: socketOptions 不含群成员列表缓存（登录脚本用）', () => {
  const options = socketOptions({ Browsers: { macOS: (name: string) => ['a', 'b', name] } } as unknown as BaileysModule, { creds: {}, keys: { get: async () => ({}), set: async () => undefined } })
  assert.equal('cachedGroupMetadata' in options, false)
  assert.equal(options.auth !== undefined, true)
})

test('session: connection.update 的 open、close、qr 转成回调，每次连接的 close 只回调一次', async () => {
  const { session, events, socket } = await openWith(createFakeSdk())

  socket.emit('connection.update', { connection: 'connecting' })
  assert.deepEqual(events, [])
  socket.emit('connection.update', { connection: 'open' })
  assert.deepEqual(events, [{ type: 'open', args: [socket.user] }])
  socket.emit('connection.update', { qr: 'RAW-QR-STRING' })
  socket.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 440 } } } })
  await waitFor(() => socket.endCalls === 1)
  assert.deepEqual(events.slice(1), [{ type: 'close', args: [null, true] }])
  // 二维码的内容没有交给回调
  assert.equal(JSON.stringify(events).includes('RAW-QR-STRING'), false)
  assert.equal(socket.endCalls, 1)
  await session.end()
  assert.equal(socket.endCalls, 1)
})

test('session: close 的状态码从 output.statusCode、data.statusCode 或 statusCode 读取', async () => {
  assert.equal(disconnectCodeOf({ error: { output: { statusCode: 401 } } }), 401)
  assert.equal(disconnectCodeOf({ error: { data: { statusCode: 515 } } }), 515)
  assert.equal(disconnectCodeOf({ error: { statusCode: 440 } }), 440)
  assert.equal(disconnectCodeOf({ statusCode: '408' }), 408)
  assert.equal(disconnectCodeOf({ error: new Error('no code') }), null)
  assert.equal(disconnectCodeOf(undefined), null)

  const { socket, events } = await openWith(createFakeSdk())
  socket.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } })
  assert.deepEqual(events, [{ type: 'close', args: [408, false] }])
  // 平台断开之后 socket 被关闭，之后的事件不再转发
  socket.emit('connection.update', { connection: 'open' })
  socket.emit('messages.upsert', { messages: [{}, {}], type: 'notify' })
  assert.equal(events.length, 1)
  await waitFor(() => socket.endCalls === 1)
})

test('session: messages.upsert 逐条转交，notify 与 append 用第二个参数区分', async () => {
  const { session, events, socket } = await openWith(createFakeSdk())
  socket.emit('messages.upsert', { messages: [{ a: 1 }, { b: 2 }], type: 'notify' })
  socket.emit('messages.upsert', { messages: [{ c: 3 }], type: 'append' })
  socket.emit('messages.upsert', { messages: 'not-an-array', type: 'notify' })
  assert.deepEqual(events, [
    { type: 'message', args: [{ a: 1 }, false, false] },
    { type: 'message', args: [{ b: 2 }, false, false] },
    { type: 'message', args: [{ c: 3 }, true, false] },
  ])
  await session.end()
})

test('session: messageStubType 等于协议库 CIPHERTEXT 枚举值的消息以 undecryptable 转交', async () => {
  const { session, events, socket } = await openWith(createFakeSdk())
  socket.emit('messages.upsert', {
    messages: [{ messageStubType: CIPHERTEXT_STUB }, { messageStubType: 32 }, { messageStubType: 0 }, { messageStubType: '2' }],
    type: 'notify',
  })
  assert.deepEqual(
    events.map((event) => event.args[2]),
    [true, false, false, false],
  )
  await session.end()

  // 数值取自协议库的枚举，不是写死的：换一个枚举值，判断跟着变。
  const other = await openWith(createFakeSdk({ ciphertextStub: 7 }))
  other.socket.emit('messages.upsert', { messages: [{ messageStubType: CIPHERTEXT_STUB }, { messageStubType: 7 }], type: 'notify' })
  assert.deepEqual(
    other.events.map((event) => event.args[2]),
    [false, true],
  )
  await other.session.end()
})

test('session: send 把内容和 messageId 原样交给 sendMessage，返回平台给出的 id', async () => {
  const { session, socket } = await openWith(createFakeSdk())
  const result = await session.send('123@g.us', { text: 'hello' }, { messageId: 'ABCDEF', signal: new AbortController().signal })
  assert.deepEqual(result, { key: { id: 'SERVER-ABCDEF' } })
  assert.deepEqual(socket.sent, [{ jid: '123@g.us', content: { text: 'hello' }, options: { messageId: 'ABCDEF' } }])
  // 等待期间 signal 中止：立即失败
  const controller = new AbortController()
  const pending = session.send('123@g.us', { text: 'late' }, { messageId: 'XYZ', signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /aborted/)
})

test('session: 媒体内容连同 mediaUploadTimeoutMs 一起交给 sendMessage', async () => {
  const { session, socket } = await openWith(createFakeSdk())
  const stream = Readable.from([Buffer.from('png')])
  await session.send('123@g.us', { document: { stream }, mimetype: 'application/pdf', fileName: 'x.pdf' }, { messageId: 'DOC1', signal: new AbortController().signal, mediaUploadTimeoutMs: 120_000 })
  const sent = socket.sent[0]!
  assert.equal(sent.jid, '123@g.us')
  assert.equal((sent.content.document as { stream: Readable }).stream, stream)
  assert.deepEqual([sent.content.mimetype, sent.content.fileName, sent.options], ['application/pdf', 'x.pdf', { messageId: 'DOC1', mediaUploadTimeoutMs: 120_000 }])
})

test('session: downloadMedia 用 stream 模式调 downloadMediaMessage，带上 signal 和重传请求；返回解密后的流', async () => {
  const { session, socket } = await openWith(createFakeSdk())
  const controller = new AbortController()
  const message = { key: { id: 'M1', remoteJid: '123@g.us' }, message: { imageMessage: {} } }
  const body = await session.downloadMedia(message, { signal: controller.signal })
  const chunks: Buffer[] = []
  for await (const chunk of body) chunks.push(chunk as Buffer)
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([1, 2, 3]))

  const call = socket.downloads[0]!
  assert.equal(call.message, message)
  assert.equal(call.type, 'stream')
  assert.deepEqual(call.options, { options: { signal: controller.signal } })
  const ctx = call.ctx as { reuploadRequest: (stale: unknown) => Promise<unknown>; logger: unknown }
  // 重传请求走 socket.updateMediaMessage；logger 是静默的 pino 形状对象，不是核心的 logger
  assert.deepEqual(await ctx.reuploadRequest(message), message)
  assert.deepEqual(socket.reuploads, [message])
  assert.equal((ctx.logger as { level: string }).level, 'silent')
})

test('session: downloadMedia 在连接结束后立即 reject，等待期间 signal 中止也立即 reject', async () => {
  const { session, socket } = await openWith(createFakeSdk())
  // 让协议库的下载挂起，验证中止不等待它
  ;(socket as unknown as { downloadMediaMessage: () => Promise<Readable> }).downloadMediaMessage = () => new Promise(() => undefined)
  const controller = new AbortController()
  const pending = session.downloadMedia({ key: {}, message: {} }, { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /aborted/)
  await session.end()
  await assert.rejects(session.downloadMedia({ key: {}, message: {} }, { signal: new AbortController().signal }), /session closed/)
})

test('session: creds.update 的内容合并进内存里的 creds；end 只调用 socket.end，从不调用 logout', async () => {
  const auth = testAuth()
  const { session, socket } = await openWith(createFakeSdk(), auth)
  socket.emit('creds.update', { nextPreKeyId: 5, me: { id: '8613800138000:2@s.whatsapp.net', lid: '123456789012@lid' } })
  socket.emit('creds.update', { routingInfo: Buffer.from([1, 2, 3]) })
  socket.emit('creds.update', 'not-an-object')
  assert.equal(auth.creds.nextPreKeyId, 5)
  assert.equal(auth.creds.me?.lid, '123456789012@lid')
  assert.deepEqual(auth.creds.routingInfo, Buffer.from([1, 2, 3]))
  await session.end()
  await session.end()
  assert.equal(socket.endCalls, 1)
  assert.equal(socket.logoutCalls, 0)
})

test('session: 群成员列表在有效期内只向 socket 请求一次', async () => {
  const sdk = createFakeSdk()
  let time = 1_000
  await openSession({ auth: testAuth(), logger: createLogger(), events: harness().sessionEvents, loadSdk: async () => asSdk(sdk), now: () => time })
  const get = sdk.configCalls[0]!.cachedGroupMetadata as (jid: string) => Promise<unknown>
  const first = await get('120@g.us')
  assert.deepEqual(await get('120@g.us'), first)
  assert.deepEqual(sdk.sockets[0]!.groupMetadataCalls, ['120@g.us'])
  time += 300_000
  await get('120@g.us')
  assert.deepEqual(sdk.sockets[0]!.groupMetadataCalls, ['120@g.us', '120@g.us'])
})

test('内存密钥存储: set 写入，null 删除，get 只返回存在的 id，clear 清空，listIds 按类型列出，dump 给出全部条目', async () => {
  const keys: MemoryKeyStore = createMemoryKeyStore()
  const session = Buffer.from([1, 2, 3])
  const pair = { public: Buffer.from([4]), private: Buffer.from([5]) }
  assert.deepEqual(await keys.get('session', ['a']), {})
  await keys.set({ session: { a: session, b: Buffer.from([9]) }, 'pre-key': { 1: pair }, 'device-list': { me: ['0'] } })
  assert.deepEqual(await keys.get('session', ['a', 'missing', 'b']), { a: session, b: Buffer.from([9]) })
  assert.deepEqual(await keys.get('pre-key', ['1']), { 1: pair })
  // 值不复制：取回的就是存入的那个对象
  assert.equal((await keys.get('session', ['a'])).a, session)
  await keys.set({ session: { a: null }, 'pre-key': { 1: undefined } })
  assert.deepEqual(await keys.get('session', ['a', 'b']), { b: Buffer.from([9]) })
  assert.deepEqual(await keys.get('pre-key', ['1']), {})
  // 不认识的类型照样保存
  await keys.set({ 'future-type': { x: 'y' } } as unknown as SignalDataSet)
  const idsOf = async (type: 'session' | 'device-list' | 'pre-key'): Promise<string[]> => {
    const ids: string[] = []
    for await (const id of keys.listIds!(type)) ids.push(id)
    return ids
  }
  assert.deepEqual(await idsOf('session'), ['b'])
  assert.deepEqual(await idsOf('device-list'), ['me'])
  assert.deepEqual(await idsOf('pre-key'), [])
  assert.deepEqual(keys.dump(), { session: { b: Buffer.from([9]) }, 'device-list': { me: ['0'] }, 'future-type': { x: 'y' } })
  await keys.clear?.()
  assert.deepEqual(await keys.get('session', ['b']), {})
  assert.deepEqual(keys.dump(), {})
})

test('restoreAuth: 把快照里的密钥装进新的内存存储，二进制数据还原成 Buffer', async () => {
  const text = JSON.stringify(
    {
      creds: { me: { id: '8613800138000:2@s.whatsapp.net' }, noiseKey: { public: Buffer.from([7, 7]), private: Buffer.from([8]) }, nextPreKeyId: 3 },
      keys: {
        'pre-key': { 1: { public: Buffer.from([1]), private: Buffer.from([2]) } },
        session: { '8613800138000.0:0': Buffer.from([9, 9, 9]) },
        'app-state-sync-version': { main: { version: 2, hash: Buffer.from([1]), indexValueMap: { abc: { valueMac: Buffer.from([3]) } } } },
      },
    },
    fakeBufferJSON.replacer,
  )
  const auth = await restoreAuth({ BufferJSON: fakeBufferJSON } as unknown as BaileysModule, text)
  assert.equal(auth.creds.nextPreKeyId, 3)
  assert.equal(auth.creds.me?.id, '8613800138000:2@s.whatsapp.net')
  assert.deepEqual(auth.creds.noiseKey, { public: Buffer.from([7, 7]), private: Buffer.from([8]) })
  assert.deepEqual(await auth.keys.get('pre-key', ['1']), { 1: { public: Buffer.from([1]), private: Buffer.from([2]) } })
  assert.deepEqual(await auth.keys.get('session', ['8613800138000.0:0']), { '8613800138000.0:0': Buffer.from([9, 9, 9]) })
  const state = (await auth.keys.get('app-state-sync-version', ['main'])).main as { version: number; hash: Buffer }
  assert.equal(state.version, 2)
  assert.deepEqual(state.hash, Buffer.from([1]))
  // 装入之后可以继续写入
  await auth.keys.set({ session: { new: Buffer.from([1]) } })
  assert.deepEqual(Object.keys(await auth.keys.get('session', ['new', '8613800138000.0:0'])).sort(), ['8613800138000.0:0', 'new'])
})

test('restoreAuth: 内容不是有效的快照时抛错，错误信息含变量名和登录命令，从不含内容', async () => {
  const sdk = { BufferJSON: fakeBufferJSON } as unknown as BaileysModule
  for (const text of [
    'not json SECRET',
    'null',
    '[]',
    '"SECRET"',
    '{"creds":{}}',
    '{"creds":{},"keys":"SECRET"}',
    '{"creds":{},"keys":{"session":"SECRET"}}',
    '{"creds":"SECRET","keys":{}}',
    '',
  ]) {
    await assert.rejects(
      restoreAuth(sdk, text),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('DSH_IMI_WHATSAPP_CREDENTIALS') &&
        error.message.includes('node dist/backends/whatsapp/login/login.js') &&
        !error.message.includes('SECRET'),
      text,
    )
  }
})
