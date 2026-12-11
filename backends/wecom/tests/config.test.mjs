import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_BOT_ID_ENV,
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  DEFAULT_SECRET_ENV,
  DEFAULT_SEND_TIMEOUT_MS,
  MAX_SEND_TIMEOUT_MS,
  parseBackendConfig,
} from '../src/config.mjs'

const BOT_ID = 'bot-id-value'
const SECRET = 'super-secret-value'
const ENV = {
  [DEFAULT_BOT_ID_ENV]: BOT_ID,
  [DEFAULT_SECRET_ENV]: SECRET,
}

function parse(raw = {}, env = ENV) {
  return parseBackendConfig(raw, { env })
}

test('config: defaults and credentials from env', () => {
  const config = parse()
  assert.equal(config.botId, BOT_ID)
  assert.equal(config.secret, SECRET)
  assert.equal(config.botIdEnv, DEFAULT_BOT_ID_ENV)
  assert.equal(config.secretEnv, DEFAULT_SECRET_ENV)
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS)
  assert.equal(config.maxReconnectAttempts, DEFAULT_MAX_RECONNECT_ATTEMPTS)
  assert.equal(config.wsUrl, null)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.allowedUsers))
})

test('config: custom env names, values, allowedUsers and wsUrl', () => {
  const config = parse({
    botIdEnv: 'MY_WECOM_BOT',
    secretEnv: 'MY_WECOM_SECRET',
    allowedUsers: [' u1 ', 'u2', 'u1', 'u2'],
    sendTimeoutMs: 2_000,
    maxReconnectAttempts: -1,
    wsUrl: 'wss://example.test/ws',
    unknownKey: 'ignored',
  }, {
    MY_WECOM_BOT: 'custom-bot',
    MY_WECOM_SECRET: 'custom-secret',
  })
  assert.equal(config.botId, 'custom-bot')
  assert.equal(config.secret, 'custom-secret')
  assert.deepEqual(config.allowedUsers, ['u1', 'u2'])
  assert.equal(config.sendTimeoutMs, 2_000)
  assert.equal(config.maxReconnectAttempts, -1)
  assert.equal(config.wsUrl, 'wss://example.test/ws')
})

test('config: missing credentials report env names but never values', () => {
  const missingBot = 'DSH_IMI_WECOM_TEST_BOT_NOT_SET'
  const missingSecret = 'DSH_IMI_WECOM_TEST_SECRET_NOT_SET'
  for (const [raw, env, pattern] of [
    [{ botIdEnv: missingBot, secretEnv: DEFAULT_SECRET_ENV }, { [DEFAULT_SECRET_ENV]: SECRET }, new RegExp(missingBot)],
    [{ botIdEnv: DEFAULT_BOT_ID_ENV, secretEnv: missingSecret }, { [DEFAULT_BOT_ID_ENV]: BOT_ID }, new RegExp(missingSecret)],
  ]) {
    assert.throws(() => parseBackendConfig(raw, { env }), (error) => {
      assert.match(error.message, /missing/)
      assert.match(error.message, pattern)
      assert.equal(error.message.includes(SECRET), false)
      assert.equal(error.message.includes(BOT_ID), false)
      return true
    })
  }
  assert.throws(() => parse({}, { [DEFAULT_BOT_ID_ENV]: '   ' }), /missing bot id/)
  assert.throws(() => parse({}, { [DEFAULT_BOT_ID_ENV]: BOT_ID, [DEFAULT_SECRET_ENV]: '  ' }), /missing secret/)
})

test('config: invalid allowedUsers (null is not an empty list)', () => {
  for (const value of [null, 'u1', 1, {}, ['u1', 2], ['u1', ''], ['u1', '   '], [null]]) {
    assert.throws(() => parse({ allowedUsers: value }), /allowedUsers/)
  }
  assert.deepEqual(parse({}).allowedUsers, [])
  assert.deepEqual(parse({ allowedUsers: undefined }).allowedUsers, [])
  assert.deepEqual(parse({ allowedUsers: [] }).allowedUsers, [])
})

test('config: env names and timeouts reject explicit null', () => {
  for (const raw of [
    { botIdEnv: null },
    { secretEnv: null },
    { sendTimeoutMs: null },
    { maxReconnectAttempts: null },
  ]) {
    assert.throws(() => parse(raw), /botIdEnv|secretEnv|sendTimeoutMs|maxReconnectAttempts/)
  }
})

test('config: sendTimeoutMs bounds', () => {
  for (const value of [0, -1, 1.5, '30000', null, MAX_SEND_TIMEOUT_MS + 1]) {
    assert.throws(() => parse({ sendTimeoutMs: value }), /sendTimeoutMs/)
  }
  assert.equal(parse({ sendTimeoutMs: MAX_SEND_TIMEOUT_MS }).sendTimeoutMs, MAX_SEND_TIMEOUT_MS)
})

test('config: maxReconnectAttempts and wsUrl validation', () => {
  for (const value of [-2, 1.5, '10', null]) {
    assert.throws(() => parse({ maxReconnectAttempts: value }), /maxReconnectAttempts/)
  }
  for (const value of ['http://example.test/ws', 'not a url', '', '   ']) {
    assert.throws(() => parse({ wsUrl: value }), /wsUrl/)
  }
})

test('config: invalid root object', () => {
  for (const value of [null, [], 'config']) {
    assert.throws(() => parseBackendConfig(value, { env: ENV }), /expected an object/)
  }
})

test('config: secret does not appear in validation errors', () => {
  assert.throws(() => parse({ allowedUsers: ['u1', ''] }), (error) => {
    assert.equal(error.message.includes(SECRET), false)
    return true
  })
  assert.throws(() => parse({ wsUrl: 'http://example.test' }), (error) => {
    assert.equal(error.message.includes(SECRET), false)
    return true
  })
})
