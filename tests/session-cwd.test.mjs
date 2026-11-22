import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { resolveNewDirectory, startupCwd } from '../src/window/cwd.mjs'
import { tempDir } from './session-helpers.mjs'

test('startupCwd finds nearest git worktree root (.git directory)', (t) => {
  const root = tempDir(t)
  mkdirSync(join(root, '.git'))
  mkdirSync(join(root, 'a', 'b'), { recursive: true })
  assert.equal(startupCwd(join(root, 'a', 'b')), root)
  assert.equal(startupCwd(root), root)
})

test('startupCwd accepts linked worktree/submodule .git file', (t) => {
  const root = tempDir(t)
  writeFileSync(join(root, '.git'), 'gitdir: /elsewhere\n')
  mkdirSync(join(root, 'sub'), { recursive: true })
  assert.equal(startupCwd(join(root, 'sub')), root)
})

test('startupCwd falls back to the launch directory outside git', (t) => {
  const root = tempDir(t)
  const sub = join(root, 'plain', 'dir')
  mkdirSync(sub, { recursive: true })
  assert.equal(startupCwd(sub), sub)
})

test('resolveNewDirectory resolves relative/absolute/literal paths and checks directories', async (t) => {
  const root = tempDir(t)
  const cwd = join(root, 'cwd')
  const other = join(root, 'other')
  mkdirSync(cwd)
  mkdirSync(other)
  writeFileSync(join(root, 'file.txt'), '')

  assert.deepEqual(await resolveNewDirectory(undefined, cwd), { ok: true, cwd })
  assert.deepEqual(await resolveNewDirectory('', cwd), { ok: true, cwd })
  assert.deepEqual(await resolveNewDirectory(other, cwd), { ok: true, cwd: other })
  assert.deepEqual(await resolveNewDirectory('../other', cwd), { ok: true, cwd: other })
  assert.deepEqual(await resolveNewDirectory('../file.txt', cwd), {
    ok: false,
    path: join(root, 'file.txt'),
  })
  assert.deepEqual(await resolveNewDirectory('missing', cwd), {
    ok: false,
    path: join(cwd, 'missing'),
  })

  // ~ 不被展开：作为字面目录名相对当前 cwd。
  assert.deepEqual(await resolveNewDirectory('~/missing', cwd), {
    ok: false,
    path: join(cwd, '~', 'missing'),
  })
})
