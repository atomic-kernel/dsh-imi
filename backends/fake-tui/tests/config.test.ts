import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_PASSWORD_ENV, DEFAULT_USERNAME_ENV, parseConfig } from '../src/config.js'

const BASE = { server: '127.0.0.1:7474' }
const ENV = { DSH_IMI_USERNAME: 'dshbot', DSH_IMI_PASSWORD: 'botpass1234' }

test('config: defaults and the parsed shape', () => {
  assert.deepEqual(parseConfig(BASE, ENV), {
    host: '127.0.0.1',
    port: 7474,
    username: 'dshbot',
    password: 'botpass1234',
    allowedUsers: [],
  })
  assert.equal(DEFAULT_USERNAME_ENV, 'DSH_IMI_USERNAME')
  assert.equal(DEFAULT_PASSWORD_ENV, 'DSH_IMI_PASSWORD')
})

test('config: unknown and core keys are ignored, custom env names are honoured', () => {
  const parsed = parseConfig(
    { ...BASE, backend: 'fake-tui', markdown: true, outboundQuote: 'none', usernameEnv: 'U', passwordEnv: 'P' },
    { U: 'dshbot', P: 'secret' },
  )
  assert.equal(parsed.password, 'secret')
})

test('config: every invalid key is reported by name', () => {
  const cases: [unknown, RegExp][] = [
    [null, /expected an object/],
    [[], /expected an object/],
    [{ server: 'bad' }, /"server"/],
    [{ server: '127.0.0.1:0' }, /"server"/],
    [{ ...BASE, usernameEnv: '' }, /"usernameEnv"/],
    [{ ...BASE, passwordEnv: 3 }, /"passwordEnv"/],
    [{ ...BASE, allowedUsers: 'alice' }, /"allowedUsers"/],
    [{ ...BASE, allowedUsers: ['alice', ' '] }, /"allowedUsers"/],
    [{ ...BASE, allowedUsers: [7] }, /"allowedUsers"/],
  ]
  for (const [raw, expected] of cases) {
    assert.throws(() => parseConfig(raw, ENV), (error: unknown) => error instanceof Error && expected.test(error.message))
  }
})

test('config: missing credentials name the environment variable, not the value', () => {
  assert.throws(
    () => parseConfig(BASE, { DSH_IMI_USERNAME: 'dshbot' }),
    (error: unknown) => error instanceof Error && error.message.includes('"DSH_IMI_PASSWORD"') && !error.message.includes('botpass'),
  )
  assert.throws(() => parseConfig(BASE, {}), /"DSH_IMI_USERNAME"/)
  assert.throws(() => parseConfig(BASE, { DSH_IMI_USERNAME: 'Dshbot', DSH_IMI_PASSWORD: 'x' }), /invalid bot username.*"DSH_IMI_USERNAME"/)
})

test('config: allowedUsers are trimmed and de-duplicated', () => {
  const parsed = parseConfig({ ...BASE, allowedUsers: [' alice ', 'bob', 'alice'] }, ENV)
  assert.deepEqual(parsed.allowedUsers, ['alice', 'bob'])
})
