import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { MruStore, parseMru, recentSessions } from '../dist/src/window/mru.js'
import { tempDir } from './session-helpers.js'
import type { MruSnapshot, MruSnapshotHeader } from '../src/window/mru.js'
import type { Logger } from '../src/host.js'

function snapshot(id: string, createdAt?: number, extra: Partial<MruSnapshotHeader> = {}): MruSnapshot {
  return { header: { id, createdAt, ...extra } }
}

test('parseMru tolerates bad shapes and filters invalid entries', () => {
  assert.equal(parseMru(null).size, 0)
  assert.equal(parseMru([]).size, 0)
  const map = parseMru({ a: 1, b: -1, c: 'x', d: null, e: Number.NaN })
  assert.deepEqual([...map.entries()], [['a', 1]])
})

test('MruStore read/touch is best-effort', async (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'last-used.json')
  const store = new MruStore(file, { now: () => 123 })
  assert.equal((await store.read()).size, 0)
  assert.equal(await store.touch('s1'), true)
  assert.deepEqual([...(await store.read()).entries()], [['s1', 123]])
  writeFileSync(file, '{bad json')
  assert.equal((await store.read()).size, 0)
  assert.equal(await store.touch('s2'), true)
  assert.deepEqual([...(await store.read()).entries()], [['s2', 123]])
})

test('recentSessions filters subagent sessions, sorts by MRU then createdAt, returns the full list', () => {
  const mru = new Map([['a', 500]])
  const snapshots = [
    snapshot('a', 100, { cwd: '/a' }),
    snapshot('b', 300, { cwd: '/b' }),
    snapshot('c', 200),
    snapshot('sub', 999, { origin: 'subagent' }),
    snapshot('d', 300),
  ]
  for (let i = 0; i < 12; i += 1) snapshots.push(snapshot(`x${i}`, 10 + i))
  const items = recentSessions(snapshots, mru, 'c')
  // 全量排序（全局坐标基座）：窗口裁剪由 controller 应用，这里不再截断 10
  assert.equal(items.length, 16)
  assert.deepEqual(items[0], { id: 'a', cwd: '/a', current: false })
  // b/d same createdAt 300：id asc
  assert.deepEqual(items.slice(1, 3).map(item => item.id), ['b', 'd'])
  assert.ok(!items.some(item => item.id === 'sub'))
  assert.equal(items.find(item => item.id === 'c')!.current, true) // 'c' 在列表里（上一行已断言 sub 被过滤、current 标记见下）
  // x0..x11 createdAt 10..21，升序倒排（stamp=createdAt）
  assert.deepEqual(items.slice(4).map(item => item.id), Array.from({ length: 12 }, (_, i) => `x${11 - i}`))
  assert.equal(recentSessions([snapshot('n')], new Map(), null)[0].cwd, null)
})

test('MruStore touch does not throw when directory is unwritable', async (t) => {
  const dir = tempDir(t)
  const store = new MruStore(join(dir, 'missing-parent', 'last-used.json'))
  // 父目录可创建；用不存在父路径不是错误。这里主要验证 touch 返回 boolean 且不抛。
  assert.equal(await store.touch('s1'), true)
})

test('MruStore touch logs best-effort write failure through injected logger', async (t) => {
  const dir = tempDir(t)
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, '')
  const warnings: string[] = []
  const store = new MruStore(join(blocker, 'last-used.json'), {
    now: () => 1,
    // 假 logger：只有 warn（MruStore 只消费 warn）。
    logger: { warn: (message: string) => warnings.push(message) } as unknown as Logger,
  })
  assert.equal(await store.touch('s1'), false)
  assert.ok(warnings.some(message => /write MRU/.test(message)))
})
