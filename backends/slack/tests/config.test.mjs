import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_APP_TOKEN_ENV,
  DEFAULT_BOT_TOKEN_ENV,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  parseBackendConfig,
} from '../src/config.mjs'

const BOT_TOKEN = 'xoxb-1234567890abcdef'
const APP_TOKEN = 'xapp-1234567890abcdef'

function env(overrides = {}) {
  return {
    [DEFAULT_BOT_TOKEN_ENV]: BOT_TOKEN,
    [DEFAULT_APP_TOKEN_ENV]: APP_TOKEN,
    ...overrides,
  }
}

function parse(raw = {}, environment = env()) {
  return parseBackendConfig(raw, { env: environment })
}

test('config: defaults, env names and frozen values', () => {
  const config = parse()
  assert.equal(config.botToken, BOT_TOKEN)
  assert.equal(config.appToken, APP_TOKEN)
  assert.equal(config.botTokenEnv, DEFAULT_BOT_TOKEN_ENV)
  assert.equal(config.appTokenEnv, DEFAULT_APP_TOKEN_ENV)
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS)
  assert.equal(config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
  assert.equal(config.apiBaseUrl, 'https://slack.com/api/')
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.allowedUsers))
})

test('config: custom env names and explicit values', () => {
  const config = parse(
    {
      botTokenEnv: 'MY_SLACK_BOT',
      appTokenEnv: 'MY_SLACK_APP',
      allowedUsers: ['u12345678', 'U12345678', 'W87654321'],
      sendTimeoutMs: 1000,
      connectTimeoutMs: 2000,
      apiBaseUrl: 'https://slack.example.test/api',
    },
    { MY_SLACK_BOT: BOT_TOKEN, MY_SLACK_APP: APP_TOKEN },
  )
  assert.equal(config.botTokenEnv, 'MY_SLACK_BOT')
  assert.equal(config.appTokenEnv, 'MY_SLACK_APP')
  assert.deepEqual(config.allowedUsers, ['U12345678', 'W87654321'])
  assert.equal(config.sendTimeoutMs, 1000)
  assert.equal(config.connectTimeoutMs, 2000)
  assert.equal(config.apiBaseUrl, 'https://slack.example.test/api/')
})

test('config: missing bot token names the env var and never prints a value', () => {
  assert.throws(
    () => parse({}, {}),
    (error) => {
      assert.match(error.message, /missing bot token/)
      assert.match(error.message, new RegExp(DEFAULT_BOT_TOKEN_ENV))
      return true
    },
  )
})

test('config: missing app token names the env var', () => {
  assert.throws(
    () => parse({}, { [DEFAULT_BOT_TOKEN_ENV]: BOT_TOKEN }),
    /missing app token in env "DSH_IMI_SLACK_APP_TOKEN"/,
  )
})

test('config: invalid token shape is rejected without the token value', () => {
  const secret = 'xoxb-SECRET'
  assert.throws(
    () => parse({}, env({ [DEFAULT_BOT_TOKEN_ENV]: secret })),
    (error) => {
      assert.match(error.message, /invalid bot token/)
      assert.doesNotMatch(error.message, /SECRET/)
      return true
    },
  )
  assert.throws(
    () => parse({}, env({ [DEFAULT_APP_TOKEN_ENV]: 'xapp-nope' })),
    /invalid app token/,
  )
})

test('config: allowedUsers must be Slack member ids', () => {
  assert.throws(() => parse({ allowedUsers: 'U12345678' }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: [12345678] }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: ['not a slack id'] }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: ['U1'] }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: [''] }), /allowedUsers/)
  // YAML `allowedUsers:` becomes null. It must not bypass the allowlist by
  // silently becoming the "no restriction" default.
  assert.throws(() => parse({ allowedUsers: null }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: { length: 0 } }), /allowedUsers/)
  assert.deepEqual(parse({ allowedUsers: undefined }).allowedUsers, [])
})

test('config: explicit null does not silently use a default', () => {
  for (const key of [
    'botTokenEnv',
    'appTokenEnv',
    'sendTimeoutMs',
    'connectTimeoutMs',
    'apiBaseUrl',
  ]) {
    assert.throws(() => parse({ [key]: null }), new RegExp(key))
  }
})

test('config: timeouts must be positive integers', () => {
  for (const key of ['sendTimeoutMs', 'connectTimeoutMs']) {
    assert.throws(() => parse({ [key]: 0 }), new RegExp(key))
    assert.throws(() => parse({ [key]: -1 }), new RegExp(key))
    assert.throws(() => parse({ [key]: 1.5 }), new RegExp(key))
    assert.throws(() => parse({ [key]: '1000' }), new RegExp(key))
  }
})

test('config: apiBaseUrl must be an HTTPS URL without credentials', () => {
  assert.throws(() => parse({ apiBaseUrl: 'http://slack.com/api/' }), /apiBaseUrl/)
  assert.throws(() => parse({ apiBaseUrl: 'not a url' }), /apiBaseUrl/)
  assert.throws(
    () => parse({ apiBaseUrl: 'https://user:pass@slack.com/api/' }),
    /apiBaseUrl/,
  )
  assert.equal(parse({ apiBaseUrl: 'https://slack.com/api?x=1#frag' }).apiBaseUrl,
    'https://slack.com/api/')
})

test('config: unknown keys are ignored and secrets stay out of errors', () => {
  const config = parse({ outboundQuote: 'last-input', stateFile: 'x', token: 'secret' })
  assert.equal(config.outboundQuote, undefined)
  assert.equal(config.stateFile, undefined)
  assert.equal(config.token, undefined)
})

test('config: raw config must be an object', () => {
  for (const raw of [null, undefined, [], 'x', 1]) {
    assert.throws(() => parseBackendConfig(raw, { env: env() }), /invalid config/)
  }
})

test('config: empty bot env name is invalid', () => {
  assert.throws(() => parse({ botTokenEnv: '  ' }), /botTokenEnv/)
})
