import assert from 'node:assert/strict'
import test from 'node:test'

import { HELLO_TIMEOUT_MS, openSocketMode } from '../src/socket.js'
import { FakeSocket, HELLO, settle, silentLogger } from './helpers.js'

const URL = 'wss://slack.com/link/?ticket=t'

function open() {
  const socket = new FakeSocket(URL)
  const events: unknown[] = []
  const acksAtDelivery: number[] = []
  const logger = silentLogger()
  const connection = openSocketMode(URL, {
    onEvent: (payload) => {
      acksAtDelivery.push(socket.sent.length)
      events.push(payload)
    },
    warn: logger.warn,
    createWebSocket: () => socket,
    helloTimeoutMs: 200,
  })
  return { socket, events, acksAtDelivery, logger, connection }
}

const eventPayload = { type: 'event_callback', event_id: 'Ev1', event: { type: 'message' } }

test('socket: every envelope is acked with its envelope_id before anything else', async () => {
  const { socket, events, acksAtDelivery, connection } = open()
  socket.frame(HELLO)
  await connection.hello
  socket.frame({ envelope_id: 'env-1', type: 'events_api', accepts_response_payload: false, payload: eventPayload })
  socket.frame({ envelope_id: 'env-2', type: 'interactive', payload: { type: 'block_actions' } })
  // No envelope_id: nothing to ack, but the event is still delivered.
  socket.frame({ type: 'events_api', payload: eventPayload })
  assert.deepEqual(socket.sent, ['{"envelope_id":"env-1"}', '{"envelope_id":"env-2"}'])
  assert.deepEqual(events, [eventPayload, eventPayload])
  assert.deepEqual(acksAtDelivery, [1, 2], 'each envelope was already acked when onEvent ran')
  socket.frame({ envelope_id: '', type: 'events_api', payload: eventPayload })
  assert.equal(socket.sent.length, 2, 'an empty envelope_id is not acked')
  assert.equal(events.length, 3)
})

test('socket: only events_api / event_callback payloads reach onEvent', async () => {
  const { socket, events, connection } = open()
  socket.frame(HELLO)
  await connection.hello
  socket.frame({ envelope_id: 'e', type: 'events_api', payload: { type: 'event_callback', event: {} } })
  socket.frame({ envelope_id: 'e', type: 'events_api', payload: { type: 'url_verification' } })
  socket.frame({ envelope_id: 'e', type: 'events_api' })
  socket.frame({ envelope_id: 'e', type: 'slash_commands', payload: eventPayload })
  assert.equal(events.length, 1)
})

test('socket: hello resolves with the connection info; the default timeout is 15 seconds', async () => {
  const { connection, socket } = open()
  socket.frame(HELLO)
  assert.deepEqual(await connection.hello, HELLO.connection_info)
  assert.equal(HELLO_TIMEOUT_MS, 15_000)
  const bare = open()
  bare.socket.frame({ type: 'hello' })
  assert.deepEqual(await bare.connection.hello, {})
})

test('socket: a hello that does not arrive in time rejects and closes the socket', async () => {
  const { connection, socket } = open()
  await assert.rejects(connection.hello, /hello timed out/)
  assert.deepEqual(socket.closeCalls, [{ code: 4000, reason: 'hello timeout' }])
})

test('socket: a close before hello rejects hello and resolves closed', async () => {
  const { connection, socket } = open()
  socket.serverClose(1006, '')
  await assert.rejects(connection.hello, /closed before hello/)
  assert.deepEqual(await connection.closed, { code: 1006, reason: '' })
})

test('socket: a disconnect frame closes with 4000 and its reason is reported on close', async () => {
  const { connection, socket } = open()
  socket.frame(HELLO)
  await connection.hello
  socket.frame({ type: 'disconnect', reason: 'link_disabled' })
  await settle()
  assert.equal(socket.closeCalls[0]?.code, 4000)
  assert.match(socket.closeCalls[0]?.reason ?? '', /^disconnect: link_disabled/)
  assert.deepEqual(await connection.closed, { code: 4000, reason: 'link_disabled' })
})

test('socket: a disconnect without a reason is reported as an empty reason', async () => {
  const { connection, socket } = open()
  socket.frame(HELLO)
  socket.frame({ type: 'disconnect' })
  await settle()
  assert.deepEqual(await connection.closed, { code: 4000, reason: '' })
})

test('socket: a server close is reported with the close code and reason', async () => {
  const { connection, socket } = open()
  socket.frame(HELLO)
  socket.serverClose(1000, 'bye')
  assert.deepEqual(await connection.closed, { code: 1000, reason: 'bye' })
})

test('socket: close() closes with the given code and reason, once', async () => {
  const { connection, socket } = open()
  socket.frame(HELLO)
  connection.close(1000, 'backend stopped')
  connection.close(1000, 'backend stopped')
  await settle()
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: 'backend stopped' }])
  assert.deepEqual(await connection.closed, { code: 1000, reason: 'backend stopped' })
})

test('socket: frames after the connection closed are ignored', async () => {
  const { connection, socket, events } = open()
  socket.frame(HELLO)
  socket.serverClose()
  await connection.closed
  socket.frame({ envelope_id: 'late', type: 'events_api', payload: eventPayload })
  assert.deepEqual(events, [])
  assert.deepEqual(socket.sent, [])
})

test('socket: malformed and non-text frames are ignored; a malformed frame warns', () => {
  const { socket, events, logger } = open()
  socket.frame('{not json')
  socket.emit('message', { data: new Uint8Array([1, 2]) })
  socket.emit('message', { data: 'null' })
  socket.emit('message', { data: '"text"' })
  socket.emit('message', {})
  assert.deepEqual(events, [])
  assert.equal(logger.warns().length, 1)
})

test('socket: an error event warns', () => {
  const { socket, logger } = open()
  socket.emit('error', new Error('boom'))
  assert.equal(logger.warns().length, 1)
})

test('socket: events are delivered before hello too', () => {
  const { socket, events } = open()
  socket.frame({ envelope_id: 'e', type: 'events_api', payload: eventPayload })
  assert.deepEqual(events, [eventPayload])
})
