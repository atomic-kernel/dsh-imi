import test from 'node:test'
import assert from 'node:assert/strict'

import {
  WECOM_SDK_PACKAGE,
  WECOM_SDK_VERSION,
  createWecomClient,
  isTerminalSdkError,
  loadWecomSdk,
} from '../src/client.mjs'
import { makeConfig } from './helpers.mjs'

const SECRET = 'client-secret-value'

class FakeWSClient {
  constructor(options) {
    this.options = options
    this.listeners = new Map()
  }

  on(event, handler) {
    this.listeners.set(event, handler)
    return this
  }

  connect() {
    return this
  }

  disconnect() {}

  sendMessage() {
    return Promise.resolve({ errcode: 0 })
  }
}

test('client: importing the module does not require the SDK', () => {
  assert.equal(WECOM_SDK_PACKAGE, '@wecom/aibot-node-sdk')
  assert.equal(WECOM_SDK_VERSION, '1.0.7')
})

test('client: missing dependency error names the package and version', async () => {
  await assert.rejects(
    loadWecomSdk(async () => { throw new Error('module not found') }),
    (error) => {
      assert.match(error.message, /missing dependency/)
      assert.match(error.message, /@wecom\/aibot-node-sdk@1\.0\.7/)
      assert.match(error.message, /npm install/)
      assert.equal(error.message.includes(SECRET), false)
      return true
    },
  )
})

test('client: creates WSClient with expected options and silent logger', async () => {
  let received = null
  class CapturingClient extends FakeWSClient {
    constructor(options) {
      super(options)
      received = options
    }
  }
  const client = await createWecomClient({
    config: makeConfig({ secret: SECRET, wsUrl: 'wss://example.test/ws' }),
    loadSdk: async () => ({ WSClient: CapturingClient }),
  })
  assert.ok(client instanceof CapturingClient)
  assert.equal(received.botId, 'bot-id')
  assert.equal(received.secret, SECRET)
  assert.equal(received.maxReconnectAttempts, 10)
  assert.equal(received.wsUrl, 'wss://example.test/ws')
  assert.doesNotThrow(() => {
    received.logger.debug('raw secret', SECRET)
    received.logger.info('raw secret', SECRET)
    received.logger.warn('raw secret', SECRET)
    received.logger.error('raw secret', SECRET)
  })
})

test('client: wsUrl is omitted when config has none', async () => {
  let received = null
  class CapturingClient extends FakeWSClient {
    constructor(options) {
      super(options)
      received = options
    }
  }
  await createWecomClient({
    config: makeConfig({ wsUrl: null }),
    loadSdk: async () => ({ WSClient: CapturingClient }),
  })
  assert.equal(Object.hasOwn(received, 'wsUrl'), false)
})

test('client: validates SDK export and client methods', async () => {
  await assert.rejects(
    createWecomClient({
      config: makeConfig(),
      loadSdk: async () => ({}),
    }),
    /does not export WSClient/,
  )
  await assert.rejects(
    createWecomClient({
      config: makeConfig(),
      loadSdk: async () => ({
        WSClient: class {
          on() {}
          connect() {}
          disconnect() {}
        },
      }),
    }),
    /missing sendMessage/,
  )
})

test('client: constructor errors are sanitized without options or secret', async () => {
  await assert.rejects(
    createWecomClient({
      config: makeConfig({ secret: SECRET }),
      loadSdk: async () => ({
        WSClient: class {
          constructor() {
            throw Object.assign(new Error('bad secret-value'), { code: 'CONSTRUCT_FAILED' })
          }
        },
      }),
    }),
    (error) => {
      assert.match(error.message, /cannot create SDK client/)
      assert.match(error.message, /CONSTRUCT_FAILED/)
      assert.equal(error.message.includes(SECRET), false)
      assert.equal(error.message.includes('bot-id'), false)
      return true
    },
  )
})

test('client: terminal SDK error detection', () => {
  assert.equal(isTerminalSdkError({ code: 'WS_AUTH_FAILURE_EXHAUSTED' }), true)
  assert.equal(isTerminalSdkError({ code: 'WS_RECONNECT_EXHAUSTED' }), true)
  assert.equal(isTerminalSdkError({ name: 'WSAuthFailureError' }), true)
  assert.equal(isTerminalSdkError({ name: 'WSReconnectExhaustedError' }), true)
  assert.equal(isTerminalSdkError(new Error('normal')), false)
  assert.equal(isTerminalSdkError(null), false)
})
