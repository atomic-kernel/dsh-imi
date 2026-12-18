import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_BOT_TOKEN_ENV, parseBackendConfig } from '../src/config.js'
import { TOKEN } from './helpers.js'

const env = { [DEFAULT_BOT_TOKEN_ENV]: TOKEN }

test('config: defaults for every key', () => {
  const config = parseBackendConfig({}, env)
  assert.equal(config.token, TOKEN)
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.outboundQuote, 'none')
})

test('config: the token is trimmed and read from the env named by botTokenEnv', () => {
  const config = parseBackendConfig({ botTokenEnv: ' OTHER_TOKEN ' }, { OTHER_TOKEN: `  ${TOKEN}  ` })
  assert.equal(config.token, TOKEN)
})

test('config: a missing token fails with the env name only', () => {
  assert.throws(() => parseBackendConfig({}, {}), (error: Error) => {
    assert.match(error.message, /malformed bot token in env "DSH_IMI_TELEGRAM_BOT_TOKEN"/)
    return true
  })
  assert.throws(() => parseBackendConfig({ botTokenEnv: 'NEVER_SET' }, env), /NEVER_SET/)
})

test('config: a malformed token fails without echoing it', () => {
  for (const bad of ['', 'abc', '123:has space', '1:a/b', '1:a?b', '1:a#b']) {
    assert.throws(() => parseBackendConfig({}, { [DEFAULT_BOT_TOKEN_ENV]: bad }), (error: Error) => {
      assert.doesNotMatch(error.message, /has space|a\/b|a\?b|a#b/)
      return true
    })
  }
})

test('config: botTokenEnv must be a non-empty string', () => {
  for (const bad of ['', '   ', 42]) {
    assert.throws(() => parseBackendConfig({ botTokenEnv: bad }, env), /invalid config "botTokenEnv"/)
  }
})

test('config: allowedUsers accepts ids as numbers or numeric strings and drops duplicates', () => {
  const config = parseBackendConfig({ allowedUsers: [1001, '2002', '1001', 3003] }, env)
  assert.deepEqual(config.allowedUsers, ['1001', '2002', '3003'])
})

test('config: allowedUsers rejects anything but positive integer ids', () => {
  for (const bad of ['1001', [42, '@alice'], [42, '-1'], [42, '1.5'], [42, 0], [42, null], [42, {}]]) {
    assert.throws(() => parseBackendConfig({ allowedUsers: bad }, env), /invalid config "allowedUsers"/)
  }
})

test('config: outboundQuote accepts none and last-input only', () => {
  assert.equal(parseBackendConfig({ outboundQuote: 'last-input' }, env).outboundQuote, 'last-input')
  assert.throws(() => parseBackendConfig({ outboundQuote: 'always' }, env), /invalid config "outboundQuote"/)
})

test('config: the config object must be a plain object', () => {
  for (const bad of [undefined, null, 42, 'x', []]) {
    assert.throws(() => parseBackendConfig(bad, env), /invalid config: expected an object/)
  }
})
