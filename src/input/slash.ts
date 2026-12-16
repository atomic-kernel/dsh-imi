// slash 解析与参数小工具（design §6）。未 trim，和 dsh-tui parseCommandName 一致。

import { DEFAULT_THINKING_LINES, DEFAULT_THINKING_WIDTH, MIN_WIDTH } from '../output/format.js'
import type { SessionsWindow } from '../session/controller.js'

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
 * 正则必须非空且可编译；行数必须是安全整数且 >= -1（超大失真输入归用法
 * 错误——`-1` 已覆盖不限制语义，无需接受天文数字）。
 * @param args 已 trim 的命令参数
 */
export function parseShowRule(args: string): { pattern: RegExp; maxLines: number } | null {
  const match = /\s+(-?\d+)\s*$/.exec(args)
  if (match === null) return null
  const source = args.slice(0, match.index).trim()
  if (source === '') return null
  const maxLines = Number(match[1])
  if (!Number.isSafeInteger(maxLines) || maxLines < -1) return null
  try {
    return { pattern: new RegExp(source), maxLines }
  } catch {
    return null
  }
}

/**
 * /show-thinking：<on|off> 必填；行数可省略（省略时为 3），安全整数且 >= -1；
 * 宽度可省略（省略时为 60），安全整数且 >= 1；任一非法整体回 null。
 */
export function parseShowThinking(args: string): { enabled: boolean; maxLines: number; maxWidth: number } | null {
  const match = /^(on|off)(?:\s+(-?\d+))?(?:\s+(-?\d+))?$/.exec(args)
  if (match === null) return null
  const maxLines = match[2] === undefined ? DEFAULT_THINKING_LINES : Number(match[2])
  if (!Number.isSafeInteger(maxLines) || maxLines < -1) return null
  const maxWidth = match[3] === undefined ? DEFAULT_THINKING_WIDTH : Number(match[3])
  if (!Number.isSafeInteger(maxWidth) || maxWidth < MIN_WIDTH) return null
  return { enabled: match[1] === 'on', maxLines, maxWidth }
}

/**
 * /show-compact-summary：<行数> 必填，安全整数且 >= -1（-1 不限制，0 只显示头部）。
 */
export function parseLineLimit(args: string): number | null {
  if (!/^(-?\d+)$/.test(args)) return null
  const maxLines = Number(args)
  if (!Number.isSafeInteger(maxLines) || maxLines < -1) return null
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

/** /sessions 无参数时的默认数量（commands-and-config §3）。 */
export const DEFAULT_SESSIONS_COUNT = 10

/** 整数 token：/^(-?\d+)$/ 且安全整数（超大数归用法错误，避免失真）；其余 null。 */
function parseIntegerToken(token: string): number | null {
  if (!/^-?\d+$/u.test(token)) return null
  const value = Number(token)
  if (!Number.isSafeInteger(value)) return null
  return value
}

/**
 * /sessions 参数（args 已 trim）：空 → 默认 10；单参 <数量>（>=1 整数或 -1=全部）；
 * 双参 <开始> <结束>（全局序号闭区间，开始>=1 且 结束>开始——-1 出现任一位置
 * 被这两条约束自然否决）。返回 0 基左闭右开切片，to = Infinity 表示全部。
 * 其余（>2 个 token、非整数、0、-1 以外负数、结束<=开始）→ null（用法错误）。
 */
export function parseSessionsWindow(args: string): SessionsWindow | null {
  const tokens = args.split(/\s+/u).filter(token => token !== '')
  if (tokens.length === 0) return { from: 0, to: DEFAULT_SESSIONS_COUNT }
  if (tokens.length === 1) {
    const count = parseIntegerToken(tokens[0]!)
    if (count === null) return null
    if (count === -1) return { from: 0, to: Infinity }
    if (count >= 1) return { from: 0, to: count }
    return null
  }
  if (tokens.length === 2) {
    const start = parseIntegerToken(tokens[0]!)
    const end = parseIntegerToken(tokens[1]!)
    if (start === null || end === null) return null
    if (start >= 1 && end > start) return { from: start - 1, to: end }
    return null
  }
  return null
}
