import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  PREF_FILE, PrefsStore, parseEffort, parseModel, parsePermission, resolveSettings,
} from '../dist/src/window/prefs.js'
import { tempDir } from './session-helpers.js'

test('parseModel requires a complete non-empty pair', () => {
  assert.deepEqual(parseModel({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })
  assert.equal(parseModel({ provider: 'p' }), undefined)
  assert.equal(parseModel({ provider: '', model: 'm' }), undefined)
  assert.equal(parseModel([]), undefined)
  assert.equal(parseEffort({ reasoningEffort: 'high' }), 'high')
  assert.equal(parsePermission({ permissionPreset: 'workspace-write' }), 'workspace-write')
})

test('resolveSettings priority: shared > profile > default effort=max, permission checked against names', () => {
  const defaults = {
    selection: { provider: 'dp', model: 'dm', reasoningEffort: 'low' },
    permissionPreset: 'danger-full-access',
    presetNames: ['workspace-write', 'danger-full-access'],
  }
  const config = { provider: 'cp', model: 'cm', reasoningEffort: 'medium', permissionPreset: 'workspace-write' }
  assert.deepEqual(resolveSettings({
    model: { provider: 'sp', model: 'sm' },
    effort: 'high',
    permission: 'danger-full-access',
  }, config, defaults), {
    model: { provider: 'sp', model: 'sm' },
    effort: 'high',
    permission: 'danger-full-access',
  })

  assert.deepEqual(resolveSettings({}, config, defaults), {
    model: { provider: 'cp', model: 'cm' },
    effort: 'medium',
    permission: 'workspace-write',
  })

  assert.deepEqual(resolveSettings({}, {}, defaults), {
    model: { provider: 'dp', model: 'dm' },
    effort: 'max',
    permission: 'danger-full-access',
  })

  // 未知 permission 跳过；半对 model 不参与。
  assert.deepEqual(resolveSettings({
    // @ts-expect-error 故意传半对 model（类型要求 provider/model 成对），验证不参与解析
    model: { provider: 'sp' },
    permission: 'unknown',
  }, {}, defaults), {
    model: { provider: 'dp', model: 'dm' },
    effort: 'max',
    permission: 'danger-full-access',
  })
})

test('PrefsStore reads missing/corrupt/partial files as missing fields', async (t) => {
  const dir = tempDir(t)
  const store = new PrefsStore(dir)
  assert.deepEqual(await store.readAll(), { model: undefined, effort: undefined, permission: undefined })

  writeFileSync(join(dir, PREF_FILE.model), '{bad json')
  writeFileSync(join(dir, PREF_FILE.effort), JSON.stringify({ reasoningEffort: 42 }))
  writeFileSync(join(dir, PREF_FILE.permission), JSON.stringify({ permissionPreset: '' }))
  assert.deepEqual(await store.readAll(), { model: undefined, effort: undefined, permission: undefined })

  writeFileSync(join(dir, PREF_FILE.model), JSON.stringify({ provider: 'p' }))
  writeFileSync(join(dir, PREF_FILE.effort), JSON.stringify({ reasoningEffort: 'high' }))
  assert.deepEqual(await store.readAll(), {
    model: undefined,
    effort: 'high',
    permission: undefined,
  })
})

test('PrefsStore writes each file in place, leaving only the preference files', async (t) => {
  const dir = tempDir(t)
  const store = new PrefsStore(dir)
  await store.writeModel({ provider: 'p', model: 'm' })
  await store.writeEffort('high')
  await store.writePermission('workspace-write')

  assert.deepEqual(await store.readAll(), {
    model: { provider: 'p', model: 'm' },
    effort: 'high',
    permission: 'workspace-write',
  })
  assert.deepEqual(readdirSync(dir).sort(), ['effort.json', 'model.json', 'permission.json'])
})

test('PrefsStore tolerates a concurrent read during writes: undefined or a complete value, never a reject', async (t) => {
  const dir = tempDir(t)
  const store = new PrefsStore(dir)
  await store.writeModel({ provider: 'p', model: 'm1' })
  const writes = Array.from({ length: 10 }, (_, i) => store.writeModel({ provider: 'p', model: `m${i}` }))
  const reads = Array.from({ length: 20 }, () => store.readAll())
  const [results] = await Promise.all([Promise.all(reads), Promise.all(writes)])
  for (const value of results) {
    assert.ok(value.model === undefined || (value.model.provider === 'p' && /^m\d+$/.test(value.model.model)))
  }
  const final = await store.readAll()
  assert.ok(final.model) // 上方并发写已结束，model 必有值
  assert.equal(final.model.provider, 'p')
  assert.match(final.model.model, /^m\d+$/)
})
