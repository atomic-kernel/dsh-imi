import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_BOT_TOKEN_ENV,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  parseBackendConfig,
} from '../src/config.mjs'

const SECRET = 'SECRET.TOKEN.VALUE_should_not_leak'

function parse(raw = {}, env = { [DEFAULT_BOT_TOKEN_ENV]: SECRET }) {
  return parseBackendConfig(raw, { env })
}

test('config: defaults and frozen result', () => {
  const config = parse()
  assert.equal(config.token, SECRET)
  assert.equal(config.botTokenEnv, DEFAULT_BOT_TOKEN_ENV)
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.outboundQuote, 'none')
  assert.equal(config.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS)
  assert.equal(config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
  assert.equal(config.gatewayUrl, 'wss://gateway.discord.gg/?v=10&encoding=json')
  assert.equal(config.apiBaseUrl, 'https://discord.com/api/v10/')
  assert.equal(Object.isFrozen(config), true)
  assert.equal(Object.isFrozen(config.allowedUsers), true)
})

test('config: custom botTokenEnv reads that env variable', () => {
  const config = parse({ botTokenEnv: 'DISCORD_TEST_TOKEN' }, { DISCORD_TEST_TOKEN: 'abc.def.ghi' })
  assert.equal(config.token, 'abc.def.ghi')
  assert.equal(config.botTokenEnv, 'DISCORD_TEST_TOKEN')
})

test('config: missing token fails fast without echoing values', () => {
  assert.throws(() => parse({}, {}), (error) => {
    assert.match(error.message, /missing bot token/)
    assert.match(error.message, new RegExp(DEFAULT_BOT_TOKEN_ENV))
    assert.equal(error.message.includes(SECRET), false)
    return true
  })
  assert.throws(() => parse({}, { [DEFAULT_BOT_TOKEN_ENV]: '   ' }), /missing bot token/)
})

test('config: token with whitespace/control characters is rejected without echo', () => {
  for (const value of [`bad token ${SECRET}`, `bad\r\n${SECRET}`]) {
    assert.throws(
      () => parse({}, { [DEFAULT_BOT_TOKEN_ENV]: value }),
      (error) => {
        assert.match(error.message, /valid bot token/)
        assert.equal(error.message.includes(SECRET), false)
        return true
      },
    )
  }
})

test('config: allowedUsers accepts strings, dedupes, and rejects numbers/non-arrays', () => {
  const config = parse({
    allowedUsers: [' 123456789012345678 ', '123456789012345678', '223456789012345678'],
  })
  assert.deepEqual(config.allowedUsers, ['123456789012345678', '223456789012345678'])

  assert.throws(
    () => parse({ allowedUsers: [123456789012345678] }),
    /quote snowflake ids in YAML/,
  )
  assert.throws(() => parse({ allowedUsers: ['not-an-id'] }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: '123' }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: null }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: 123 }), /allowedUsers/)
})

test('config: explicit null is rejected for every backend key, not defaulted', () => {
  const cases = [
    ['botTokenEnv', /botTokenEnv/],
    ['allowedUsers', /allowedUsers/],
    ['outboundQuote', /outboundQuote/],
    ['sendTimeoutMs', /sendTimeoutMs/],
    ['connectTimeoutMs', /connectTimeoutMs/],
    ['gatewayUrl', /gatewayUrl/],
    ['apiBaseUrl', /apiBaseUrl/],
  ]
  for (const [key, pattern] of cases) {
    assert.throws(() => parse({ [key]: null }), pattern, `${key}=null must be rejected`)
  }
})

test('config: outboundQuote is restricted', () => {
  assert.equal(parse({ outboundQuote: 'last-input' }).outboundQuote, 'last-input')
  assert.throws(() => parse({ outboundQuote: 'all' }), /outboundQuote/)
})

test('config: timeouts must be positive integers', () => {
  for (const key of ['sendTimeoutMs', 'connectTimeoutMs']) {
    for (const value of [0, -1, 1.5, '1000']) {
      assert.throws(() => parse({ [key]: value }), new RegExp(key))
    }
  }
})

test('config: gateway/api URLs are normalized and restricted', () => {
  assert.throws(() => parse({ gatewayUrl: 'ws://gateway.discord.gg' }), /gatewayUrl/)
  assert.throws(() => parse({ gatewayUrl: 'https://gateway.discord.gg' }), /gatewayUrl/)
  assert.throws(() => parse({ apiBaseUrl: 'http://discord.com/api/v10/' }), /apiBaseUrl/)
  assert.throws(() => parse({ apiBaseUrl: 'https://user:pass@discord.com/api/v10/' }), /apiBaseUrl/)

  const config = parse({
    gatewayUrl: 'wss://example.test/socket?x=1',
    apiBaseUrl: 'https://example.test/api/v10',
  })
  const gateway = new URL(config.gatewayUrl)
  assert.equal(gateway.searchParams.get('v'), '10')
  assert.equal(gateway.searchParams.get('encoding'), 'json')
  assert.equal(gateway.searchParams.get('x'), null)
  assert.equal(config.apiBaseUrl, 'https://example.test/api/v10/')
})

test('config: unknown keys are ignored and raw.token is not used as a credential', () => {
  assert.throws(
    () => parse({ token: 'config-file-token' }, {}),
    /missing bot token/,
  )
  const config = parse({ backend: 'discord', model: 'x', unknown: true })
  assert.equal(config.token, SECRET)
})
