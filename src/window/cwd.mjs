// 窗口 cwd：启动时找最近 git worktree root；/new 路径展开 ~、按字面解析并创建目录。
// 零 DSH import；不展开环境变量/shell，不读 cwd 配置。

import { existsSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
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

/** Expand only a leading `~` / `~/`; `~user` and embedded `~` stay literal. */
export function expandHome(pathArg, home = homedir()) {
  const arg = typeof pathArg === 'string' ? pathArg : ''
  if (arg === '~') return home
  if (arg.startsWith('~/') || arg.startsWith('~\\')) return join(home, arg.slice(2))
  return arg
}

/**
 * 解析、校验并按需创建 `/new` 目录。
 * - 空参数使用当前窗口 cwd；
 * - 支持开头 `~` / `~/`（不展开 `~user`、环境变量或 shell）；
 * - 相对路径按窗口 cwd 解析；
 * - 目录不存在时递归创建；目标已是文件或创建失败时返回失败。
 * 失败时返回解析后的绝对路径，input 用 `目录不存在：<path>` 原文回显。
 * @param {string|undefined} pathArg
 * @param {string} windowCwd 当前窗口 cwd（绝对路径）
 * @param {{home?: string}} [options] home 注入（测试用）
 * @returns {Promise<{ok:true,cwd:string}|{ok:false,path:string}>}
 */
export async function resolveNewDirectory(pathArg, windowCwd, { home = homedir() } = {}) {
  const arg = typeof pathArg === 'string' ? pathArg.trim() : ''
  const target = arg === ''
    ? resolve(windowCwd)
    : resolve(windowCwd, expandHome(arg, home))

  try {
    const info = await stat(target)
    return info.isDirectory() ? { ok: true, cwd: target } : { ok: false, path: target }
  } catch {
    // Missing directory is the normal /new case: create it below.
  }

  try {
    await mkdir(target, { recursive: true })
    const info = await stat(target)
    if (info.isDirectory()) return { ok: true, cwd: target }
  } catch {
    // Permission denied / parent is a file / concurrent removal: report the path.
  }
  return { ok: false, path: target }
}
