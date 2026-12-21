import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { resolveNewDirectory, startupCwd } from '../dist/src/window/cwd.js'
import { tempDir } from './session-helpers.js'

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

test('resolveNewDirectory resolves relative/absolute paths, creates missing dirs and expands ~', async (t) => {
  const root = tempDir(t)
  const cwd = join(root, 'cwd')
  const other = join(root, 'other')
  const home = join(root, 'home')
  mkdirSync(cwd)
  mkdirSync(other)
  mkdirSync(home)
  writeFileSync(join(root, 'file.txt'), '')

  assert.deepEqual(await resolveNewDirectory(undefined, cwd), { ok: true, cwd })
  assert.deepEqual(await resolveNewDirectory('', cwd), { ok: true, cwd })
  assert.deepEqual(await resolveNewDirectory(other, cwd), { ok: true, cwd: other })
  assert.deepEqual(await resolveNewDirectory('../other', cwd), { ok: true, cwd: other })

  // Existing file is not a usable working directory.
  assert.deepEqual(await resolveNewDirectory('../file.txt', cwd), {
    ok: false,
    path: join(root, 'file.txt'),
  })

  // Missing relative directory is created recursively.
  const missing = join(cwd, 'missing', 'nested')
  assert.deepEqual(await resolveNewDirectory('missing/nested', cwd), { ok: true, cwd: missing })
  assert.equal(existsSync(missing), true)

  // Leading ~ / ~/ expands to the injected home, then gets created.
  assert.deepEqual(await resolveNewDirectory('~/projects/new', cwd, { home }), {
    ok: true,
    cwd: join(home, 'projects', 'new'),
  })
  assert.equal(existsSync(join(home, 'projects', 'new')), true)
  assert.deepEqual(await resolveNewDirectory('~', cwd, { home }), { ok: true, cwd: home })

  // ~user and embedded ~ stay literal (then resolve relative to cwd).
  assert.deepEqual(await resolveNewDirectory('~other/x', cwd, { home }), {
    ok: true,
    cwd: join(cwd, '~other', 'x'),
  })
})
