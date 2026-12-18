import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_APP_TOKEN_ENV, DEFAULT_BOT_TOKEN_ENV, parseBackendConfig } from '../src/config.js'
import { APP_TOKEN, BOT_TOKEN } from './helpers.js'

const fullEnv = { [DEFAULT_BOT_TOKEN_ENV]: BOT_TOKEN, [DEFAULT_APP_TOKEN_ENV]: APP_TOKEN }

test('config: defaults', () => {
  const config = parseBackendConfig({}, fullEnv)
  assert.equal(config.botToken, BOT_TOKEN)
  assert.equal(config.appToken, APP_TOKEN)
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.markdown, false)
  assert.ok(Object.isFrozen(config))
})

test('config: reads the tokens from the variables named by botTokenEnv / appTokenEnv', () => {
  const env = { SLACK_BOT: `  ${BOT_TOKEN}  `, SLACK_APP: APP_TOKEN }
  const config = parseBackendConfig({ botTokenEnv: 'SLACK_BOT', appTokenEnv: 'SLACK_APP' }, env)
  assert.equal(config.botToken, BOT_TOKEN, 'surrounding whitespace is trimmed')
  assert.equal(config.appToken, APP_TOKEN)
})

test('config: markdown is true only when exactly true', () => {
  assert.equal(parseBackendConfig({ markdown: true }, fullEnv).markdown, true)
  assert.equal(parseBackendConfig({ markdown: 'true' }, fullEnv).markdown, false)
  assert.equal(parseBackendConfig({ markdown: 1 }, fullEnv).markdown, false)
  assert.equal(parseBackendConfig({ markdown: false }, fullEnv).markdown, false)
})

test('config: allowedUsers are trimmed and de-duplicated', () => {
  const config = parseBackendConfig({ allowedUsers: [' U1 ', 'U2', 'U1'] }, fullEnv)
  assert.deepEqual(config.allowedUsers, ['U1', 'U2'])
  assert.ok(Object.isFrozen(config.allowedUsers))
})

test('config: rejects a config that is not an object', () => {
  for (const raw of [null, undefined, 'slack', [], 42]) {
    assert.throws(() => parseBackendConfig(raw, fullEnv), /invalid config: expected an object/)
  }
})

test('config: a missing or malformed token is an error naming the variable, never the token', () => {
  assert.throws(
    () => parseBackendConfig({}, {}),
    (error: Error) => {
      assert.match(error.message, new RegExp(`missing bot token in environment variable "${DEFAULT_BOT_TOKEN_ENV}"`))
      return true
    },
  )
  assert.throws(
    () => parseBackendConfig({}, { [DEFAULT_BOT_TOKEN_ENV]: BOT_TOKEN }),
    (error: Error) => {
      assert.match(error.message, new RegExp(`missing app-level token in environment variable "${DEFAULT_APP_TOKEN_ENV}"`))
      return true
    },
  )
  const wrong = [
    { [DEFAULT_BOT_TOKEN_ENV]: APP_TOKEN, [DEFAULT_APP_TOKEN_ENV]: BOT_TOKEN }, // swapped
    { [DEFAULT_BOT_TOKEN_ENV]: 'xoxe.xoxb-rotating', [DEFAULT_APP_TOKEN_ENV]: APP_TOKEN }, // rotating tokens
    { [DEFAULT_BOT_TOKEN_ENV]: 'xoxb-has space', [DEFAULT_APP_TOKEN_ENV]: APP_TOKEN },
  ]
  for (const env of wrong) {
    assert.throws(
      () => parseBackendConfig({}, env),
      (error: Error) => {
        assert.match(error.message, /invalid (bot|app-level) token in environment variable "[A-Z_]+": expected a token starting with xox[bp]-/)
        assert.ok(!error.message.includes('rotating') && !error.message.includes('has space'), 'the value is not echoed')
        return true
      },
    )
  }
  // Whitespace only is the same as unset.
  assert.throws(
    () => parseBackendConfig({}, { [DEFAULT_BOT_TOKEN_ENV]: '   ', [DEFAULT_APP_TOKEN_ENV]: APP_TOKEN }),
    /missing bot token in environment variable/,
  )
})

test('config: rejects malformed keys', () => {
  assert.throws(() => parseBackendConfig({ botTokenEnv: '' }, fullEnv), /invalid config "botTokenEnv"/)
  assert.throws(() => parseBackendConfig({ botTokenEnv: 42 }, fullEnv), /invalid config "botTokenEnv"/)
  assert.throws(() => parseBackendConfig({ appTokenEnv: null }, fullEnv), /invalid config "appTokenEnv"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: null }, fullEnv), /invalid config "allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: 'U1' }, fullEnv), /invalid config "allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: ['U1', 42] }, fullEnv), /invalid config "allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: ['U1', '  '] }, fullEnv), /invalid config "allowedUsers"/)
})

test('config: unknown keys are ignored', () => {
  const config = parseBackendConfig({ backend: 'slack', provider: 'x', markdown: 'yes', whatever: 1 }, fullEnv)
  assert.equal(config.botToken, BOT_TOKEN)
})
