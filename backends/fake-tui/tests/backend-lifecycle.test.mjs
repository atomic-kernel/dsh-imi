import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatClient } from '../src/client.mjs'
import { createRuntime } from '../src/runtime.mjs'
import { createChatServer } from '../app/chat-server/src/server.mjs'
import {
  PlainClient,
  makeUser,
  register,
  silentLogger,
  waitFor,
} from './helpers.mjs'

const USER_ENV = 'DSH_IMI_USERNAME'
const PASS_ENV = 'DSH_IMI_PASSWORD'

function setEnv(username = 'dshbot', password = 'botpass1234') {
  const previous = { user: process.env[USER_ENV], pass: process.env[PASS_ENV] }
  process.env[USER_ENV] = username
  process.env[PASS_ENV] = password
  return () => {
    if (previous.user === undefined) delete process.env[USER_ENV]
    else process.env[USER_ENV] = previous.user
    if (previous.pass === undefined) delete process.env[PASS_ENV]
    else process.env[PASS_ENV] = previous.pass
  }
}

test('index: context check is first and uses the exact contract messages', async () => {
  const module = await import('../src/index.mjs')
  assert.deepEqual(
    Object.keys(module).sort(),
    ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'],
  )
  const { imi_backend_start, imi_backend_stop } = module
  await assert.rejects(
    imi_backend_start({}, {}),
    (error) => error.message === 'imi_backend_start: missing context.logger',
  )
  await assert.rejects(
    imi_backend_start({}, { logger: silentLogger() }),
    (error) => error.message === 'imi_backend_start: missing context.input',
  )
  await imi_backend_stop()
})

test('index: config errors fail start with keyed messages', async (t) => {
  const { imi_backend_start, imi_backend_stop } = await import('../src/index.mjs')
  const restore = setEnv()
  t.after(restore)

  await assert.rejects(
    imi_backend_start({ server: 'bad' }, { logger: silentLogger(), input: () => {} }),
    (error) => error.message.includes('"server"'),
  )
  await assert.rejects(
    imi_backend_start({ server: '127.0.0.1:1', allowedUsers: 'alice' }, { logger: silentLogger(), input: () => {} }),
    (error) => error.message.includes('"allowedUsers"'),
  )
  await assert.rejects(
    imi_backend_start({ server: '127.0.0.1:1', outboundQuote: 'bad' }, { logger: silentLogger(), input: () => {} }),
    (error) => error.message.includes('"outboundQuote"'),
  )
  delete process.env[USER_ENV]
  await assert.rejects(
    imi_backend_start({ server: '127.0.0.1:1' }, { logger: silentLogger(), input: () => {} }),
    (error) => error.message.includes('missing bot credentials'),
  )
  await imi_backend_stop()
})

test('index: start does not wait for login; second start throws; stop is safe', async (t) => {
  const { imi_backend_start, imi_backend_stop } = await import('../src/index.mjs')
  const restore = setEnv()
  t.after(restore)
  const logger = silentLogger()
  await imi_backend_start({ server: '127.0.0.1:1' }, { logger, input: () => {} })
  await assert.rejects(
    imi_backend_start({ server: '127.0.0.1:1' }, { logger, input: () => {} }),
    (error) => error.message.includes('already started'),
  )
  await imi_backend_stop()
  await imi_backend_stop()
})

test('runtime: start/stop idempotence and send after stop', async () => {
  const fake = {
    start() {},
    stop() {},
    sendGroup() { return Promise.resolve({}) },
    sendDm() { return Promise.resolve({}) },
  }
  let handlers
  const runtime = createRuntime({
    config: { allowedUsers: [], outboundQuote: 'none' },
    logger: silentLogger(),
    sendInput: () => {},
    clientFactory: (options) => {
      handlers = options.handlers
      return fake
    },
  })
  await runtime.start()
  await assert.rejects(runtime.start())
  assert.equal(await runtime.send('x'), false)
  handlers.onReady({ id: 'bot', username: 'dshbot' })
  handlers.onMessage({
    id: 'm', groupId: 'g', senderId: 'u', senderUsername: 'alice',
    text: '@dshbot hi', mentions: ['bot'],
  })
  assert.equal(await runtime.send('ok'), true)
  await runtime.stop()
  await runtime.stop()
  assert.equal(await runtime.send('later'), false)
})

test('client: send before ready rejects NOT_READY without waiting', async () => {
  const client = createChatClient({
    host: '127.0.0.1',
    port: 1,
    username: 'dshbot',
    password: 'botpass1234',
    logger: silentLogger(),
    handlers: {},
  })
  client.start()
  const started = Date.now()
  await assert.rejects(
    client.sendGroup('g', 'x'),
    (error) => error.code === 'NOT_READY',
  )
  assert.ok(Date.now() - started < 500)
  client.stop()
})

test('client: reconnects and logs in again after the server restarts', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-imi-fake-tui-reconnect-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const logger = silentLogger()
  let server = await createChatServer({ port: 0, dataDir, logger })
  const port = server.port
  const bot = await new PlainClient(port).connect()
  const owner = await new PlainClient(port).connect()
  await register(bot, 'dshbot', '机器人', 'botpass1234')
  await register(owner, 'alice', '爱丽丝', 'pass1234')
  const { group } = await owner.request('groups.create', { name: '研发' })
  await owner.request('groups.join', { groupId: group.id })
  await bot.request('groups.join', { groupId: group.id })
  bot.close()
  owner.close()

  let readyCount = 0
  const client = createChatClient({
    host: '127.0.0.1',
    port,
    username: 'dshbot',
    password: 'botpass1234',
    logger,
    requestTimeoutMs: 500,
    reconnectBaseMs: 20,
    reconnectMaxMs: 100,
    handlers: { onReady: () => { readyCount += 1 } },
  })
  client.start()
  t.after(() => client.stop())
  await waitFor(() => readyCount >= 1, 3000)

  await server.stop()
  server = await createChatServer({ port, dataDir, logger })
  t.after(() => server.stop())
  await waitFor(() => readyCount >= 2, 5000)

  const sent = await client.sendGroup(group.id, 'after reconnect')
  assert.equal(sent.text, 'after reconnect')
})
