import test from 'node:test'
import assert from 'node:assert/strict'

import { parseBackendConfig } from '../src/config.mjs'

const ENV = {
  DSH_IMI_QQ_APP_ID: ' app-id ',
  DSH_IMI_QQ_APP_SECRET: 'secret-value',
  CUSTOM_QQ_ID: 'custom-id',
  CUSTOM_QQ_SECRET: 'custom-secret',
}

test('config: defaults, credentials from env, unknown keys ignored', () => {
  const config = parseBackendConfig(
    { backend: 'qq', model: 'deepseek-flash', somethingElse: true },
    ENV,
  )
  assert.equal(config.appId, 'app-id')
  assert.equal(config.appSecret, 'secret-value')
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.outboundQuote, 'none')
  assert.equal(config.connectTimeoutMs, 20_000)
  assert.equal(config.sendTimeoutMs, 30_000)
})

test('config: custom env names, allowlist and quote mode', () => {
  const config = parseBackendConfig(
    {
      appIdEnv: 'CUSTOM_QQ_ID',
      appSecretEnv: 'CUSTOM_QQ_SECRET',
      allowedUsers: [' openid-a ', 'openid-b'],
      outboundQuote: 'last-input',
      connectTimeoutMs: 120,
      sendTimeoutMs: 240,
    },
    ENV,
  )
  assert.equal(config.appId, 'custom-id')
  assert.equal(config.appSecret, 'custom-secret')
  assert.deepEqual(config.allowedUsers, ['openid-a', 'openid-b'])
  assert.equal(config.outboundQuote, 'last-input')
  assert.equal(config.connectTimeoutMs, 120)
  assert.equal(config.sendTimeoutMs, 240)
})

test('config: missing credentials throw without leaking the other secret', () => {
  assert.throws(
    () => parseBackendConfig({}, { DSH_IMI_QQ_APP_SECRET: 'super-secret' }),
    (error) => {
      assert.match(error.message, /DSH_IMI_QQ_APP_ID/)
      assert.equal(error.message.includes('super-secret'), false)
      return true
    },
  )
  assert.throws(
    () => parseBackendConfig({}, { DSH_IMI_QQ_APP_ID: 'app-only' }),
    /DSH_IMI_QQ_APP_SECRET/,
  )
  assert.throws(() => parseBackendConfig({ appIdEnv: '' }, ENV), /"appIdEnv"/)
})

test('config: invalid backend keys fail with the key name', () => {
  assert.throws(() => parseBackendConfig('nope', ENV), /invalid config/)
  assert.throws(() => parseBackendConfig([], ENV), /invalid config/)
  assert.throws(
    () => parseBackendConfig({ allowedUsers: 'openid' }, ENV),
    /"allowedUsers"/,
  )
  assert.throws(
    () => parseBackendConfig({ allowedUsers: [''] }, ENV),
    /"allowedUsers"/,
  )
  assert.throws(
    () => parseBackendConfig({ outboundQuote: 'always' }, ENV),
    /"outboundQuote"/,
  )
  assert.throws(
    () => parseBackendConfig({ connectTimeoutMs: 0 }, ENV),
    /"connectTimeoutMs"/,
  )
  assert.throws(
    () => parseBackendConfig({ sendTimeoutMs: '30' }, ENV),
    /"sendTimeoutMs"/,
  )
})

test('config: null config still reports missing credentials', () => {
  assert.throws(() => parseBackendConfig(null, {}), /missing bot credentials/)
})
