import test from 'node:test'
import assert from 'node:assert/strict'
import { LoginError, maskJid, parseLoginArgs, runLogin } from '../login/login.mjs'
import {
  USER,
  createFakeAuthState,
  createFakeSocket,
  fakeSdk,
  tick,
  waitFor,
} from './helpers.mjs'

const AUTH_DIR = '/tmp/dsh-imi-whatsapp-login-test'

test('parseLoginArgs: defaults, custom values, help and errors', () => {
  assert.deepEqual(parseLoginArgs([], { home: '/home/t', cwd: '/work' }), {
    help: false,
    authDir: '/home/t/.dsh-imi/whatsapp-auth',
    timeoutMs: 120_000,
  })
  assert.deepEqual(parseLoginArgs(['--auth-dir', '~/auth', '--timeout', '5'], {
    home: '/home/t',
    cwd: '/work',
  }), {
    help: false,
    authDir: '/home/t/auth',
    timeoutMs: 5_000,
  })
  assert.deepEqual(parseLoginArgs(['--timeout=0'], { home: '/home/t', cwd: '/work' }), {
    help: false,
    authDir: '/home/t/.dsh-imi/whatsapp-auth',
    timeoutMs: 0,
  })
  assert.deepEqual(parseLoginArgs(['--help']), { help: true })
  assert.throws(() => parseLoginArgs(['--timeout', '-1']), /非负秒数/)
  assert.throws(() => parseLoginArgs(['--wat']), /未知参数/)
})

test('maskJid never exposes the full account', () => {
  assert.equal(maskJid('1234567890@s.whatsapp.net'), '1234••••7890')
  assert.equal(maskJid('1234567.1@s.whatsapp.net'), '***')
  assert.equal(maskJid(''), '***')
})

test('runLogin renders QR, opens, saves and end (no logout)', async () => {
  const socketBundle = createFakeSocket()
  const authState = createFakeAuthState()
  const rendered = []
  const output = []
  const stdout = { write: (text) => output.push(text) }
  const login = runLogin({
    authDir: AUTH_DIR,
    timeoutMs: 2_000,
    stdout,
    stderr: { write: () => {} },
    loadBaileys: async () => fakeSdk({ socket: socketBundle.socket, authState }),
    loadAuthState: async () => authState,
    makeSocket: () => socketBundle.socket,
    renderQr: async (qr) => { rendered.push(qr) },
    hardenAuthDir: async () => {},
  })
  await waitFor(() => socketBundle.ev.listeners.get('connection.update')?.size === 1)
  socketBundle.ev.emit('connection.update', { qr: 'RAW-QR' })
  await waitFor(() => rendered.length === 1)
  assert.deepEqual(rendered, ['RAW-QR'])
  assert.equal(output.join('').includes('RAW-QR'), false)
  socketBundle.ev.emit('connection.update', { connection: 'open' })
  const result = await login
  assert.equal(result.accountJid, USER.id)
  assert.equal(result.authDir, AUTH_DIR)
  assert.equal(socketBundle.state.ended, 1)
  assert.equal(socketBundle.state.logoutCalls, 0)
  assert.ok(authState.saveCredsCalls >= 1)
  assert.match(output.join(''), /登录成功/)
})

test('runLogin rejects 401 as LOGGED_OUT', async () => {
  const socketBundle = createFakeSocket()
  const authState = createFakeAuthState()
  const login = runLogin({
    authDir: AUTH_DIR,
    timeoutMs: 2_000,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    loadBaileys: async () => fakeSdk({ socket: socketBundle.socket, authState }),
    loadAuthState: async () => authState,
    makeSocket: () => socketBundle.socket,
    renderQr: async () => {},
    hardenAuthDir: async () => {},
  })
  await waitFor(() => socketBundle.ev.listeners.get('connection.update')?.size === 1)
  socketBundle.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } },
  })
  await assert.rejects(() => login, (error) => error instanceof LoginError && error.code === 'LOGGED_OUT')
})

test('runLogin times out and ends the socket', async () => {
  const socketBundle = createFakeSocket()
  const authState = createFakeAuthState()
  const login = runLogin({
    authDir: AUTH_DIR,
    timeoutMs: 20,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    loadBaileys: async () => fakeSdk({ socket: socketBundle.socket, authState }),
    loadAuthState: async () => authState,
    makeSocket: () => socketBundle.socket,
    renderQr: async () => {},
    hardenAuthDir: async () => {},
  })
  await assert.rejects(() => login, (error) => error instanceof LoginError && error.code === 'TIMEOUT')
  await tick()
  assert.equal(socketBundle.state.ended, 1)
})

test('runLogin reports QR renderer failures as QR_RENDERER_MISSING', async () => {
  const socketBundle = createFakeSocket()
  const authState = createFakeAuthState()
  const login = runLogin({
    authDir: AUTH_DIR,
    timeoutMs: 2_000,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    loadBaileys: async () => fakeSdk({ socket: socketBundle.socket, authState }),
    loadAuthState: async () => authState,
    makeSocket: () => socketBundle.socket,
    renderQr: () => { throw new Error('renderer boom') },
    hardenAuthDir: async () => {},
  })
  await waitFor(() => socketBundle.ev.listeners.get('connection.update')?.size === 1)
  socketBundle.ev.emit('connection.update', { qr: 'RAW-QR' })
  await assert.rejects(() => login, (error) => (
    error instanceof LoginError && error.code === 'QR_RENDERER_MISSING'
  ))
})

test('runLogin restarts once on 515 and then succeeds', async () => {
  const first = createFakeSocket()
  const second = createFakeSocket()
  const authState = createFakeAuthState()
  const sockets = [first, second]
  let socketCalls = 0
  const login = runLogin({
    authDir: AUTH_DIR,
    timeoutMs: 2_000,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    loadBaileys: async () => fakeSdk({ socket: first.socket, authState }),
    loadAuthState: async () => authState,
    makeSocket: () => sockets[socketCalls++].socket,
    renderQr: async () => {},
    hardenAuthDir: async () => {},
  })
  await waitFor(() => first.ev.listeners.get('connection.update')?.size === 1)
  first.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  })
  await waitFor(() => second.ev.listeners.get('connection.update')?.size === 1)
  second.ev.emit('connection.update', { connection: 'open' })
  const result = await login
  assert.equal(result.accountJid, USER.id)
  assert.equal(socketCalls, 2)
  assert.equal(first.state.ended, 1)
  assert.equal(second.state.ended, 1)
})

test('runLogin aborts and ends the socket on signal', async () => {
  const socketBundle = createFakeSocket()
  const authState = createFakeAuthState()
  const controller = new AbortController()
  const login = runLogin({
    authDir: AUTH_DIR,
    timeoutMs: 2_000,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    signal: controller.signal,
    loadBaileys: async () => fakeSdk({ socket: socketBundle.socket, authState }),
    loadAuthState: async () => authState,
    makeSocket: () => socketBundle.socket,
    renderQr: async () => {},
    hardenAuthDir: async () => {},
  })
  await waitFor(() => socketBundle.ev.listeners.get('connection.update')?.size === 1)
  controller.abort()
  await assert.rejects(() => login, (error) => error instanceof LoginError && error.code === 'ABORTED')
  await tick()
  assert.equal(socketBundle.state.ended, 1)
})
