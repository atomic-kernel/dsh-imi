import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { createChatServer } from '../app/chat-server/src/server.js'
import { createChatClient } from '../src/client.js'
import { ChatError, type Account } from '../src/protocol/index.js'
import { freePort, quiet, registerPeer, silentLogger, tempDir, waitFor, type TestLogger } from './helpers.js'

const HOST = '127.0.0.1'

/** A server whose data directory already holds the bot account. */
async function serverWithBot(port: number, dataDir: string): Promise<ReturnType<typeof createChatServer>> {
  const server = await createChatServer({ host: HOST, port, dataDir, logger: quiet })
  const admin = await registerPeer(server, 'dshbot', 'botpass1234')
  admin.connection.close()
  return server
}

test('client: a request before login fails at once with NOT_READY', async (t) => {
  const client = createChatClient({
    host: '127.0.0.1',
    port: await freePort(), // nothing listens here, so the bot can never log in
    username: 'dshbot',
    password: 'botpass1234',
    logger: silentLogger(),
    onEvent() {},
  })
  t.after(() => client.stop())
  client.start()
  assert.equal(client.account, null)
  const started = Date.now()
  await assert.rejects(client.request('messages.send'), (error: unknown) => error instanceof ChatError && error.code === 'NOT_READY')
  assert.ok(Date.now() - started < 500)
})

test('client: logs in, exposes the account, delivers events and sends over the connection', async (t) => {
  const server = await serverWithBot(0, await tempDir(t))
  t.after(() => server.stop())
  const events: string[] = []
  const client = createChatClient({
    host: server.host,
    port: server.port,
    username: 'dshbot',
    password: 'botpass1234',
    logger: silentLogger(),
    onEvent: (event) => events.push(event),
  })
  t.after(() => client.stop())
  client.start()
  await waitFor(() => client.account?.username === 'dshbot')
  // Another account logging in shows up as a presence event.
  const alice = await registerPeer(server, 'alice')
  t.after(() => alice.connection.close())
  await waitFor(() => events.includes('presence.changed'))
  assert.deepEqual(await client.request('groups.list'), { groups: [] })
})

test('client: retries with backoff and logs in again after the server restarts', async (t) => {
  const dataDir = await tempDir(t)
  let server = await serverWithBot(0, dataDir)
  t.after(() => server.stop())
  const logger = silentLogger()
  const client = createChatClient({
    host: server.host,
    port: server.port,
    username: 'dshbot',
    password: 'botpass1234',
    logger,
    onEvent() {},
  })
  t.after(() => client.stop())
  t.mock.timers.enable({ apis: ['setTimeout'] }) // before anything starts: every retry wait is ours to tick
  client.start()
  await waitFor(() => client.account !== null)

  const port = server.port
  await server.stop() // the connection drops; a 1 s retry is scheduled
  await waitFor(() => client.account === null)
  await retryLogged(logger, '1000')
  t.mock.timers.tick(1000) // retry 1: nothing is listening
  await retryLogged(logger, '2000')
  t.mock.timers.tick(2000) // retry 2: still nothing
  await retryLogged(logger, '5000')
  server = await createChatServer({ host: server.host, port, dataDir, logger: quiet })
  t.mock.timers.tick(5000)
  await waitFor(() => client.account !== null)
  assert.equal((client.account as Account | null)?.username, 'dshbot')
  assert.deepEqual(await client.request('groups.list'), { groups: [] })
})

test('client: a wrong password is reported with CREDENTIALS and retried', async (t) => {
  const server = await serverWithBot(0, await tempDir(t))
  t.after(() => server.stop())
  const logger = silentLogger()
  const client = createChatClient({
    host: server.host,
    port: server.port,
    username: 'dshbot',
    password: 'wrong',
    logger,
    onEvent() {},
  })
  t.after(() => client.stop())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  client.start()
  await waitFor(() => credentialsWarnings(logger) >= 1)
  t.mock.timers.tick(1000)
  await waitFor(() => credentialsWarnings(logger) >= 2)
  assert.equal(client.account, null)
})

test('client: stop ends the retry loop and does not reconnect', async (t) => {
  const sockets = new Set<net.Socket>()
  let connections = 0
  const raw = net.createServer((socket) => {
    connections += 1 // accepts the connection but never answers the login
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => raw.close(() => resolve()))
  })
  const address = raw.address()
  const client = createChatClient({
    host: '127.0.0.1',
    port: typeof address === 'object' && address !== null ? address.port : 0,
    username: 'dshbot',
    password: 'botpass1234',
    logger: silentLogger(),
    onEvent() {},
  })
  client.start()
  await waitFor(() => connections === 1)
  client.stop() // the login request is in flight; it fails with CLOSED inside the loop
  assert.equal(client.account, null)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.timers.tick(60_000)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(connections, 1)
})

function retryLogged(logger: TestLogger, delay: string): Promise<boolean> {
  return waitFor(() => logger.entries.some((entry) => entry.message.includes(`${delay} 毫秒后重连`)))
}

function credentialsWarnings(logger: TestLogger): number {
  return logger.entries.filter((entry) => entry.level === 'warn' && entry.message.includes('CREDENTIALS')).length
}
