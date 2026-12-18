import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_CLIENT_ID_ENV,
  DEFAULT_CLIENT_SECRET_ENV,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  USER_NAME_ENV,
  parseConfig,
} from '../src/config.js'

const env = { [DEFAULT_CLIENT_ID_ENV]: 'dingabcdefgh', [DEFAULT_CLIENT_SECRET_ENV]: 's3cret-value' }

test('defaults: credentials from the default environment variables, everything else default', () => {
  const config = parseConfig({}, env)
  assert.equal(config.clientId, 'dingabcdefgh')
  assert.equal(config.clientSecret, 's3cret-value')
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
  assert.equal(config.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS)
  assert.equal(config.markdown, false)
  assert.ok(Object.isFrozen(config))
})

test('the default environment variable names are the agreed ones', () => {
  assert.equal(DEFAULT_CLIENT_ID_ENV, 'DSH_IMI_DINGTALK_ID')
  assert.equal(DEFAULT_CLIENT_SECRET_ENV, 'DSH_IMI_DINGTALK_SECRET')
  assert.equal(USER_NAME_ENV, 'DSH_IMI_DINGTALK_USER_NAME')
})

test('botName is read from its environment variable and trimmed; unset or blank means null; the value is never validated', () => {
  assert.equal(parseConfig({}, env).botName, null)
  for (const value of ['', '   ', '\t\n']) {
    assert.equal(parseConfig({}, { ...env, [USER_NAME_ENV]: value }).botName, null, JSON.stringify(value))
  }
  assert.equal(parseConfig({}, { ...env, [USER_NAME_ENV]: '  小助手  ' }).botName, '小助手')
  // 含正则特殊字符、@ 或很长的名字都原样保留：写错时只是不剔除。
  for (const value of ['a.b+c(测试)', '[x]', '@bot', 'x'.repeat(500)]) {
    const config = parseConfig({}, { ...env, [USER_NAME_ENV]: value })
    assert.equal(config.botName, value)
    assert.equal(config.clientId, 'dingabcdefgh')
  }
})

test('custom environment variable names are honoured and values are trimmed', () => {
  const config = parseConfig(
    { clientIdEnv: 'MY_ID', clientSecretEnv: 'MY_SECRET' },
    { MY_ID: '  id  ', MY_SECRET: ' secret ' },
  )
  assert.equal(config.clientId, 'id')
  assert.equal(config.clientSecret, 'secret')
})

test('a missing credential fails naming the variable, never the value', () => {
  assert.throws(
    () => parseConfig({}, { [DEFAULT_CLIENT_ID_ENV]: 'dingabcdefgh' }),
    (error: unknown) => {
      assert.match(String(error), new RegExp(`missing clientSecret in env "${DEFAULT_CLIENT_SECRET_ENV}"`))
      assert.ok(!String(error).includes('dingabcdefgh'))
      return true
    },
  )
  assert.throws(() => parseConfig({}, { ...env, [DEFAULT_CLIENT_ID_ENV]: '   ' }), /missing clientId in env/)
})

test('invalid environment variable names and unknown keys', () => {
  assert.throws(() => parseConfig({ clientIdEnv: '' }, env), /invalid config "clientIdEnv"/)
  assert.throws(() => parseConfig({ clientSecretEnv: 42 }, env), /invalid config "clientSecretEnv"/)
  // 未知键与核心键被忽略。
  const config = parseConfig({ backend: 'dingtalk', provider: 'x', apiBaseUrl: 'https://evil.example' }, env)
  assert.equal(config.clientId, 'dingabcdefgh')
})

test('allowedUsers must be an array of non-empty strings; entries are trimmed and deduplicated', () => {
  assert.deepEqual(parseConfig({ allowedUsers: [' b ', 'a', 'b'] }, env).allowedUsers, ['b', 'a'])
  assert.throws(() => parseConfig({ allowedUsers: 'staff_1' }, env), /invalid config "allowedUsers"/)
  assert.throws(() => parseConfig({ allowedUsers: ['ok', ''] }, env), /invalid config "allowedUsers"/)
  assert.throws(() => parseConfig({ allowedUsers: ['ok', 7] }, env), /invalid config "allowedUsers"/)
})

test('timeouts must be positive integers within the timer limit', () => {
  assert.equal(parseConfig({ connectTimeoutMs: 2_147_483_647, sendTimeoutMs: 1 }, env).sendTimeoutMs, 1)
  for (const key of ['connectTimeoutMs', 'sendTimeoutMs']) {
    for (const value of [0, -1, 1.5, '1000', 2_147_483_648]) {
      assert.throws(() => parseConfig({ [key]: value }, env), new RegExp(`invalid config "${key}"`), `${key}=${String(value)}`)
    }
    // null 与「未设置」同样处理，取默认值。
    const withNull = parseConfig({ connectTimeoutMs: null, sendTimeoutMs: null }, env)
    assert.equal(withNull.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
    assert.equal(withNull.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS)
  }
})

test('markdown is only true for the boolean true', () => {
  assert.equal(parseConfig({ markdown: true }, env).markdown, true)
  assert.equal(parseConfig({ markdown: 'true' }, env).markdown, false)
  assert.equal(parseConfig({ markdown: 1 }, env).markdown, false)
})

test('a non-object config is rejected', () => {
  for (const input of [null, [], 'x', undefined]) {
    assert.throws(() => parseConfig(input, env), /invalid config: expected an object/)
  }
})
