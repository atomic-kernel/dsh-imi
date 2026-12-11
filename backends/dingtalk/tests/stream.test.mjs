import test from 'node:test'
import assert from 'node:assert/strict'

import {
  STREAM_PACKAGE,
  abortableSleep,
  classifyConnectError,
  createStreamClient,
  loadStreamModule,
  streamIsOpen,
  waitForStreamOpen,
} from '../src/stream.mjs'

class FakeDWClient {
  constructor(options) {
    this.options = options
    this.connected = false
    this.socket = null
  }
}

test('stream: missing SDK is a clear startup error, never a network call', async () => {
  const missing = Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' })
  await assert.rejects(
    loadStreamModule(async () => { throw missing }),
    (error) => error.message.includes(STREAM_PACKAGE) && error.message.includes('npm install'),
  )
})

test('stream: SDK must export DWClient and TOPIC_ROBOT', async () => {
  await assert.rejects(
    loadStreamModule(async () => ({ TOPIC_ROBOT: '/v1.0/im/bot/messages/get' })),
    /does not export DWClient/,
  )
  await assert.rejects(
    loadStreamModule(async () => ({ DWClient: FakeDWClient })),
    /does not export TOPIC_ROBOT/,
  )
})

test('stream: createStreamClient passes the exact DWClient options', async () => {
  const result = await createStreamClient({
    clientId: 'id-1',
    clientSecret: 'secret-1',
    loadModule: async () => ({
      DWClient: FakeDWClient,
      TOPIC_ROBOT: '/v1.0/im/bot/messages/get',
    }),
  })
  assert.ok(result.client instanceof FakeDWClient)
  assert.equal(result.topic, '/v1.0/im/bot/messages/get')
  assert.deepEqual(result.client.options, {
    clientId: 'id-1',
    clientSecret: 'secret-1',
    autoReconnect: false,
    keepAlive: true,
    debug: false,
  })
})

test('stream: createStreamClient validates credentials and loader', async () => {
  await assert.rejects(createStreamClient({ clientId: '', clientSecret: 'x' }), /clientId/)
  await assert.rejects(createStreamClient({ clientId: 'x', clientSecret: ' ' }), /clientSecret/)
  await assert.rejects(
    createStreamClient({ clientId: 'x', clientSecret: 'y', loadModule: null }),
    /loadModule/,
  )
})

test('stream: streamIsOpen prefers explicit connected over readyState', () => {
  assert.equal(streamIsOpen({ connected: true, socket: { readyState: 0 } }), true)
  assert.equal(streamIsOpen({ connected: false, socket: { readyState: 1 } }), false)
  assert.equal(streamIsOpen({ socket: { readyState: 1 } }), true)
  assert.equal(streamIsOpen({ socket: { readyState: 3 } }), false)
  assert.equal(streamIsOpen(null), false)
})

test('stream: classifyConnectError returns safe auth/code/status only', () => {
  const auth = classifyConnectError({
    response: { status: 401 },
    message: 'request failed with secret-1',
    config: { clientSecret: 'secret-1' },
  })
  assert.deepEqual(auth, { code: 'CONNECT_FAILED', status: 401, auth: true })
  assert.ok(!('message' in auth))
  assert.ok(!('config' in auth))

  const network = classifyConnectError(Object.assign(new Error('boom'), { code: 'ECONNRESET' }))
  assert.deepEqual(network, { code: 'ECONNRESET', auth: false })

  const unsafe = classifyConnectError({ code: 'not valid code!!', status: 500 })
  assert.deepEqual(unsafe, { code: 'CONNECT_FAILED', status: 500, auth: false })
  assert.ok(!JSON.stringify(unsafe).includes('secret'))
})

test('stream: waitForStreamOpen polls until connected or the deadline', async () => {
  const client = { connected: false }
  let sleeps = 0
  const sleep = async () => {
    sleeps += 1
    if (sleeps === 2) client.connected = true
  }
  await waitForStreamOpen(client, { deadline: 100, now: () => 0, sleep })
  assert.equal(sleeps, 2)
})

test('stream: waitForStreamOpen rejects with ETIMEDOUT after the deadline', async () => {
  const client = { connected: false }
  let time = 0
  const sleep = async (ms) => { time += ms }
  await assert.rejects(
    waitForStreamOpen(client, { deadline: 10, now: () => time, sleep, pollMs: 5 }),
    (error) => error.code === 'ETIMEDOUT',
  )
})

test('stream: waitForStreamOpen rejects with ABORTED when stopped', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    waitForStreamOpen({ connected: false }, {
      deadline: 100,
      now: () => 0,
      sleep: async () => {},
      signal: controller.signal,
    }),
    (error) => error.code === 'ABORTED',
  )
})

test('stream: abortableSleep resolves early on abort', async () => {
  const controller = new AbortController()
  const started = Date.now()
  const timer = setTimeout(() => controller.abort(), 5)
  await abortableSleep(10_000, controller.signal)
  clearTimeout(timer)
  assert.ok(Date.now() - started < 1000)
})
