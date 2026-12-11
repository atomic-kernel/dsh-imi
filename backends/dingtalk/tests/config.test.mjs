import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_CLIENT_ID_ENV,
  DEFAULT_CLIENT_SECRET_ENV,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  parseBackendConfig,
} from '../src/config.mjs'
import { DEFAULT_API_BASE_URL } from '../src/api.mjs'

const env = {
  DSH_IMI_DINGTALK_CLIENT_ID: 'client-id-1',
  DSH_IMI_DINGTALK_CLIENT_SECRET: 'client-secret-1',
}

test('config: defaults and frozen shape', () => {
  const config = parseBackendConfig({}, { env })
  assert.equal(config.clientId, 'client-id-1')
  assert.equal(config.clientSecret, 'client-secret-1')
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS)
  assert.equal(config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
  assert.equal(config.apiBaseUrl, `${DEFAULT_API_BASE_URL}/`)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.allowedUsers))
  assert.equal(DEFAULT_CLIENT_ID_ENV, 'DSH_IMI_DINGTALK_CLIENT_ID')
  assert.equal(DEFAULT_CLIENT_SECRET_ENV, 'DSH_IMI_DINGTALK_CLIENT_SECRET')
})

test('config: custom env names and explicit values', () => {
  const custom = {
    ID_ENV: '  custom-id  ',
    SECRET_ENV: '  custom-secret  ',
  }
  const config = parseBackendConfig({
    clientIdEnv: 'ID_ENV',
    clientSecretEnv: 'SECRET_ENV',
    allowedUsers: ['staff-1', 42, 'staff-1', ' staff-2 '],
    sendTimeoutMs: 1000,
    connectTimeoutMs: 2000,
    apiBaseUrl: 'https://api.dingtalk.com',
    unknownKey: 'ignored',
    outboundQuote: 'none',
  }, { env: custom })
  assert.equal(config.clientId, 'custom-id')
  assert.equal(config.clientSecret, 'custom-secret')
  assert.deepEqual(config.allowedUsers, ['staff-1', '42', 'staff-2'])
  assert.equal(config.sendTimeoutMs, 1000)
  assert.equal(config.connectTimeoutMs, 2000)
  assert.equal(config.apiBaseUrl, 'https://api.dingtalk.com/')
})

test('config: missing credentials name the env variable but do not echo values', () => {
  assert.throws(
    () => parseBackendConfig({}, { env: {} }),
    /missing clientId in env "DSH_IMI_DINGTALK_CLIENT_ID"/,
  )
  assert.throws(
    () => parseBackendConfig({}, { env: { DSH_IMI_DINGTALK_CLIENT_ID: 'only-id' } }),
    /missing clientSecret in env "DSH_IMI_DINGTALK_CLIENT_SECRET"/,
  )
  assert.throws(
    () => parseBackendConfig({}, {
      env: { DSH_IMI_DINGTALK_CLIENT_ID: '   ', DSH_IMI_DINGTALK_CLIENT_SECRET: 'secret-value' },
    }),
    (error) => !error.message.includes('secret-value'),
  )
})

test('config: invalid raw / env names / allowedUsers / timeouts fail fast', () => {
  assert.throws(() => parseBackendConfig(null, { env }), /expected an object/)
  assert.throws(
    () => parseBackendConfig({ clientIdEnv: '' }, { env }),
    /invalid config "clientIdEnv"/,
  )
  assert.throws(
    () => parseBackendConfig({ allowedUsers: 'staff-1' }, { env }),
    /invalid config "allowedUsers"/,
  )
  assert.throws(
    () => parseBackendConfig({ allowedUsers: null }, { env }),
    /invalid config "allowedUsers"/,
  )
  assert.throws(
    () => parseBackendConfig({ allowedUsers: ['   '] }, { env }),
    /invalid config "allowedUsers"/,
  )
  assert.throws(
    () => parseBackendConfig({ allowedUsers: [null] }, { env }),
    /invalid config "allowedUsers"/,
  )
  assert.throws(
    () => parseBackendConfig({ allowedUsers: [0] }, { env }),
    /invalid config "allowedUsers"/,
  )
  for (const value of [0, -1, 1.5, '1000', null]) {
    assert.throws(
      () => parseBackendConfig({ sendTimeoutMs: value }, { env }),
      /invalid config "sendTimeoutMs"/,
    )
    assert.throws(
      () => parseBackendConfig({ connectTimeoutMs: value }, { env }),
      /invalid config "connectTimeoutMs"/,
    )
  }
})

test('config: apiBaseUrl must be a trusted DingTalk HTTPS URL', () => {
  for (const value of [
    'http://api.dingtalk.com',
    'https://evil.example.com',
    'https://user:pass@api.dingtalk.com',
    'https://api.dingtalk.com/?x=1',
    'https://api.dingtalk.com/#fragment',
    'https://api.dingtalk.com:8443',
    'not a url',
    null,
  ]) {
    assert.throws(
      () => parseBackendConfig({ apiBaseUrl: value }, { env }),
      /invalid config "apiBaseUrl"/,
      `expected ${value} to be rejected`,
    )
  }
  const config = parseBackendConfig({ apiBaseUrl: 'https://open.dingtalk.com' }, { env })
  assert.equal(config.apiBaseUrl, 'https://open.dingtalk.com/')
  assert.throws(
    () => parseBackendConfig({ apiBaseUrl: 'https://evil.example.com' }, {
      env: { ...env, DSH_IMI_DINGTALK_CLIENT_SECRET: 'do-not-echo-this' },
    }),
    (error) => !error.message.includes('do-not-echo-this'),
  )
})

test('config: outboundQuote is none-only and does not silently ignore last-input', () => {
  assert.doesNotThrow(() => parseBackendConfig({ outboundQuote: 'none' }, { env }))
  assert.throws(
    () => parseBackendConfig({ outboundQuote: 'last-input' }, { env }),
    /only "none" is supported/,
  )
  assert.throws(
    () => parseBackendConfig({ outboundQuote: false }, { env }),
    /only "none" is supported/,
  )
})
