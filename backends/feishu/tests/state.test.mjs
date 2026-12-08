import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createStateStore } from '../src/state.mjs'
import {
  emit,
  makeTempDir,
  receiveEvent,
  silentLogger,
  startHarness,
  waitFor,
} from './helpers.mjs'

test('state: missing and corrupt files degrade to an empty list with a warning', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'state.json')
  const logger = silentLogger()
  const store = createStateStore({ filePath: file, logger })

  assert.deepEqual(await store.load(), [])
  assert.equal(logger.entries.length, 0)

  await writeFile(file, '{bad json')
  assert.deepEqual(await store.load(), [])
  assert.ok(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('corrupt')))

  await writeFile(file, JSON.stringify({ seen: 'not-an-array' }))
  assert.deepEqual(await store.load(), [])
})

test('state: seen ids round-trip atomically with mode 0600 and a cap', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'nested', 'feishu-state.json')
  const store = createStateStore({ filePath: file })
  const ids = Array.from({ length: 1005 }, (_, index) => `om-${index}`)

  await store.save(ids)
  await store.flush()

  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(raw.seen.length, 1000)
  assert.equal(raw.seen[0], 'om-5')
  assert.equal(raw.seen.at(-1), 'om-1004')
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.deepEqual(await store.load(), raw.seen)

  await store.save(['om-a', 'om-a', '', 123, 'om-b'])
  assert.deepEqual(await store.load(), ['om-a', 'om-b'])
  assert.equal((await stat(file)).mode & 0o777, 0o600)
})

test('state: concurrent saves serialize to the last snapshot', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'state.json')
  const store = createStateStore({ filePath: file })
  await Promise.all([
    store.save(['1']),
    store.save(['1', '2']),
    store.save(['1', '2', '3']),
  ])
  assert.deepEqual(await store.load(), ['1', '2', '3'])
})

test('state: runtime persists accepted ids on stop and dedupes after restart', async (t) => {
  const dir = await makeTempDir(t)
  const file = join(dir, 'nested', 'feishu-state.json')

  const firstStore = createStateStore({ filePath: file })
  const first = await startHarness(t, { state: firstStore })
  emit(first.fake, receiveEvent({ messageId: 'om-persisted', text: 'first run' }))
  assert.deepEqual(first.core, ['first run'])
  await first.runtime.stop()

  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(saved.seen, ['om-persisted'])
  assert.equal((await stat(file)).mode & 0o777, 0o600)

  const secondStore = createStateStore({ filePath: file })
  const second = await startHarness(t, { state: secondStore })
  emit(second.fake, receiveEvent({ messageId: 'om-persisted', text: 'duplicate' }))
  emit(second.fake, receiveEvent({ messageId: 'om-new', text: 'new' }))
  await waitFor(() => second.core.length === 1)
  assert.deepEqual(second.core, ['new'])
})
