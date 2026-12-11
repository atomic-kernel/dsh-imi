import test from 'node:test'
import assert from 'node:assert/strict'
import { createWhatsappSession, disconnectStatusCode } from '../src/session.mjs'
import {
  AUTH_DIR,
  USER,
  createFakeAuthState,
  createFakeSocket,
  fakeSdk,
  silentLogger,
  tick,
} from './helpers.mjs'

function makeSession({
  socketBundle = createFakeSocket(),
  authState = createFakeAuthState(),
  sdk,
  checkAuth = async () => {},
  hardenAuthDir = async () => {},
  onOpen = () => {},
  onClose = () => {},
  onMessage = () => {},
  makeSocket,
} = {}) {
  const sdkValue = sdk ?? fakeSdk({ socket: socketBundle.socket, authState })
  const logger = silentLogger()
  const session = createWhatsappSession({
    authDir: AUTH_DIR,
    logger,
    onOpen,
    onClose,
    onMessage,
    checkAuth,
    hardenAuthDir,
    loadBaileys: async () => sdkValue,
    loadAuthState: async () => authState,
    makeSocket: makeSocket ?? (() => socketBundle.socket),
  })
  return { session, socketBundle, authState, sdkValue, logger }
}

test('start resolves immediately without waiting for open; sendText fails before open', async () => {
  const { socketBundle } = makeSession()
  let opened = false
  const started = Date.now()
  const probe = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    onOpen: () => { opened = true },
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => fakeSdk({ socket: socketBundle.socket, authState: createFakeAuthState() }),
    loadAuthState: async () => createFakeAuthState(),
    makeSocket: () => socketBundle.socket,
  })
  await probe.start()
  assert.ok(Date.now() - started < 500)
  assert.equal(opened, false)
  await assert.rejects(
    () => probe.sendText('123@s.whatsapp.net', 'hi', { messageId: 'm' }),
    (error) => error.code === 'NOT_CONNECTED',
  )
  await probe.close()
})

test('open, message forwarding, notify-only and sendText', async () => {
  const opened = []
  const messages = []
  // Rebuild with recording callbacks.
  const bundle = createFakeSocket()
  const authState = createFakeAuthState()
  const local = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    onOpen: (user) => opened.push(user),
    onMessage: (message) => messages.push(message),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => fakeSdk({ socket: bundle.socket, authState }),
    loadAuthState: async () => authState,
    makeSocket: () => bundle.socket,
  })
  await local.start()
  bundle.ev.emit('connection.update', { connection: 'open' })
  assert.deepEqual(opened, [USER])
  const raw = { key: { remoteJid: 'x@s.whatsapp.net', id: '1' }, message: { conversation: 'hi' } }
  bundle.ev.emit('messages.upsert', { type: 'notify', messages: [raw] })
  assert.deepEqual(messages, [raw])
  bundle.ev.emit('messages.upsert', { type: 'append', messages: [raw] })
  assert.equal(messages.length, 1)

  await local.sendText('123@s.whatsapp.net', 'out', { messageId: 'MID' })
  assert.deepEqual(bundle.state.sent, [{
    jid: '123@s.whatsapp.net',
    content: { text: 'out' },
    options: { messageId: 'MID' },
  }])
  await local.close()
})

test('socket options and auth state hardening', async () => {
  const socketBundle = createFakeSocket()
  const authState = createFakeAuthState()
  let hardenCalls = 0
  const sdk = fakeSdk({ socket: socketBundle.socket, authState })
  const session = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    onOpen: () => {},
    checkAuth: async () => {},
    hardenAuthDir: async () => { hardenCalls += 1 },
    loadBaileys: async () => sdk,
    loadAuthState: async () => authState,
    makeSocket: (options) => {
      sdk.lastOptions = options
      return socketBundle.socket
    },
  })
  await session.start()
  assert.equal(sdk.lastOptions.markOnlineOnConnect, false)
  assert.equal(sdk.lastOptions.syncFullHistory, false)
  assert.equal(sdk.lastOptions.shouldSyncHistoryMessage(), false)
  assert.ok(hardenCalls >= 1)
  socketBundle.ev.emit('connection.update', { connection: 'open' })
  socketBundle.ev.emit('creds.update')
  await tick()
  assert.ok(authState.saveCredsCalls >= 1)
  assert.ok(hardenCalls >= 2)
  assert.ok(authState.state.keys.writes >= 0)
  await session.close()
})

test('close is idempotent, calls end and never logout', async () => {
  const { session, socketBundle } = makeSession()
  await session.start()
  await session.close()
  await session.close()
  assert.equal(socketBundle.state.ended, 1)
  assert.equal(socketBundle.state.logoutCalls, 0)
})

test('fatal 401/405/440 and QR notify onClose fatal; nonfatal close is not fatal', async () => {
  for (const statusCode of [401, 405, 440]) {
    const socketBundle = createFakeSocket()
    const closes = []
    const session = createWhatsappSession({
      authDir: AUTH_DIR,
      logger: silentLogger(),
      onClose: (info) => closes.push(info),
      checkAuth: async () => {},
      hardenAuthDir: async () => {},
      loadBaileys: async () => fakeSdk({ socket: socketBundle.socket, authState: createFakeAuthState() }),
      loadAuthState: async () => createFakeAuthState(),
      makeSocket: () => socketBundle.socket,
    })
    await session.start()
    socketBundle.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode } } },
    })
    assert.equal(closes.length, 1)
    assert.equal(closes[0].fatal, true)
    assert.equal(closes[0].statusCode, statusCode)
    await session.close()
  }

  const qrBundle = createFakeSocket()
  const qrCloses = []
  const qrSession = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    onClose: (info) => qrCloses.push(info),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => fakeSdk({ socket: qrBundle.socket, authState: createFakeAuthState() }),
    loadAuthState: async () => createFakeAuthState(),
    makeSocket: () => qrBundle.socket,
  })
  await qrSession.start()
  qrBundle.ev.emit('connection.update', { qr: 'RAW-QR-MUST-NOT-ESCAPE' })
  assert.equal(qrCloses.length, 1)
  assert.equal(qrCloses[0].fatal, true)
  assert.equal(qrCloses[0].code, 'NOT_LINKED')
  assert.equal(Object.hasOwn(qrCloses[0], 'qr'), false)
  await qrSession.close()

  const netBundle = createFakeSocket()
  const netCloses = []
  const netSession = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    onClose: (info) => netCloses.push(info),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => fakeSdk({ socket: netBundle.socket, authState: createFakeAuthState() }),
    loadAuthState: async () => createFakeAuthState(),
    makeSocket: () => netBundle.socket,
  })
  await netSession.start()
  netBundle.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 500 } } },
  })
  assert.equal(netCloses.length, 1)
  assert.equal(netCloses[0].fatal, false)
  await netSession.close()
})

test('auth missing fails before SDK load; SDK missing is actionable', async () => {
  let loaded = false
  const authMissing = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    checkAuth: async () => { throw Object.assign(new Error('missing'), { code: 'AUTH_MISSING', fatal: true }) },
    hardenAuthDir: async () => {},
    loadBaileys: async () => { loaded = true; return {} },
  })
  await assert.rejects(() => authMissing.start(), (error) => error.code === 'AUTH_MISSING')
  assert.equal(loaded, false)

  const sdkMissing = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => { throw Object.assign(new Error('missing'), { code: 'SDK_MISSING', fatal: true }) },
  })
  await assert.rejects(() => sdkMissing.start(), (error) => (
    error.code === 'SDK_MISSING' && /--no-save/.test(error.message)
  ))
})

test('disconnectStatusCode handles output/data/statusCode', () => {
  assert.equal(disconnectStatusCode({ output: { statusCode: 401 } }), 401)
  assert.equal(disconnectStatusCode({ data: { statusCode: '500' } }), 500)
  assert.equal(disconnectStatusCode({ statusCode: 440 }), 440)
  assert.equal(disconnectStatusCode({}), null)
})

test('generic start failures are transient; invalid socket and auth state are fatal', async () => {
  const socketBundle = createFakeSocket()
  const authState = createFakeAuthState()
  const sdk = fakeSdk({ socket: socketBundle.socket, authState })

  const transient = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => sdk,
    loadAuthState: async () => authState,
    makeSocket: () => { throw Object.assign(new Error('transient'), { code: 'EIO' }) },
  })
  await assert.rejects(() => transient.start(), (error) => (
    error.code === 'START_FAILED' && error.fatal === false
  ))

  const invalid = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => sdk,
    loadAuthState: async () => authState,
    makeSocket: () => ({}),
  })
  await assert.rejects(() => invalid.start(), (error) => (
    error.code === 'START_FAILED' && error.fatal === true
  ))

  const invalidAuth = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => sdk,
    loadAuthState: async () => ({ state: null, saveCreds: async () => {} }),
    makeSocket: () => socketBundle.socket,
  })
  await assert.rejects(() => invalidAuth.start(), (error) => (
    error.code === 'AUTH_INVALID' && error.fatal === true
  ))

  const authThrow = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => sdk,
    loadAuthState: async () => { throw new Error('corrupt creds') },
    makeSocket: () => socketBundle.socket,
  })
  await assert.rejects(() => authThrow.start(), (error) => (
    error.code === 'AUTH_INVALID' && error.fatal === true
  ))
})

test('NB3: open falls back to creds.me when socket.user has no id', async () => {
  const socketBundle = createFakeSocket({ user: {} })
  const authState = createFakeAuthState({ creds: { me: USER } })
  const opened = []
  const session = createWhatsappSession({
    authDir: AUTH_DIR,
    logger: silentLogger(),
    onOpen: (user) => opened.push(user),
    checkAuth: async () => {},
    hardenAuthDir: async () => {},
    loadBaileys: async () => fakeSdk({ socket: socketBundle.socket, authState }),
    loadAuthState: async () => authState,
    makeSocket: () => socketBundle.socket,
  })
  await session.start()
  socketBundle.ev.emit('connection.update', { connection: 'open' })
  assert.deepEqual(opened, [USER])
  await session.close()
})
