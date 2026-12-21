import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_BASE_URL } from '../src/api.js'
import { CREDENTIALS_ENV, parseBackendConfig, parseCredentials } from '../src/config.js'

const RAW = {
  bot_token: 'secret-bot-token',
  ilink_bot_id: 'bot@im.bot',
  ilink_user_id: 'owner@im.wechat',
  baseurl: 'https://ilinkai.weixin.qq.com/',
}
const value = (overrides: Record<string, unknown> = {}): string => JSON.stringify({ ...RAW, ...overrides })

test('config: allowedUsers is validated, trimmed and deduplicated', () => {
  const config = parseBackendConfig({ allowedUsers: [' a@im.wechat ', 'b@im.wechat', 'a@im.wechat'] })
  assert.deepEqual(config.allowedUsers, ['a@im.wechat', 'b@im.wechat'])
  assert.deepEqual(parseBackendConfig({}).allowedUsers, [])
  assert.equal(Object.isFrozen(config), true)
  assert.equal(Object.isFrozen(config.allowedUsers), true)
  assert.throws(() => parseBackendConfig({ allowedUsers: 'a' }), /invalid config "allowedUsers": expected an array of non-empty user id strings/)
  assert.throws(() => parseBackendConfig({ allowedUsers: ['a', 1] }), /invalid config "allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: ['  '] }), /invalid config "allowedUsers"/)
})

test('config: wrong types name the offending key; unknown keys, the removed credentialsFile and core keys are ignored', () => {
  assert.throws(() => parseBackendConfig(null), /dsh-imi wechat: invalid config: expected an object/)
  assert.throws(() => parseBackendConfig([]), /invalid config: expected an object/)
  for (const credentialsFile of ['~/.dsh-imi/wechat.json', 42]) {
    const config = parseBackendConfig({ credentialsFile, markdown: true, backend: 'wechat', anything: 'else' })
    assert.deepEqual(config.allowedUsers, [])
  }
})

test('config: the credentials JSON of the login script parses into frozen credentials', () => {
  const parsed = parseCredentials(value())
  assert.deepEqual({ ...parsed }, {
    botToken: 'secret-bot-token', botId: 'bot@im.bot', ownerUserId: 'owner@im.wechat', baseUrl: 'https://ilinkai.weixin.qq.com/',
  })
  assert.equal(Object.isFrozen(parsed), true)
})

test('config: fields are trimmed, surrounding whitespace is tolerated, an omitted baseurl gets the default address, unknown fields are ignored', () => {
  const parsed = parseCredentials(`\n  ${value({ bot_token: '  tok  ', baseurl: 'https://ilinkai.weixin.qq.com?x=1#h', extra: 1 })}\n`)
  assert.equal(parsed.botToken, 'tok')
  assert.equal(parsed.baseUrl, DEFAULT_BASE_URL)
  assert.equal(parseCredentials(value({ baseurl: 'https://ilink2.wechat.com' })).baseUrl, 'https://ilink2.wechat.com/')
  assert.equal(parseCredentials(value({ baseurl: undefined })).baseUrl, DEFAULT_BASE_URL)
})

test('config: an unset or blank variable names the variable and the login command', () => {
  for (const input of [undefined, '', '   ']) {
    assert.throws(() => parseCredentials(input), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /环境变量 DSH_IMI_WECHAT_CREDENTIALS 未设置/)
      assert.ok(error.message.includes('node dist/backends/wechat/login/login.js'))
      return true
    })
  }
  assert.equal(CREDENTIALS_ENV, 'DSH_IMI_WECHAT_CREDENTIALS')
})

test('config: malformed JSON fails without echoing any part of the value', () => {
  const bad = ['{not json', '[]', 'null', '"text"', '42', `${value()}trailing`, `{"bot_token":"secret-bot-token",,}`]
  for (const input of bad) {
    assert.throws(() => parseCredentials(input), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /环境变量 DSH_IMI_WECHAT_CREDENTIALS 不是有效的凭据 JSON/)
      assert.equal(error.message.includes('secret-bot-token'), false, input)
      assert.equal(error.message.includes('owner@im.wechat'), false, input)
      assert.equal(error.cause, undefined)
      return true
    })
  }
})

test('config: missing or blank required fields are named; a baseurl that is present must be a trusted HTTPS address', () => {
  const names = (input: string): unknown => {
    try {
      parseCredentials(input)
    } catch (error) {
      return (error as Error).message
    }
    return assert.fail('expected parseCredentials to throw')
  }
  assert.match(names(JSON.stringify({ ilink_bot_id: 'b', ilink_user_id: 'o' })) as string, /缺少字段：bot_token/)
  assert.match(names(JSON.stringify({ bot_token: '  ', ilink_bot_id: 'b', ilink_user_id: 'o', baseurl: RAW.baseurl })) as string, /缺少字段：bot_token/)
  assert.match(names(JSON.stringify({ bot_token: 't', ilink_user_id: 'o', baseurl: RAW.baseurl })) as string, /缺少字段：ilink_bot_id/)
  assert.match(names(JSON.stringify({ bot_token: 't', ilink_bot_id: 'b' })) as string, /缺少字段：ilink_user_id/)
  for (const baseurl of ['https://evil.example.com/', 'http://ilinkai.weixin.qq.com/', 'https://ilinkai.weixin.qq.com:8443/', 'https://user:pw@ilinkai.weixin.qq.com/', '', '   ', null, 42, ['https://ilinkai.weixin.qq.com/']]) {
    const message = names(value({ baseurl })) as string
    assert.match(message, /baseurl 无效/, String(baseurl))
    assert.equal(message.includes('secret-bot-token'), false)
  }
})
