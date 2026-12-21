// 入站媒体暂存（media.md §4.4；backend-contract §16 stage）：backend 把平台下载流交给 stage，
// 核心逐 chunk 落盘 + fsync 后返回绝对路径，放进气泡的 file 部件；入库（或丢弃）后由核心删除。
//
// 目录：~/.dsh-imi/inbound/<进程 uuid>/——多个 bot 进程共用 ~/.dsh-imi，每进程一个子目录互不干扰；
// 不带会话 id（backend 不知道会话 id，且暂存发生在会话可能尚未创建时）。进程目录首次 stage 时建，
// shutdown 时在 backend.stop() 之后整目录删（cleanup，在途 stage 不会再重建文件）；崩溃残留不做
// 清扫、不设 TTL（AGENTS.md：不做恢复 / 清理类可靠性功能，与 DSH 自己的 attachments/v1/tmp 同性质）。
// 只有核心写磁盘：backend 不写、不删（backends/README §8）。

import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { StageFn } from '../backends.js'

/** 核心的入站暂存面：createRuntime 创建，经 start context 把 stage 注入 backend。 */
export interface Stage {
  stage: StageFn
  /** 删掉气泡里合法 path 部件（file / image.path）的暂存文件；容忍非数组与畸形部件，永不抛。 */
  discardStaged(...bubbles: readonly unknown[]): void
  /** 进程目录整体删除（幂等；目录不存在时 no-op）；之后 stage() reject。 */
  cleanup(): Promise<void>
}

/** 文件名叶子：只取 basename、去掉路径分隔符与 NUL、限长（只服务 ls 调试；显示名随部件的 name 单独传给核心）。 */
function leaf(name: unknown): string {
  return basename(String(name ?? '')).replace(/[/\\\u0000]/gu, '_').slice(0, 100) || 'file'
}

/**
 * @param opts.dir - 进程目录；缺省 `~/.dsh-imi/inbound/<进程 uuid>`，测试传临时目录
 * @returns stage / discardStaged / cleanup
 */
export function createStage(opts: { dir?: string } = {}): Stage {
  const dir = opts.dir ?? join(homedir(), '.dsh-imi', 'inbound', randomUUID())
  let closed = false

  async function stage(name: string, data: AsyncIterable<Uint8Array>): Promise<string> {
    if (closed) throw new Error('dsh-imi: stage closed')
    // lazy mkdir：没有入站媒体的进程不留空目录。
    await mkdir(dir, { recursive: true })
    const file = join(dir, `${randomUUID()}-${leaf(name)}`)
    const handle = await open(file, 'wx', 0o600)
    try {
      for await (const chunk of data) await handle.write(chunk)
      await handle.sync()
    } catch (error) {
      // 不留半写文件：关闭并删除后把原因抛给 backend（它按平台下载失败处理）。
      await handle.close().catch(() => {})
      await rm(file, { force: true }).catch(() => {})
      throw error
    }
    await handle.close()
    return file
  }

  function discardStaged(...bubbles: readonly unknown[]): void {
    for (const bubble of bubbles) {
      if (!Array.isArray(bubble)) continue
      for (const part of bubble) {
        if (part === null || typeof part !== 'object') continue
        const { type, path } = part as { type?: unknown; path?: unknown }
        if ((type !== 'file' && type !== 'image') || typeof path !== 'string') continue
        try {
          rmSync(path, { force: true }) // force：已删 / 不存在不是错误
        } catch {
          // 永不抛（合同 §2 input 永不 reject）：删不掉的残留随 shutdown 的 cleanup 一起消失。
        }
      }
    }
  }

  async function cleanup(): Promise<void> {
    closed = true
    await rm(dir, { recursive: true, force: true })
  }

  return { stage, discardStaged, cleanup }
}
