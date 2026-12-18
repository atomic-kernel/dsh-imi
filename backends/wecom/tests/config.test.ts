import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_BOT_ID_ENV, DEFAULT_SECRET_ENV, parseBackendConfig } from '../src/config.js'

const env = { DSH_IMI_WECOM_BOT_ID: ' bot-1 ', DSH_IMI_WECOM_SECRET: 'secret-1' }

test('config: defaults', () => {
  const config = parseBackendConfig({}, env)
  assert.equal(config.botId, 'bot-1') // trimmed
  assert.equal(config.secret, 'secret-1')
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.botName, null)
  assert.equal(config.wsUrl, null)
  assert.ok(Object.isFrozen(config))
})

test('config: default and custom environment variable names', () => {
  assert.equal(DEFAULT_BOT_ID_ENV, 'DSH_IMI_WECOM_BOT_ID')
  assert.equal(DEFAULT_SECRET_ENV, 'DSH_IMI_WECOM_SECRET')
  const config = parseBackendConfig({ botIdEnv: 'MY_ID', secretEnv: 'MY_SECRET' }, { MY_ID: 'b', MY_SECRET: 's' })
  assert.equal(config.botId, 'b')
  assert.equal(config.secret, 's')
})

test('config: missing credentials name the variable, never the value', () => {
  assert.throws(() => parseBackendConfig({}, { ...env, DSH_IMI_WECOM_BOT_ID: '  ' }), /missing bot id in env "DSH_IMI_WECOM_BOT_ID"/)
  assert.throws(() => parseBackendConfig({}, { DSH_IMI_WECOM_BOT_ID: 'b' }), /missing secret in env "DSH_IMI_WECOM_SECRET"/)
  assert.throws(
    () => parseBackendConfig({ botIdEnv: 'X' }, { ...env, X: undefined }),
    (error: unknown) => /missing bot id in env "X"/.test(String(error)) && !String(error).includes('secret-1'),
  )
})

test('config: allowedUsers must be an array of non-empty strings', () => {
  assert.deepEqual(parseBackendConfig({ allowedUsers: ['u1', ' u2 '] }, env).allowedUsers, ['u1', 'u2'])
  assert.throws(() => parseBackendConfig({ allowedUsers: null }, env), /invalid config "allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: 'u1' }, env), /invalid config "allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: ['u1', 42] }, env), /invalid config "allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: [''] }, env), /invalid config "allowedUsers"/)
})

test('config: botName is a non-empty single-line string or unset', () => {
  assert.equal(parseBackendConfig({ botName: ' DSH 助手 ' }, env).botName, 'DSH 助手')
  assert.equal(parseBackendConfig({ botName: null }, env).botName, null)
  assert.throws(() => parseBackendConfig({ botName: '' }, env), /invalid config "botName"/)
  assert.throws(() => parseBackendConfig({ botName: 'a\nb' }, env), /invalid config "botName"/)
  assert.throws(() => parseBackendConfig({ botName: 42 }, env), /invalid config "botName"/)
})

test('config: wsUrl must be wss:// without credentials', () => {
  assert.equal(parseBackendConfig({ wsUrl: 'wss://example.com/ws' }, env).wsUrl, 'wss://example.com/ws')
  assert.equal(parseBackendConfig({ wsUrl: null }, env).wsUrl, null)
  assert.throws(() => parseBackendConfig({ wsUrl: 'ws://example.com' }, env), /invalid config "wsUrl"/)
  assert.throws(() => parseBackendConfig({ wsUrl: 'wss://user:pass@example.com' }, env), /invalid config "wsUrl"/)
  assert.throws(() => parseBackendConfig({ wsUrl: 'not a url' }, env), /invalid config "wsUrl"/)
})

test('config: unknown keys and non-object configs', () => {
  const config = parseBackendConfig({ markdown: true, anything: 1 }, env)
  assert.equal('markdown' in config, false)
  assert.throws(() => parseBackendConfig([], env), /invalid config: expected an object/)
  assert.throws(() => parseBackendConfig(null, env), /invalid config: expected an object/)
})
