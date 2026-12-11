import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCESS_MODES,
  DEFAULT_AUTH_DIR,
  expandPath,
  normalizeAllowedUser,
  parseBackendConfig,
} from '../src/config.mjs'

const HOME = '/home/tester'
const CWD = '/work/repo'

test('defaults: self-only, empty allowlist, 30s send timeout, auth dir under home', () => {
  const config = parseBackendConfig({}, { home: HOME, cwd: CWD })
  assert.equal(config.authDir, `${HOME}/.dsh-imi/whatsapp-auth`)
  assert.equal(config.accessMode, ACCESS_MODES.selfOnly)
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.sendTimeoutMs, 30000)
  assert.equal('webVersion' in config, false)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.allowedUsers))
  assert.equal(DEFAULT_AUTH_DIR, '~/.dsh-imi/whatsapp-auth')
})

test('authDir expands ~ and resolves relative paths', () => {
  assert.equal(expandPath('~/.x', { home: HOME, cwd: CWD }), `${HOME}/.x`)
  assert.equal(expandPath('~', { home: HOME, cwd: CWD }), HOME)
  assert.equal(expandPath('relative/auth', { home: HOME, cwd: CWD }), `${CWD}/relative/auth`)
  assert.equal(
    parseBackendConfig({ authDir: '~/auth' }, { home: HOME, cwd: CWD }).authDir,
    `${HOME}/auth`,
  )
})

test('allowedUsers normalizes phones, PN JIDs, LID and c.us aliases; dedupes', () => {
  const config = parseBackendConfig({
    accessMode: 'allowlist',
    allowedUsers: [
      '+8613800138000',
      '8613800138000@s.whatsapp.net',
      '987654321098765@lid',
      '1112223333@c.us',
    ],
  }, { home: HOME, cwd: CWD })
  assert.deepEqual(config.allowedUsers, [
    '8613800138000@s.whatsapp.net',
    '987654321098765@lid',
    '1112223333@s.whatsapp.net',
  ])
  assert.equal(normalizeAllowedUser('+8613800138000'), '8613800138000@s.whatsapp.net')
  assert.equal(normalizeAllowedUser('x@example.com'), null)
})

test('strict mode/allowedUsers combinations', () => {
  assert.throws(
    () => parseBackendConfig({ accessMode: 'allowlist' }),
    /allowedUsers.*non-empty/,
  )
  assert.throws(
    () => parseBackendConfig({ accessMode: 'self-only', allowedUsers: ['8613800138000'] }),
    /allowedUsers.*only valid with accessMode "allowlist"/,
  )
  assert.throws(
    () => parseBackendConfig({ accessMode: 'open', allowedUsers: ['8613800138000'] }),
    /allowedUsers.*only valid with accessMode "allowlist"/,
  )
  const open = parseBackendConfig({ accessMode: 'open' })
  assert.deepEqual(open.allowedUsers, [])
  const allow = parseBackendConfig({ accessMode: 'allowlist', allowedUsers: ['8613800138000'] })
  assert.equal(allow.allowedUsers.length, 1)
})

test('allowedUsers null is never treated as an empty list', () => {
  for (const accessMode of ['self-only', 'allowlist', 'open']) {
    assert.throws(
      () => parseBackendConfig({ accessMode, allowedUsers: null }),
      /"allowedUsers"/,
    )
  }
})

test('invalid config values fail without echoing values', () => {
  assert.throws(() => parseBackendConfig(null), /expected an object/)
  assert.throws(() => parseBackendConfig([]), /expected an object/)
  assert.throws(() => parseBackendConfig({ accessMode: 'private' }), /"accessMode"/)
  assert.throws(() => parseBackendConfig({ authDir: '' }), /"authDir"/)
  assert.throws(() => parseBackendConfig({ authDir: 'a\0b' }), /"authDir"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: 'not-array' }), /"allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: null }), /"allowedUsers"/)
  assert.throws(() => parseBackendConfig({ allowedUsers: [42] }), /"allowedUsers"/)
  assert.throws(() => parseBackendConfig({ sendTimeoutMs: 0 }), /"sendTimeoutMs"/)
  assert.throws(() => parseBackendConfig({ sendTimeoutMs: 1.5 }), /"sendTimeoutMs"/)
  assert.throws(
    () => parseBackendConfig({ accessMode: 'allowlist', allowedUsers: ['bad-jid'] }),
    /"allowedUsers"/,
  )
  try {
    parseBackendConfig({ accessMode: 'allowlist', allowedUsers: ['8613800138000', 'bad'] })
  } catch (error) {
    assert.equal(error.message.includes('8613800138000'), false)
    assert.equal(error.message.includes('bad'), false)
  }
})

test('webVersion is optional and validated', () => {
  const config = parseBackendConfig({ webVersion: [2, 3000, 1023223821] })
  assert.deepEqual(config.webVersion, [2, 3000, 1023223821])
  assert.ok(Object.isFrozen(config.webVersion))
  assert.throws(() => parseBackendConfig({ webVersion: [0, 1, 2] }), /"webVersion"/)
  assert.throws(() => parseBackendConfig({ webVersion: [2, 3] }), /"webVersion"/)
  assert.throws(() => parseBackendConfig({ webVersion: [2, -1, 3] }), /"webVersion"/)
  assert.throws(() => parseBackendConfig({ webVersion: '2.3000.1' }), /"webVersion"/)
})

test('outboundQuote only tolerates none; unknown keys ignored', () => {
  assert.equal('outboundQuote' in parseBackendConfig({ outboundQuote: 'none' }), false)
  assert.throws(() => parseBackendConfig({ outboundQuote: 'last-input' }), /"outboundQuote"/)
  const config = parseBackendConfig({ backend: 'whatsapp', provider: 'x', allowedUsers: [] })
  assert.equal(config.accessMode, 'self-only')
})
