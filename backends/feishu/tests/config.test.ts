import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_APP_ID_ENV,
  DEFAULT_APP_SECRET_ENV,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_SEND_INTERVAL_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  parseConfig,
} from '../src/config.js'

const APP_ID = 'cli_0123456789abcdef'
const env = { [DEFAULT_APP_ID_ENV]: ` ${APP_ID} `, [DEFAULT_APP_SECRET_ENV]: ' secret ' }

test('defaults are applied and credentials come from the default env names', () => {
  assert.deepEqual(parseConfig({}, env), {
    appId: APP_ID,
    appSecret: 'secret',
    domain: 'feishu',
    allowedUsers: [],
    connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
    sendTimeoutMs: DEFAULT_SEND_TIMEOUT_MS,
    sendIntervalMs: DEFAULT_SEND_INTERVAL_MS,
    markdown: false,
  })
})

test('appIdEnv / appSecretEnv select other environment variables', () => {
  const parsed = parseConfig({ appIdEnv: 'MY_ID', appSecretEnv: 'MY_SECRET' }, { MY_ID: APP_ID, MY_SECRET: 's' })
  assert.equal(parsed.appId, APP_ID)
  assert.equal(parsed.appSecret, 's')
})

test('missing credentials fail with the variable name', () => {
  assert.throws(() => parseConfig({}, {}), new RegExp(`missing bot credentials in env "${DEFAULT_APP_ID_ENV}"`))
  assert.throws(
    () => parseConfig({ appIdEnv: 'MY_ID', appSecretEnv: 'MY_SECRET' }, { MY_ID: APP_ID, MY_SECRET: '  ' }),
    /missing bot credentials in env "MY_SECRET"/,
  )
})

test('the App ID must have the shape the long connection requires', () => {
  assert.throws(() => parseConfig({}, { ...env, [DEFAULT_APP_ID_ENV]: 'cli_short' }), /invalid App ID.*cli_ followed by 16 hex digits/)
  assert.throws(() => parseConfig({}, { ...env, [DEFAULT_APP_ID_ENV]: 'cli_0123456789abcdeg' }), /invalid App ID/)
})

test('invalid values report the key name', () => {
  assert.throws(() => parseConfig(null, env), /invalid config: expected an object/)
  assert.throws(() => parseConfig([], env), /invalid config: expected an object/)
  const invalid = (input: unknown, key: string): void => {
    assert.throws(() => parseConfig(input, env), new RegExp(`invalid config "${key}"`))
  }
  invalid({ domain: 'feishu.cn' }, 'domain')
  invalid({ allowedUsers: 'ou_x' }, 'allowedUsers')
  invalid({ allowedUsers: ['ou_a', 7] }, 'allowedUsers')
  invalid({ allowedUsers: ['ou_a', ' '] }, 'allowedUsers')
  invalid({ connectTimeoutMs: 0 }, 'connectTimeoutMs')
  invalid({ sendTimeoutMs: 1.5 }, 'sendTimeoutMs')
  invalid({ sendIntervalMs: -1 }, 'sendIntervalMs')
  invalid({ appIdEnv: '' }, 'appIdEnv')
})

test('allowedUsers entries are trimmed and deduplicated; markdown is only true for true', () => {
  const parsed = parseConfig({ allowedUsers: [' ou_a ', 'ou_a', 'ou_b'], markdown: 'yes' }, env)
  assert.deepEqual(parsed.allowedUsers, ['ou_a', 'ou_b'])
  assert.equal(parsed.markdown, false)
  assert.equal(parseConfig({ markdown: true }, env).markdown, true)
  assert.equal(parseConfig({ domain: 'lark' }, env).domain, 'lark')
})

test('the parsed config is frozen and never contains unknown keys', () => {
  const parsed = parseConfig({ provider: 'x', allowedUsers: ['ou_a'] }, env)
  assert.ok(Object.isFrozen(parsed))
  assert.ok(Object.isFrozen(parsed.allowedUsers))
  assert.equal('provider' in parsed, false)
})
