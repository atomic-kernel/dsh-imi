import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { ChatConnection } from '../src/protocol/connection.js'
import { ChatError, createLineDecoder, ERR, isRecord } from '../src/protocol/index.js'

interface RawServer {
  port: number
  /** Lines the server received. */
  lines: string[]
  sockets: net.Socket[]
  close(): Promise<void>
}

/** A minimal TCP peer for the connection tests: it hands every request line to `answer`. */
async function rawServer(answer: (frame: Record<string, unknown>, socket: net.Socket) => void): Promise<RawServer> {
  const lines: string[] = []
  const sockets: net.Socket[] = []
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.setEncoding('utf8')
    const decoder = createLineDecoder((frame) => {
      lines.push(JSON.stringify(frame))
      if (isRecord(frame)) answer(frame, socket)
    })
    socket.on('data', (chunk: string) => decoder.push(chunk))
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    port: typeof address === 'object' && address !== null ? address.port : 0,
    lines,
    sockets,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

function reply(socket: net.Socket, body: Record<string, unknown>): void {
  socket.write(`${JSON.stringify({ t: 'res', ...body })}\n`)
}

test('connection: requests and responses correlate by rid; concurrent requests do not mix', async (t) => {
  // Answer the first request only after the second one arrived, so the responses come back out of order.
  let release: (() => void) | null = null
  const server = await rawServer((frame, socket) => {
    if (frame.type === 'slow') release = () => reply(socket, { rid: frame.rid, ok: true, data: 'slow' })
    else {
      reply(socket, { rid: frame.rid, ok: true, data: frame.type })
      release?.()
    }
  })
  t.after(() => server.close())
  const connection = new ChatConnection('127.0.0.1', server.port, { onEvent() {}, onClose() {} })
  t.after(() => connection.close())
  await connection.connect()

  const [slow, fast] = await Promise.all([connection.request<string>('slow'), connection.request<string>('fast')])
  assert.equal(slow, 'slow')
  assert.equal(fast, 'fast')
  assert.equal(server.lines.length, 2)
})

test('connection: events reach onEvent; failures reject with the server error code', async (t) => {
  const server = await rawServer((frame, socket) => {
    if (frame.type === 'auth.login') {
      socket.write(`${JSON.stringify({ t: 'evt', e: 'presence.changed', data: { username: 'a' } })}\n`)
      reply(socket, { rid: frame.rid, ok: false, err: { code: ERR.CREDENTIALS, message: '用户名或密码错误' } })
    }
  })
  t.after(() => server.close())
  const events: [string, unknown][] = []
  const connection = new ChatConnection('127.0.0.1', server.port, {
    onEvent: (event, data) => events.push([event, data]),
    onClose() {},
  })
  t.after(() => connection.close())
  await connection.connect()
  await assert.rejects(connection.request('auth.login', { username: 'a', password: 'b' }), (error: unknown) => {
    assert.ok(error instanceof ChatError)
    assert.equal(error.code, ERR.CREDENTIALS)
    assert.equal(error.message, '用户名或密码错误')
    return true
  })
  assert.deepEqual(events, [['presence.changed', { username: 'a' }]])
})

test('connection: a request that is not answered in time rejects with TIMEOUT', async (t) => {
  const server = await rawServer(() => {})
  t.after(() => server.close())
  const connection = new ChatConnection('127.0.0.1', server.port, { onEvent() {}, onClose() {} })
  t.after(() => connection.close())
  await connection.connect()
  await assert.rejects(connection.request('messages.send', {}, 20), (error: unknown) => error instanceof ChatError && error.code === 'TIMEOUT')
})

test('connection: close fails in-flight requests with CLOSED and reports onClose once', async (t) => {
  const server = await rawServer(() => {})
  t.after(() => server.close())
  const reasons: string[] = []
  const connection = new ChatConnection('127.0.0.1', server.port, { onEvent() {}, onClose: (reason) => reasons.push(reason) })
  await connection.connect()
  const pending = connection.request('messages.send', { text: 'x' })
  connection.close('stopped')
  connection.close('again')
  await assert.rejects(pending, (error: unknown) => error instanceof ChatError && error.code === 'CLOSED' && error.message === 'stopped')
  await assert.rejects(connection.request('messages.send'), (error: unknown) => error instanceof ChatError && error.code === 'CLOSED')
  assert.deepEqual(reasons, ['stopped'])
})

test('connection: a peer that goes away and an unparsable frame both end in onClose', async (t) => {
  const server = await rawServer((frame, socket) => {
    if (frame.type === 'bad') socket.write('not json\n')
    if (frame.type === 'drop') socket.destroy()
  })
  t.after(() => server.close())
  const closeAfter = (type: string): Promise<string> =>
    new Promise<string>((resolve) => {
      const connection = new ChatConnection('127.0.0.1', server.port, { onEvent() {}, onClose: resolve })
      void connection
        .connect()
        .then(() => connection.request(type))
        .catch(() => {})
    })
  assert.equal(await closeAfter('drop'), '连接已关闭')
  assert.match(await closeAfter('bad'), /BAD_FRAME/)
})

test('connection: connect rejects with CLOSED when nothing is listening', async () => {
  const server = await rawServer(() => {})
  const port = server.port
  await server.close()
  const connection = new ChatConnection('127.0.0.1', port, { onEvent() {}, onClose() {} })
  await assert.rejects(connection.connect(), (error: unknown) => error instanceof ChatError && error.code === 'CLOSED')
})
