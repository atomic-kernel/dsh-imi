// slash 解析与参数小工具（design §6）。未 trim，和 dsh-tui parseCommandName 一致。

import { DEFAULT_THINKING_LINES } from '../output/format.js'

export const SLASH = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/

/**
 * @param text 完整用户气泡
 * @returns rawInput 含命令名后的分隔空白
 */
export function parseSlash(text: unknown): { name: string; rawInput: string } | null {
  if (typeof text !== 'string' || !text.startsWith('/')) return null
  const match = SLASH.exec(text)
  if (match === null) return null
  return { name: match[1] as string, rawInput: text.slice(match[0].length) }
}

/**
 * /show-tools、/show-tools-result：最后一个空白后的整数是行数，之前是正则。
 * 正则必须非空且可编译；行数必须是整数且 >= -1。
 * @param args 已 trim 的命令参数
 */
export function parseShowRule(args: string): { pattern: RegExp; maxLines: number } | null {
  const match = /\s+(-?\d+)\s*$/.exec(args)
  if (match === null) return null
  const source = args.slice(0, match.index).trim()
  if (source === '') return null
  const maxLines = Number(match[1])
  if (!Number.isInteger(maxLines) || maxLines < -1) return null
  try {
    return { pattern: new RegExp(source), maxLines }
  } catch {
    return null
  }
}

/**
 * /show-thinking：<on|off> 必填，行数可省略（省略时为 3）；行数整数且 >= -1。
 */
export function parseShowThinking(args: string): { enabled: boolean; maxLines: number } | null {
  const match = /^(on|off)(?:\s+(-?\d+))?$/.exec(args)
  if (match === null) return null
  const maxLines = match[2] === undefined ? DEFAULT_THINKING_LINES : Number(match[2])
  if (!Number.isInteger(maxLines) || maxLines < -1) return null
  return { enabled: match[1] === 'on', maxLines }
}

/**
 * /show-compact-summary：<行数> 必填，整数且 >= -1（-1 不限制，0 只显示头部）。
 */
export function parseLineLimit(args: string): number | null {
  if (!/^(-?\d+)$/.test(args)) return null
  const maxLines = Number(args)
  if (!Number.isInteger(maxLines) || maxLines < -1) return null
  return maxLines
}

/**
 * /output-interval：普通十进制，0..86400 含端点。
 */
export function parseOutputInterval(args: string): number | null {
  if (!/^\d+(\.\d+)?$/.test(args)) return null
  const sec = Number(args)
  if (!Number.isFinite(sec) || sec < 0 || sec > 86400) return null
  return sec
}
