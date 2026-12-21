// 入站媒体暂存 stage（media.md §4.4）：写入 / 消毒命名 / 失败不留半写文件 / closed reject /
// discardStaged 只删合法 path 部件且永不抛 / cleanup 幂等 / 进程目录 lazy 创建。全部用临时目录。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { createStage } from '../dist/src/input/stage.js'

function tempDir(t: { after(fn: () => unknown): unknown }): string {
  const dir = mkdtempSync(join(tmpdir(), 'imi-stage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function* chunks(...parts: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield part
}

test('stage: writes every chunk to <dir>/<uuid>-<leaf> and returns the absolute path', async (t) => {
  const dir = tempDir(t)
  const stage = createStage({ dir })
  const path = await stage.stage('report.pdf', chunks(Uint8Array.from([1, 2]), Uint8Array.from([3])))
  assert.equal(dirname(path), dir)
  assert.match(basename(path), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-report\.pdf$/u)
  assert.deepEqual([...readFileSync(path)], [1, 2, 3])
  assert.equal(readdirSync(dir).length, 1)
})

test('stage: the name is sanitised to a basename leaf without separators, capped in length', async (t) => {
  const dir = tempDir(t)
  const stage = createStage({ dir })
  const path = await stage.stage('../../etc/passwd\\x\u0000y', chunks(Uint8Array.of(9)))
  assert.equal(basename(path).slice(37), 'passwd_x_y')
  assert.equal(dirname(path), dir) // 仍落在进程目录里，不被 ../ 带走
  const long = await stage.stage(`${'a'.repeat(300)}.txt`, chunks(Uint8Array.of(1)))
  assert.equal(basename(long).slice(37).length, 100)
  const empty = await stage.stage('', chunks(Uint8Array.of(1)))
  assert.equal(basename(empty).slice(37), 'file')
})

test('stage: a failing stream rejects and leaves no half-written file behind', async (t) => {
  const dir = tempDir(t)
  const stage = createStage({ dir })
  async function* broken(): AsyncIterable<Uint8Array> {
    yield Uint8Array.from([1, 2, 3])
    throw new Error('download broke')
  }
  await assert.rejects(stage.stage('a.bin', broken()), /download broke/)
  assert.deepEqual(readdirSync(dir), [])
})

test('stage: the process directory is created lazily and stage() rejects after cleanup', async (t) => {
  const root = tempDir(t)
  const dir = join(root, 'inbound', 'proc-1')
  const stage = createStage({ dir })
  assert.equal(existsSync(dir), false) // 没有入站媒体的进程不留空目录
  const path = await stage.stage('a', chunks(Uint8Array.of(1)))
  assert.equal(existsSync(path), true)
  await stage.cleanup()
  assert.equal(existsSync(dir), false)
  await assert.rejects(stage.stage('b', chunks(Uint8Array.of(1))), /stage closed/)
})

test('stage: cleanup is idempotent and a no-op when the directory does not exist', async (t) => {
  const root = tempDir(t)
  const stage = createStage({ dir: join(root, 'never-created') })
  await stage.cleanup()
  await stage.cleanup()
  assert.deepEqual(readdirSync(root), [])
})

test('discardStaged: removes file / image.path parts only, never throws on garbage or missing files', (t) => {
  const root = tempDir(t)
  const file = join(root, 'f.bin')
  const image = join(root, 'i.png')
  writeFileSync(file, 'f')
  writeFileSync(image, 'i')
  const { discardStaged } = createStage({ dir: join(root, 'proc') })
  discardStaged(
    [{ type: 'file', path: file }],
    [{ type: 'image', path: image }, { type: 'text', text: 'keep' }, { type: 'image', data: Uint8Array.of(1) }],
  )
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(image), false)
  assert.deepEqual(readdirSync(root), []) // 只动了两个暂存文件（proc 目录 lazy，仍未创建）
  // 信任边界上的畸形值：非数组、未知部件、不存在的路径都不抛。
  discardStaged('not a bubble', null, 42, undefined, [{ type: 'bogus', path: file }, { type: 'file', path: join(root, 'missing') }])
  assert.deepEqual(readdirSync(root), [])
})
