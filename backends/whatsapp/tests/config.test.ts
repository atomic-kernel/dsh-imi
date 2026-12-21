import assert from 'node:assert/strict'
import test from 'node:test'
import { CREDENTIALS_ENV, credentialsText, LOGIN_COMMAND, normalizeAllowedUser, parseBackendConfig } from '../src/config.js'

test('config: 默认 allowedUsers 为空，配置里只有这一个键', () => {
  const config = parseBackendConfig({})
  assert.deepEqual(config.allowedUsers, [])
  assert.deepEqual(Object.keys(config), ['allowedUsers'])
})

test('config: 名单项归一成 JID', () => {
  assert.equal(normalizeAllowedUser('8613800138000'), '8613800138000@s.whatsapp.net')
  assert.equal(normalizeAllowedUser('+8613800138000'), '8613800138000@s.whatsapp.net')
  assert.equal(normalizeAllowedUser(' 15551234567 '), '15551234567@s.whatsapp.net')
  assert.equal(normalizeAllowedUser('15551234567@s.whatsapp.net'), '15551234567@s.whatsapp.net')
  assert.equal(normalizeAllowedUser('15551234567@C.US'), '15551234567@s.whatsapp.net')
  assert.equal(normalizeAllowedUser('123456789012@lid'), '123456789012@lid')
  for (const invalid of ['', 'abc', '123', '+0123', '12345@g.us', '12345@hosted.lid', 'a@b.com', 42, null, undefined]) {
    assert.equal(normalizeAllowedUser(invalid), null, String(invalid))
  }
})

test('config: allowedUsers 去重并保持顺序', () => {
  const config = parseBackendConfig({ allowedUsers: ['+15551234567', '123456789012@lid', '15551234567@s.whatsapp.net'] })
  assert.deepEqual(config.allowedUsers, ['15551234567@s.whatsapp.net', '123456789012@lid'])
})

test('config: 不合法的名单项报错，错误带键名且不回显那一项', () => {
  assert.throws(
    () => parseBackendConfig({ allowedUsers: ['15551234567@s.whatsapp.net', 'not-a-jid-secret'] }),
    (error: unknown) => error instanceof Error && error.message.includes('"allowedUsers"') && !error.message.includes('secret'),
  )
  assert.throws(() => parseBackendConfig({ allowedUsers: [42] }), /"allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: null }), /"allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: '15551234567' }), /"allowedUsers"/)
})

test('config: 配置不是对象时报错', () => {
  assert.throws(() => parseBackendConfig(null), /配置无效/)
  assert.throws(() => parseBackendConfig([]), /配置无效/)
  assert.throws(() => parseBackendConfig('x'), /配置无效/)
})

test('config: 未知键（包括核心的键和旧的凭据目录键）被忽略，返回的配置已冻结', () => {
  const config = parseBackendConfig({ backend: 'whatsapp', markdown: true, model: 'x', allowedUsers: [] })
  assert.deepEqual(Object.keys(config), ['allowedUsers'])
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.allowedUsers))
})

test('config: 凭据环境变量的名称是 DSH_IMI_WHATSAPP_CREDENTIALS', () => {
  assert.equal(CREDENTIALS_ENV, 'DSH_IMI_WHATSAPP_CREDENTIALS')
  assert.equal(LOGIN_COMMAND, 'node dist/backends/whatsapp/login/login.js')
})

test('config: 环境变量未设置或只有空白时抛错，信息含变量名、原因和登录命令', () => {
  for (const env of [{}, { [CREDENTIALS_ENV]: '' }, { [CREDENTIALS_ENV]: '  \n ' }]) {
    assert.throws(
      () => credentialsText(env),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(CREDENTIALS_ENV) &&
        error.message.includes('未设置') &&
        error.message.includes(LOGIN_COMMAND),
      JSON.stringify(env),
    )
  }
})

test('config: 设置了环境变量时原样返回它的内容', () => {
  assert.equal(credentialsText({ [CREDENTIALS_ENV]: ' {"creds":{},"keys":{}} ' }), ' {"creds":{},"keys":{}} ')
})
