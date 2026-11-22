// 窗口 cwd：启动时找最近 git worktree root；/new 路径按字面解析并校验目录。
// 零 DSH import；不展开 ~/环境变量/shell，不读 cwd 配置。

import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

/**
 * 默认启动 cwd：从启动目录向上找最近含 `.git`（目录或文件）的祖先；
 * 直到文件系统根仍没有则返回启动目录。按需求字面实现，不额外加 home 停止规则。
 * @param {string} [start]
 * @returns {string} 绝对路径
 */
export function startupCwd(start = process.cwd()) {
  const resolvedStart = resolve(start)
  let dir = resolvedStart
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolvedStart
    dir = parent
  }
}

/**
 * 解析并校验 `/new` 路径。`pathArg` 为空时使用当前窗口 cwd。
 * 失败时返回解析后的绝对路径，input 用 `目录不存在：<path>` 原文回显。
 * @param {string|undefined} pathArg
 * @param {string} windowCwd 当前窗口 cwd（绝对路径）
 * @returns {Promise<{ok:true,cwd:string}|{ok:false,path:string}>}
 */
export async function resolveNewDirectory(pathArg, windowCwd) {
  const arg = typeof pathArg === 'string' ? pathArg.trim() : ''
  const target = arg === '' ? resolve(windowCwd) : resolve(windowCwd, arg)
  try {
    const info = await stat(target)
    if (info.isDirectory()) return { ok: true, cwd: target }
  } catch {
    // 不存在/无权限/中间路径不是目录：统一按目录不存在处理。
  }
  return { ok: false, path: target }
}
