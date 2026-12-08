import test from 'node:test'
import assert from 'node:assert/strict'

import { expandPath, parseBackendConfig } from '../src/config.mjs'

const ENV = {
  DSH_IMI_FEISHU_APP_ID: ' cli_app ',
  DSH_IMI_FEISHU_APP_SECRET: 'secret-value',
  CUSTOM_FEISHU_ID: 'custom-id',
  CUSTOM_FEISHU_SECRET: 'custom-secret',
}

const PATHS = { home: '/home/imi', cwd: '/work' }

test('config: defaults, env credentials and ignored unknown keys', () => {
  const config = parseBackendConfig(
    { backend: 'feishu', model: 'deepseek-flash', somethingElse: true },
    ENV,
    PATHS,
  )
  assert.equal(config.appId, 'cli_app')
  assert.equal(config.appSecret, 'secret-value')
  assert.equal(config.domain, 'feishu')
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.outboundQuote, 'none')
  assert.equal(config.stateFile, '/home/imi/.dsh-imi/feishu-state.json')
  assert.equal(config.connectTimeoutMs, 15_000)
  assert.equal(config.sendTimeoutMs, 30_000)
  assert.equal(config.sendIntervalMs, 250)
})

test('config: custom env names, lark domain, allowlist, quote mode and paths', () => {
  const config = parseBackendConfig(
    {
      appIdEnv: 'CUSTOM_FEISHU_ID',
      appSecretEnv: 'CUSTOM_FEISHU_SECRET',
      domain: 'lark',
      allowedUsers: [' ou-a ', 'ou-a', 'ou-b'],
      outboundQuote: 'last-input',
      stateFile: 'state/feishu.json',
      connectTimeoutMs: 120,
      sendTimeoutMs: 240,
      sendIntervalMs: 0,
    },
    ENV,
    PATHS,
  )
  assert.equal(config.appId, 'custom-id')
  assert.equal(config.appSecret, 'custom-secret')
  assert.equal(config.domain, 'lark')
  assert.deepEqual(config.allowedUsers, ['ou-a', 'ou-b'])
  assert.equal(config.outboundQuote, 'last-input')
  assert.equal(config.stateFile, '/work/state/feishu.json')
  assert.equal(config.connectTimeoutMs, 120)
  assert.equal(config.sendTimeoutMs, 240)
  assert.equal(config.sendIntervalMs, 0)
})

test('config: missing credentials fail without leaking the other value', () => {
  assert.throws(
    () => parseBackendConfig({}, { DSH_IMI_FEISHU_APP_SECRET: 'super-secret' }, PATHS),
    (error) => {
      assert.match(error.message, /DSH_IMI_FEISHU_APP_ID/)
      assert.equal(error.message.includes('super-secret'), false)
      return true
    },
  )
  assert.throws(
    () => parseBackendConfig({}, { DSH_IMI_FEISHU_APP_ID: 'cli-only' }, PATHS),
    /DSH_IMI_FEISHU_APP_SECRET/,
  )
  assert.throws(
    () => parseBackendConfig({ appIdEnv: '' }, ENV, PATHS),
    /"appIdEnv"/,
  )
})

test('config: invalid backend keys fail with the key name', () => {
  const parse = (raw) => parseBackendConfig(raw, ENV, PATHS)
  assert.throws(() => parseBackendConfig('nope', ENV, PATHS), /invalid config/)
  assert.throws(() => parseBackendConfig([], ENV, PATHS), /invalid config/)
  assert.throws(() => parse({ domain: 'wechat' }), /"domain"/)
  assert.throws(() => parse({ allowedUsers: 'ou-a' }), /"allowedUsers"/)
  assert.throws(() => parse({ allowedUsers: [''] }), /"allowedUsers"/)
  assert.throws(() => parse({ outboundQuote: 'always' }), /"outboundQuote"/)
  assert.throws(() => parse({ stateFile: '' }), /"stateFile"/)
  assert.throws(() => parse({ stateFile: 'bad\0path' }), /"stateFile"/)
  assert.throws(() => parse({ connectTimeoutMs: 0 }), /"connectTimeoutMs"/)
  assert.throws(() => parse({ sendTimeoutMs: '30' }), /"sendTimeoutMs"/)
  assert.throws(() => parse({ sendIntervalMs: -1 }), /"sendIntervalMs"/)
})

test('config: null config still reports missing credentials', () => {
  assert.throws(() => parseBackendConfig(null, {}, PATHS), /missing bot credentials/)
})

test('config: expandPath handles ~, relative and NUL paths', () => {
  assert.equal(expandPath('~', PATHS), '/home/imi')
  assert.equal(expandPath('~/.dsh-imi/x.json', PATHS), '/home/imi/.dsh-imi/x.json')
  assert.equal(expandPath('relative/x.json', PATHS), '/work/relative/x.json')
  assert.equal(expandPath('/abs/x.json', PATHS), '/abs/x.json')
  assert.throws(() => expandPath('', PATHS), /non-empty/)
  assert.throws(() => expandPath('a\0b', PATHS), /NUL/)
})
