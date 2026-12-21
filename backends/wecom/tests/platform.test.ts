import assert from 'node:assert/strict'
import test from 'node:test'

import { createWecomClient, describeSendFailure, reasonOf, type WecomClient } from '../src/platform.js'

import { makeLogger } from './helpers.js'

const base = { botId: 'bot-1', secret: 'secret-1', wsUrl: null }

/** A stand-in for the SDK module: records the options each `WSClient` was built with. */
function fakeSdk(captured: Record<string, unknown>[]): { WSClient: new (options: Record<string, unknown>) => WecomClient } {
  class FakeWS implements WecomClient {
    constructor(options: Record<string, unknown>) {
      captured.push(options)
    }

    on(): unknown {
      return this
    }

    connect(): void {}

    disconnect(): void {}

    sendMessage(): Promise<unknown> {
      return Promise.resolve({})
    }

    uploadMedia(): Promise<{ media_id?: unknown }> {
      return Promise.resolve({})
    }
  }
  return { WSClient: FakeWS }
}

test('platform: the client is built with the corrected SDK defaults', async () => {
  const captured: Record<string, unknown>[] = []
  const client = await createWecomClient(base, makeLogger(), async () => fakeSdk(captured))
  assert.equal(typeof client.sendMessage, 'function')
  assert.equal(captured.length, 1)
  const options = captured[0] as Record<string, unknown>
  assert.equal(options.botId, 'bot-1')
  assert.equal(options.secret, 'secret-1')
  assert.equal(options.maxReconnectAttempts, -1)
  assert.equal('wsUrl' in options, false)
  assert.equal(typeof (options.logger as { warn: unknown }).warn, 'function')
})

test('platform: wsUrl is passed through only when configured', async () => {
  const captured: Record<string, unknown>[] = []
  await createWecomClient({ ...base, wsUrl: 'wss://example.com/ws' }, makeLogger(), async () => fakeSdk(captured))
  assert.equal((captured[0] as Record<string, unknown>).wsUrl, 'wss://example.com/ws')
})

test('platform: the SDK logger forwards warnings with every argument', async () => {
  const captured: Record<string, unknown>[] = []
  const logger = makeLogger()
  await createWecomClient(base, logger, async () => fakeSdk(captured))
  const sdkLog = (captured[0] as { logger: Record<string, (...args: unknown[]) => void> }).logger
  sdkLog.debug('body={"text":"hi"}')
  sdkLog.info('Auth frame sent')
  sdkLog.warn('WebSocket connection closed')
  sdkLog.error('Authentication failed: errcode=1, errmsg=bad')
  sdkLog.error('WebSocket error:', new Error('read ECONNRESET').message)
  sdkLog.error('Failed to handle message:', new Error('boom'))
  assert.deepEqual(
    logger.entries.map((entry) => entry.message),
    [
      '[dsh-imi:backend:wecom] sdk: WebSocket connection closed',
      '[dsh-imi:backend:wecom] sdk: Authentication failed: errcode=1, errmsg=bad',
      '[dsh-imi:backend:wecom] sdk: WebSocket error: read ECONNRESET',
      '[dsh-imi:backend:wecom] sdk: Failed to handle message: boom',
    ],
  )
})

test('platform: a missing SDK fails with an install hint that has no credentials', async () => {
  await assert.rejects(
    createWecomClient({ ...base, secret: 'top-secret' }, makeLogger(), async () => {
      throw new Error('Cannot find package')
    }),
    (error: unknown) => {
      assert.match(reasonOf(error), /无法加载 @wecom\/aibot-node-sdk.*npm install/)
      assert.doesNotMatch(reasonOf(error), /top-secret|bot-1/)
      assert.match(reasonOf((error as { cause?: unknown }).cause), /Cannot find package/)
      return true
    },
  )
})

test('platform: describeSendFailure tells a platform refusal from an SDK error', () => {
  assert.equal(describeSendFailure({ headers: { req_id: 'r' }, errcode: 846607, errmsg: '发送消息命中限制' }), '平台拒绝（errcode 846607：发送消息命中限制）')
  assert.equal(describeSendFailure({ errcode: 45009 }), '平台拒绝（errcode 45009）')
  assert.equal(describeSendFailure(new Error('Reply ack timeout (5000ms) for reqId: x')), 'Reply ack timeout (5000ms) for reqId: x')
  assert.equal(describeSendFailure('boom'), 'boom')
})
