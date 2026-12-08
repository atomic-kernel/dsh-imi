import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_STATE_FILE,
  expandPath,
  parseBackendConfig,
} from '../src/config.mjs'

const TOKEN = '123456:TESTTOKEN_abcdefghijklmnopqrstuvwxyz'
const ENV_NAME = 'DSH_IMI_TELEGRAM_BOT_TOKEN'

function parse(raw = {}, env = { [ENV_NAME]: TOKEN }) {
  return parseBackendConfig(raw, {
    env,
    home: '/home/tester',
    cwd: '/work',
  })
}

test('config: defaults, token env name and path expansion', () => {
  const config = parse()
  assert.equal(config.token, TOKEN)
  assert.equal(config.botTokenEnv, ENV_NAME)
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.outboundQuote, 'none')
  assert.equal(config.stateFile, '/home/tester/.dsh-imi/telegram-state.json')
  assert.equal(config.baseUrl, 'https://api.telegram.org/')
  assert.equal(config.longPollTimeoutMs, 25_000)
  assert.equal(config.sendTimeoutMs, 30_000)
  assert.equal(config.sendLimitPerMinute, 15)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.allowedUsers))
})

test('config: custom token env name and explicit values', () => {
  const config = parse({
    botTokenEnv: 'MY_TG_TOKEN',
    allowedUsers: [123, '456', 123],
    outboundQuote: 'last-input',
    stateFile: 'relative/state.json',
    baseUrl: 'http://127.0.0.1:8081/',
    longPollTimeoutMs: 1000,
    sendTimeoutMs: 2000,
    sendLimitPerMinute: 30,
  }, { MY_TG_TOKEN: '999:custom' })
  assert.equal(config.token, '999:custom')
  assert.equal(config.botTokenEnv, 'MY_TG_TOKEN')
  assert.deepEqual(config.allowedUsers, ['123', '456'])
  assert.equal(config.outboundQuote, 'last-input')
  assert.equal(config.stateFile, '/work/relative/state.json')
  assert.equal(config.baseUrl, 'http://127.0.0.1:8081/')
  assert.equal(config.longPollTimeoutMs, 1000)
  assert.equal(config.sendTimeoutMs, 2000)
  assert.equal(config.sendLimitPerMinute, 30)
})

test('config: missing token names the env variable and never prints a value', () => {
  assert.throws(
    () => parse({}, {}),
    (error) => {
      assert.match(error.message, /missing bot token/)
      assert.match(error.message, new RegExp(ENV_NAME))
      return true
    },
  )
  assert.throws(() => parse({ botTokenEnv: 'EMPTY' }, { EMPTY: '   ' }), /missing bot token/)
})

test('config: malformed token is rejected without echoing it', () => {
  const bad = '123:has space'
  assert.throws(
    () => parse({}, { [ENV_NAME]: bad }),
    (error) => {
      assert.match(error.message, /invalid config "botTokenEnv"/)
      assert.equal(error.message.includes(bad), false)
      return true
    },
  )
})

test('config: invalid object and allowedUsers shapes are rejected', () => {
  assert.throws(() => parse(null), /expected an object/)
  assert.throws(() => parse([]), /expected an object/)
  assert.throws(() => parse({ allowedUsers: '123' }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: [0] }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: [-1] }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: ['@name'] }), /allowedUsers/)
  assert.throws(() => parse({ allowedUsers: [1.5] }), /allowedUsers/)
})

test('config: outboundQuote only accepts none or last-input', () => {
  assert.equal(parse({ outboundQuote: 'none' }).outboundQuote, 'none')
  assert.equal(parse({ outboundQuote: 'last-input' }).outboundQuote, 'last-input')
  assert.throws(() => parse({ outboundQuote: 'always' }), /outboundQuote/)
})

test('config: sendLimitPerMinute is bounded to 1..30', () => {
  assert.equal(parse({ sendLimitPerMinute: 1 }).sendLimitPerMinute, 1)
  assert.equal(parse({ sendLimitPerMinute: 30 }).sendLimitPerMinute, 30)
  assert.throws(() => parse({ sendLimitPerMinute: 0 }), /sendLimitPerMinute/)
  assert.throws(() => parse({ sendLimitPerMinute: 31 }), /sendLimitPerMinute/)
  assert.throws(() => parse({ sendLimitPerMinute: 1.5 }), /sendLimitPerMinute/)
})

test('config: timeouts must be positive integers', () => {
  assert.throws(() => parse({ longPollTimeoutMs: 0 }), /longPollTimeoutMs/)
  assert.throws(() => parse({ longPollTimeoutMs: '25' }), /longPollTimeoutMs/)
  assert.throws(() => parse({ sendTimeoutMs: -1 }), /sendTimeoutMs/)
})

test('config: base URL allows HTTPS and loopback HTTP only', () => {
  assert.equal(parse({ baseUrl: 'https://gateway.example/base' }).baseUrl,
    'https://gateway.example/base/')
  assert.equal(parse({ baseUrl: 'http://localhost:8081' }).baseUrl, 'http://localhost:8081/')
  assert.equal(parse({ baseUrl: 'http://127.0.0.1:8081' }).baseUrl, 'http://127.0.0.1:8081/')
  assert.throws(() => parse({ baseUrl: 'http://api.telegram.org/' }), /baseUrl/)
  assert.throws(() => parse({ baseUrl: 'ftp://api.telegram.org/' }), /baseUrl/)
  assert.throws(() => parse({ baseUrl: 'https://user:pass@api.telegram.org/' }), /baseUrl/)
  assert.throws(() => parse({ baseUrl: '' }), /baseUrl/)
})

test('config: stateFile must be a usable path', () => {
  assert.equal(parse({ stateFile: '~/x/y.json' }).stateFile, '/home/tester/x/y.json')
  assert.throws(() => parse({ stateFile: '' }), /stateFile/)
  assert.throws(() => parse({ stateFile: 'bad\0path' }), /stateFile/)
  assert.equal(DEFAULT_STATE_FILE, '~/.dsh-imi/telegram-state.json')
})

test('config: expandPath handles ~, ~/ and relative paths', () => {
  const options = { home: '/home/tester', cwd: '/work' }
  assert.equal(expandPath('~', options), '/home/tester')
  assert.equal(expandPath('~/a', options), '/home/tester/a')
  assert.equal(expandPath('a/b', options), '/work/a/b')
  assert.equal(expandPath('/abs/a', options), '/abs/a')
  assert.throws(() => expandPath('', options), TypeError)
  assert.throws(() => expandPath('a\0b', options), TypeError)
})
