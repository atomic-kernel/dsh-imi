import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_APP_ID_ENV, DEFAULT_APP_SECRET_ENV, DEFAULT_SEND_TIMEOUT_MS, parseConfig } from '../src/config.js'

const env = { DSH_IMI_QQ_APP_ID: ' 123456 ', DSH_IMI_QQ_APP_SECRET: ' s3cret ' }

test('config: defaults', () => {
  const config = parseConfig({}, env)
  assert.equal(config.appId, '123456')
  assert.equal(config.appSecret, 's3cret')
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS)
  assert.equal(config.markdown, false)
})

test('config: custom env names and core markdown key', () => {
  const config = parseConfig(
    { appIdEnv: 'MY_ID', appSecretEnv: 'MY_SECRET', markdown: true, allowedUsers: [' u1 ', 'u2'], sendTimeoutMs: 5000 },
    { MY_ID: 'id', MY_SECRET: 'secret' },
  )
  assert.equal(config.appId, 'id')
  assert.equal(config.appSecret, 'secret')
  assert.equal(config.markdown, true)
  assert.deepEqual(config.allowedUsers, ['u1', 'u2'])
  assert.equal(config.sendTimeoutMs, 5000)
})

test('config: missing credentials name the environment variable', () => {
  assert.throws(() => parseConfig({}, { DSH_IMI_QQ_APP_ID: 'x' }), new RegExp(`missing bot credentials in env "${DEFAULT_APP_SECRET_ENV}"`))
  assert.throws(() => parseConfig({}, { DSH_IMI_QQ_APP_SECRET: 'x' }), new RegExp(`missing bot credentials in env "${DEFAULT_APP_ID_ENV}"`))
  assert.throws(() => parseConfig({}, { ...env, DSH_IMI_QQ_APP_ID: '   ' }), /missing bot credentials/)
})

test('config: invalid values name the key', () => {
  const valid = env
  const cases: Array<[unknown, RegExp]> = [
    [null, /invalid config: expected an object/],
    [[], /invalid config: expected an object/],
    [{ appIdEnv: '' }, /invalid config "appIdEnv": expected a non-empty string/],
    [{ appSecretEnv: 7 }, /invalid config "appSecretEnv"/],
    [{ allowedUsers: 'u1' }, /invalid config "allowedUsers": expected an array/],
    [{ allowedUsers: ['u1', ''] }, /invalid config "allowedUsers"/],
    [{ allowedUsers: [1] }, /invalid config "allowedUsers"/],
    [{ sendTimeoutMs: 0 }, /invalid config "sendTimeoutMs": expected a positive integer/],
    [{ sendTimeoutMs: 1.5 }, /invalid config "sendTimeoutMs"/],
    [{ markdown: 'yes' }, /invalid config "markdown": expected a boolean/],
  ]
  for (const [raw, expected] of cases) {
    assert.throws(() => parseConfig(raw, valid), expected, JSON.stringify(raw))
  }
})

test('config: unknown keys are ignored and the result is frozen', () => {
  const config = parseConfig({ backend: 'qq', outputIntervalSec: 3, connectTimeoutMs: 1, outboundQuote: 'none' }, env)
  assert.equal(config.appId, '123456')
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.allowedUsers))
})
