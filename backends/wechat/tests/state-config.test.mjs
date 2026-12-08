import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseBackendConfig } from '../src/config.mjs'
import {
  createStateStore,
  readTokenFile,
  writeTokenFile,
} from '../src/state.mjs'
import {
  makeTempDir,
  silentLogger,
} from './helpers.mjs'

test('config: defaults expand ~ and resolve relative paths', () => {
  const config = parseBackendConfig({}, { home: '/home/imi', cwd: '/work' })
  assert.equal(config.tokenFile, '/home/imi/.dsh-imi/wechat.json')
  assert.equal(config.stateFile, '/home/imi/.dsh-imi/wechat-state.json')
  assert.deepEqual(config.allowedUsers, [])
  assert.equal(config.outboundQuote, 'none')
  assert.equal(config.longPollTimeoutMs, 35_000)
  assert.equal(config.sendTimeoutMs, 30_000)
  assert.equal(config.baseUrl, undefined)
})

test('config: explicit values, dedupe, baseUrl and unknown keys', () => {
  const config = parseBackendConfig({
    tokenFile: 'creds/wechat.json',
    stateFile: '~/state.json',
    allowedUsers: [' u1 ', 'u1', 'u2'],
    outboundQuote: 'none',
    longPollTimeoutMs: 123,
    sendTimeoutMs: 456,
    baseUrl: 'https://ilinkai.weixin.qq.com',
    unknownKey: 'ignored',
    provider: 'deepseek-official',
  }, { home: '/home/imi', cwd: '/work' })

  assert.equal(config.tokenFile, '/work/creds/wechat.json')
  assert.equal(config.stateFile, '/home/imi/state.json')
  assert.deepEqual(config.allowedUsers, ['u1', 'u2'])
  assert.equal(config.longPollTimeoutMs, 123)
  assert.equal(config.sendTimeoutMs, 456)
  assert.equal(config.baseUrl, 'https://ilinkai.weixin.qq.com/')
})

test('config: invalid keys fail with the key name', () => {
  assert.throws(
    () => parseBackendConfig(null),
    /invalid config/,
  )
  assert.throws(
    () => parseBackendConfig({ allowedUsers: 'u1' }),
    /"allowedUsers"/,
  )
  assert.throws(
    () => parseBackendConfig({ allowedUsers: [' '] }),
    /"allowedUsers"/,
  )
  assert.throws(
    () => parseBackendConfig({ outboundQuote: 'last-input' }),
    /"outboundQuote"/,
  )
  assert.throws(
    () => parseBackendConfig({ tokenFile: 123 }),
    /"tokenFile"/,
  )
  assert.throws(
    () => parseBackendConfig({ stateFile: '' }),
    /"stateFile"/,
  )
  assert.throws(
    () => parseBackendConfig({ longPollTimeoutMs: 0 }),
    /"longPollTimeoutMs"/,
  )
  assert.throws(
    () => parseBackendConfig({ sendTimeoutMs: 1.5 }),
    /"sendTimeoutMs"/,
  )
  assert.throws(
    () => parseBackendConfig({ baseUrl: 'http://ilinkai.weixin.qq.com/' }),
    /"baseUrl"/,
  )
  assert.throws(
    () => parseBackendConfig({ baseUrl: 'https://evil.example/' }),
    /"baseUrl"/,
  )
})

test('state: token file round-trip is atomic, 0600, and readable', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'nested', 'wechat.json')
  const saved = await writeTokenFile(file, {
    botToken: 'bot-token',
    botId: 'bot-1',
    accountId: 'bot-1',
    ownerUserId: 'owner-1',
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    loggedInAt: '2026-12-07T00:00:00.000Z',
  })
  assert.equal(saved.botToken, 'bot-token')

  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(raw, {
    botToken: 'bot-token',
    botId: 'bot-1',
    accountId: 'bot-1',
    ownerUserId: 'owner-1',
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    loggedInAt: '2026-12-07T00:00:00.000Z',
  })
  assert.equal((await stat(file)).mode & 0o777, 0o600)

  const loaded = await readTokenFile(file)
  assert.equal(loaded.botToken, 'bot-token')
  assert.equal(loaded.botId, 'bot-1')
  assert.equal(loaded.baseUrl, 'https://ilinkai.weixin.qq.com/')
})

test('state: token file errors mention login and never echo values', async (t) => {
  const dir = await makeTempDir(t)
  const missing = join(dir, 'missing.json')
  await assert.rejects(
    readTokenFile(missing),
    (error) => error.code === 'TOKEN_MISSING' && error.message.includes('login script'),
  )

  const corrupt = join(dir, 'corrupt.json')
  await writeFile(corrupt, '{not json')
  await assert.rejects(
    readTokenFile(corrupt),
    (error) => error.code === 'TOKEN_INVALID',
  )

  const incomplete = join(dir, 'incomplete.json')
  await writeFile(incomplete, JSON.stringify({ botToken: 'secret-only' }))
  await assert.rejects(
    readTokenFile(incomplete),
    (error) => error.code === 'TOKEN_INVALID' && !error.message.includes('secret-only'),
  )
})

test('state store: missing/corrupt file degrades to empty state with a warning', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'state.json')
  const logger = silentLogger()
  const store = createStateStore({ filePath: file, logger })

  assert.deepEqual(await store.load(), { getUpdatesBuf: '', seen: [] })
  assert.equal(logger.entries.length, 0)

  await writeFile(file, '{bad json')
  assert.deepEqual(await store.load(), { getUpdatesBuf: '', seen: [] })
  assert.ok(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('corrupt')))
})

test('state store: cursor/seen round-trip, cap and mode', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'nested', 'state.json')
  const store = createStateStore({ filePath: file })
  const ids = Array.from({ length: 505 }, (_, index) => `id-${index}`)

  await store.save({ getUpdatesBuf: 'cursor-1', seen: ids })
  await store.flush()

  const loaded = await store.load()
  assert.equal(loaded.getUpdatesBuf, 'cursor-1')
  assert.equal(loaded.seen.length, 500)
  assert.equal(loaded.seen[0], 'id-5')
  assert.equal(loaded.seen.at(-1), 'id-504')
  assert.equal((await stat(file)).mode & 0o777, 0o600)

  await store.save({ getUpdatesBuf: 'cursor-2', seen: ['a', 'b'] })
  assert.deepEqual(await store.load(), { getUpdatesBuf: 'cursor-2', seen: ['a', 'b'] })
})

test('state store: concurrent saves serialize to the last snapshot', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'state.json')
  const store = createStateStore({ filePath: file })
  await Promise.all([
    store.save({ getUpdatesBuf: 'a', seen: ['1'] }),
    store.save({ getUpdatesBuf: 'b', seen: ['1', '2'] }),
    store.save({ getUpdatesBuf: 'c', seen: ['1', '2', '3'] }),
  ])
  assert.deepEqual(await store.load(), {
    getUpdatesBuf: 'c',
    seen: ['1', '2', '3'],
  })
})
