import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_SEEN_IDS, createStateStore } from '../src/state.mjs'
import { silentLogger } from './helpers.mjs'

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-telegram-state-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('state: missing file loads as empty', async (t) => {
  const dir = await tempDir(t)
  const store = createStateStore({ filePath: join(dir, 'nested', 'state.json') })
  assert.deepEqual(await store.load(), { cursor: null, seen: [] })
})

test('state: save/load roundtrip is atomic and mode 0600', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'nested', 'state.json')
  const store = createStateStore({ filePath: file })
  await store.save({ cursor: 42, seen: [40, 41] })
  assert.deepEqual(await store.load(), { cursor: 42, seen: [40, 41] })

  const parsed = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(parsed, { cursor: 42, seen: [40, 41] })
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal((await stat(join(dir, 'nested'))).mode & 0o777, 0o700)

  const names = await readdir(join(dir, 'nested'))
  assert.deepEqual(names, ['state.json'])
})

test('state: cursor 0 is valid', async (t) => {
  const dir = await tempDir(t)
  const store = createStateStore({ filePath: join(dir, 'state.json') })
  await store.save({ cursor: 0, seen: [0] })
  assert.deepEqual(await store.load(), { cursor: 0, seen: [0] })
})

test('state: corrupt files degrade to empty state with a warning', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'state.json')
  const logger = silentLogger()
  const store = createStateStore({ filePath: file, logger })

  await writeFile(file, 'not json', 'utf8')
  assert.deepEqual(await store.load(), { cursor: null, seen: [] })

  await writeFile(file, JSON.stringify({ cursor: -1, seen: [] }), 'utf8')
  assert.deepEqual(await store.load(), { cursor: null, seen: [] })

  await writeFile(file, JSON.stringify({ cursor: 1, seen: ['x'] }), 'utf8')
  assert.deepEqual(await store.load(), { cursor: null, seen: [] })

  assert.ok(logger.entries.filter((entry) => entry.level === 'warn').length >= 3)
})

test('state: seen list is bounded and save calls are serialized', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'state.json')
  const logger = silentLogger()
  const store = createStateStore({ filePath: file, logger, maxSeen: 3 })

  await Promise.all([
    store.save({ cursor: 1, seen: [1, 2] }),
    store.save({ cursor: 5, seen: [1, 2, 3, 4, 5] }),
  ])
  await store.flush()
  assert.deepEqual(await store.load(), { cursor: 5, seen: [3, 4, 5] })

  await store.save({ cursor: 6, seen: [0, 1, 2, 3, 4, 5, 6] })
  assert.deepEqual(await store.load(), { cursor: 6, seen: [4, 5, 6] })
  assert.equal(MAX_SEEN_IDS > 3, true)
})

test('state: invalid save values are rejected', async (t) => {
  const dir = await tempDir(t)
  const store = createStateStore({ filePath: join(dir, 'state.json') })
  await assert.rejects(store.save({ cursor: -1, seen: [] }), /cursor/)
  await assert.rejects(store.save({ cursor: 1, seen: ['bad'] }), /seen/)
  assert.throws(() => createStateStore({ filePath: '' }), /filePath/)
  assert.throws(
    () => createStateStore({ filePath: join(dir, 'state.json'), maxSeen: 0 }),
    /maxSeen/,
  )
})
