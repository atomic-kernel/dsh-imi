// 宿主安装里的上游声明文件（dsh-web-app 的 presets/*.patch.yml、cua.patch.yml）：
// 按安装锚点定位、按 loader 方言解析（`!!js` 标量保留为 { __jsExpr }，由宿主 loader 求值）。
// presets 与 cua 共用；零 DSH import。

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parse } from 'yaml'

import type { HostContext, LoaderEntry } from './host.js'

function safe<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

/** 按宿主 include 的方言解析一份 patch yml：`!!js` 不求值，保留为 `{ __jsExpr }`。 */
export function parseLoaderYaml(text: string): unknown {
  return parse(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => ({ __jsExpr: value }) }],
  })
}

/**
 * 一份上游 patch yml 的唯一 `insert` 列表（`!!js` 不求值）；
 * 文档不是单元素数组或该项没有 insert 列表时回 undefined。
 */
export function readInsertRows(path: string): unknown[] | undefined {
  const patches = parseLoaderYaml(readFileSync(path, 'utf8'))
  const insert = Array.isArray(patches) && patches.length === 1
    ? (patches[0] as { insert?: unknown } | null)?.insert
    : undefined
  return Array.isArray(insert) ? insert : undefined
}

/**
 * 宿主安装锚点（定位装在哪的 DSH），按命中概率排序：
 * profileContext.installAnchor → DSH_INSTALL_DIR → 插件 baseUrl → loader 行。
 * 插件经 `dsh plugin add` 装进 profile 树，profile pnpm 里没有 dsh-web-app；dsh 进程内
 * 宿主有解析拦截可补上（research/dsh-profile-resolution.md），但裸 node 的测试链没有——
 * 所以第一锚点取宿主自己提供的 `profileContext`（profile boot 在 hostCtx 上 provide；
 * `installAnchor` = `<安装>/package.json`，dsh-shell-env 派生 DSH_INSTALL_DIR 用同一事实源），
 * 任何安装形态、进程内外都指向宿主自己的 yml。
 */
function installAnchors(ctx: HostContext): string[] {
  const anchors: string[] = []
  const profileContext = safe(
    () => (ctx as { get?: (name: string) => unknown }).get?.('profileContext'),
    undefined,
  ) as { installAnchor?: unknown } | undefined
  if (typeof profileContext?.installAnchor === 'string' && profileContext.installAnchor !== '') {
    anchors.push(profileContext.installAnchor)
  }
  const install = process.env.DSH_INSTALL_DIR
  if (typeof install === 'string' && install.trim() !== '') {
    anchors.push(join(install.trim(), 'package.json'))
  }
  if (typeof ctx.baseUrl === 'string' && ctx.baseUrl !== '') anchors.push(ctx.baseUrl)
  // 任意 dsh-base 行的安装相对锚（含 /node_modules/ 的 baseUrl）。
  for (const entry of safe<LoaderEntry[]>(() => [...ctx.loader.entries()], [])) {
    const base = entry?.parent?.tree?.ctx?.baseUrl
    if (typeof base === 'string' && base.includes('/node_modules/') && !anchors.includes(base)) anchors.push(base)
  }
  return anchors
}

/**
 * Resolve one file of the installed DSH (a package subpath such as
 * `@deepseek-ai/dsh-web-app/cua.patch.yml`): try every install anchor in order.
 * Returns undefined when none resolves the spec (a host without the package,
 * or an unexpected install layout).
 */
export function resolveDshFile(ctx: HostContext, spec: string): string | undefined {
  for (const anchor of installAnchors(ctx)) {
    try {
      return createRequire(anchor).resolve(spec)
    } catch {
      // next anchor
    }
  }
  return undefined
}
