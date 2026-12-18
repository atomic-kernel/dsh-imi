import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_BOT_TOKEN_ENV, parseBackendConfig } from '../src/config.js'
import { TOKEN } from './helpers.js'

const env = { [DEFAULT_BOT_TOKEN_ENV]: `  ${TOKEN}  ` }

test('defaults: the standard variable name and no allowedUsers restriction', () => {
  const config = parseBackendConfig({ backend: 'discord', markdown: true }, env)
  assert.equal(config.token, TOKEN) // trimmed
  assert.deepEqual(config.allowedUsers, [])
  assert.ok(Object.isFrozen(config))
})

test('botTokenEnv selects the environment variable that holds the token', () => {
  const config = parseBackendConfig({ botTokenEnv: 'MY_DISCORD_TOKEN' }, { MY_DISCORD_TOKEN: TOKEN })
  assert.equal(config.token, TOKEN)
})

test('allowedUsers accepts quoted snowflakes and drops duplicates', () => {
  const config = parseBackendConfig({ allowedUsers: [' 100 ', '200', '100'] }, env)
  assert.deepEqual(config.allowedUsers, ['100', '200'])
})

test('configuration errors name the key and never the token', () => {
  const cases: [unknown, RegExp][] = [
    [null, /invalid config/],
    [[], /invalid config/],
    [{ botTokenEnv: '' }, /"botTokenEnv"/],
    [{ botTokenEnv: 7 }, /"botTokenEnv"/],
    [{ allowedUsers: null }, /"allowedUsers"/],
    [{ allowedUsers: 'all' }, /"allowedUsers"/],
    // Unquoted YAML integers have already lost digits; only strings are accepted.
    [{ allowedUsers: [100] }, /"allowedUsers"/],
    [{ allowedUsers: ['abc'] }, /"allowedUsers"/],
    [{ allowedUsers: ['12 3'] }, /"allowedUsers"/],
  ]
  for (const [raw, expected] of cases) {
    assert.throws(() => parseBackendConfig(raw, env), expected)
  }
})

test('a missing or malformed token fails with the variable name only', () => {
  assert.throws(() => parseBackendConfig({}, {}), /missing bot token in env "DSH_IMI_DISCORD_BOT_TOKEN"/)
  assert.throws(() => parseBackendConfig({ botTokenEnv: 'T' }, { T: '   ' }), /invalid bot token in env "T"/)
  for (const value of ['a b', 'a\tb', 'x'.repeat(600)]) {
    assert.throws(
      () => parseBackendConfig({ botTokenEnv: 'T' }, { T: value }),
      (error: Error) => /invalid bot token in env "T"/.test(error.message) && !error.message.includes(value.trim()),
    )
  }
})
