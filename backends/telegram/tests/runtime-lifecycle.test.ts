import assert from 'node:assert/strict'
import test from 'node:test'

import { createRuntime } from '../src/runtime.js'
import type { BackendConfig } from '../src/config.js'
import { BOT, apiError, createClock, createFakeApi, privateUpdate, settle, silentLogger, startFixture } from './helpers.js'
import { bubbleToText, textBubble } from '../../shared/src/bubble.js'

const CONFIG: BackendConfig = { token: 'x', allowedUsers: [], outboundQuote: 'none' }

const HINT = /another process may be polling with this token, or a webhook is configured/

/** A runtime that is not started yet, built from fake pieces. */
function bareRuntime(apiOptions: Parameters<typeof createFakeApi>[0] = {}) {
  const api = createFakeApi(apiOptions)
  const logger = silentLogger()
  const clock = createClock()
  return {
    api,
    logger,
    clock,
    runtime: createRuntime({ config: CONFIG, logger, input: () => {}, stage: async () => '', api: api.api, clock }),
  }
}

function warned(fx: { logger: { warns(): string[] } }, pattern: RegExp): number {
  return fx.logger.warns().filter((message) => pattern.test(message)).length
}

// ---------------------------------------------------------------- 启动

test('start: a token Telegram rejects fails the load with a hint', async () => {
  for (const status of [401, 404]) {
    const { runtime } = bareRuntime({ getMe: () => Promise.reject(apiError(status)) })
    await assert.rejects(
      runtime.start(),
      new RegExp(`Telegram rejected the bot token \\(HTTP ${status}\\); generate a new token with @BotFather /token`),
    )
  }
})

test('start: an identity that is not a bot fails the load', async () => {
  for (const me of [{ id: 1, is_bot: false, username: 'someone' }, { id: 1, is_bot: true }, { id: 1, is_bot: true, username: ' ' }]) {
    const { runtime } = bareRuntime({ getMe: () => Promise.resolve(me as typeof BOT) })
    await assert.rejects(runtime.start(), /getMe did not return a bot identity/)
  }
})

test('start: a network failure on getMe does not block startup; the loop retries', async (t) => {
  const fx = await startFixture(t, { apiOptions: { getMe: (call) => (call === 1 ? Promise.reject(new Error('telegram getMe network request failed')) : Promise.resolve(BOT)) } })
  assert.ok(fx.logger.warns().some((message) => /getMe failed \(telegram getMe network request failed\); retrying in the background/.test(message)))
  // The loop obtained the identity on its first attempt and announced it.
  assert.equal(fx.api.state.getMeCalls, 2)
  assert.ok(fx.logger.infos().some((message) => /connected as @dsh_test_bot/.test(message)))
  fx.api.push(privateUpdate({ text: 'hello' }))
  await settle()
  assert.deepEqual(fx.inputs, ['hello'])
})

test('start: the identity is logged and polling starts after the backlog', async (t) => {
  const fx = await startFixture(t, { apiOptions: { backlog: [{ update_id: 49 }, { update_id: 50 }] } })
  assert.ok(fx.logger.infos().some((message) => /connected as @dsh_test_bot/.test(message)))
  assert.deepEqual(fx.api.state.pollCalls, [{ offset: -1, timeout: 0 }, { offset: 51, timeout: 25 }])
  assert.equal(fx.api.state.getMeCalls, 1)
})

test('start: with an empty backlog polling starts from the next update', async (t) => {
  const fx = await startFixture(t)
  assert.deepEqual(fx.api.state.pollCalls, [{ offset: -1, timeout: 0 }, { offset: undefined, timeout: 25 }])
  fx.api.push([privateUpdate({ updateId: 7, text: 'a' }), privateUpdate({ updateId: 8, text: 'b' })])
  await settle()
  assert.deepEqual(fx.inputs, ['a', 'b'])
  assert.equal(fx.api.state.pollCalls.at(-1)?.offset, 9)
})

// ---------------------------------------------------------------- 轮询失败

function failingPolls(count: number): NonNullable<Parameters<typeof createFakeApi>[0]>['getUpdatesError'] {
  let failures = count
  return (call) => (call.offset !== -1 && failures-- > 0 ? apiError(500) : null)
}

test('polling: failures back off exponentially and every failure is logged', async (t) => {
  const fx = await startFixture(t, { apiOptions: { getUpdatesError: failingPolls(3) } })
  assert.equal(warned(fx, /polling failed.*retrying in 1000ms$/), 1)
  await fx.clock.advance(1000)
  assert.equal(warned(fx, /retrying in 2000ms$/), 1)
  assert.equal(fx.api.state.pollCalls.length, 3)
  await fx.clock.advance(2000)
  assert.equal(warned(fx, /retrying in 4000ms$/), 1)
  await fx.clock.advance(4000)
  assert.equal(warned(fx, /polling failed/), 3)
  fx.api.push(privateUpdate({ text: 'still alive' }))
  await settle()
  assert.deepEqual(fx.inputs, ['still alive'])
})

test('polling: the backoff is capped at 30 seconds', async (t) => {
  const fx = await startFixture(t, { apiOptions: { getUpdatesError: failingPolls(6) } })
  for (const delay of [1000, 2000, 4000, 8000, 16_000]) await fx.clock.advance(delay)
  assert.equal(warned(fx, /retrying in 30000ms$/), 1)
  assert.equal(warned(fx, /retrying in 32000ms$/), 0)
  await fx.clock.advance(30_000)
  assert.equal(warned(fx, /polling failed/), 6)
})

test('polling: a 409 adds a hint about another poller or a webhook', async (t) => {
  const fx = await startFixture(t, { apiOptions: { getUpdatesError: (call) => (call.offset === -1 ? null : apiError(409)) } })
  assert.ok(fx.logger.warns().some((message) => HINT.test(message)))
})

test('polling: an update the core cannot take does not stop the loop', async (t) => {
  const received: string[] = []
  const fx = await startFixture(t, { input: (bubble) => {
    const text = bubbleToText(bubble)
    if (text === 'boom') throw new Error('core exploded')
    received.push(text)
  } })
  fx.api.push([privateUpdate({ updateId: 10, text: 'boom' }), privateUpdate({ updateId: 11, text: 'fine' })])
  await settle()
  assert.ok(fx.logger.warns().some((message) => /inbound update failed \(core exploded\)/.test(message)))
  assert.deepEqual(received, ['fine'])
})

// ---------------------------------------------------------------- 停止

test('stop: after stop no update reaches input, the poll is aborted, and stop is idempotent', async (t) => {
  const fx = await startFixture(t)
  fx.api.push(privateUpdate({ updateId: 10, text: 'before' }))
  await settle()
  assert.deepEqual(fx.inputs, ['before'])
  await fx.runtime.stop()
  await fx.runtime.stop()
  assert.equal(fx.api.state.pollSignal?.aborted, true)
  fx.api.push(privateUpdate({ updateId: 11, text: 'after' }))
  await settle()
  assert.deepEqual(fx.inputs, ['before'])
  assert.equal(await fx.runtime.send(textBubble('x')), false)
})
