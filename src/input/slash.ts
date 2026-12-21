// slash 解析与参数小工具（design §6）。未 trim；命令名语法同 dsh-tui parseCommandName，
// 但分隔符更宽：任意空白字符（\s），客户端联想补全后可能插入 U+2005 之类的空白。

import { DEFAULT_THINKING_LINES, DEFAULT_THINKING_WIDTH, MIN_WIDTH } from '../output/format.js'
import type { CuaSwitch } from '../cua.js'
import type { SessionsWindow } from '../session/controller.js'
import type { TreeWindowSpec } from '../session/family.js'

export const SLASH = /^\/([a-z][a-z0-9_-]*)(?=$|\s)/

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
  const match = /\s+([+-]?\d+)\s*$/.exec(args)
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
 * 宽度可省略（省略时为 80），安全整数且 >= 1；任一非法整体回 null。
 */
export function parseShowThinking(args: string): { enabled: boolean; maxLines: number; maxWidth: number } | null {
  const match = /^(on|off)(?:\s+([+-]?\d+))?(?:\s+([+-]?\d+))?$/.exec(args)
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
  if (!/^([+-]?\d+)$/.test(args)) return null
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

/**
 * 整数 token（相对数字：任意整数，正负号可省略）：/^[+-]?\d+$/ 且是安全整数。
 * 超大数归用法错误，避免失真；`-0` 归一为 0。其余回 null。
 */
function parseIntegerToken(token: string): number | null {
  if (!/^[+-]?\d+$/u.test(token)) return null
  const value = Number(token)
  return Number.isSafeInteger(value) ? (value === 0 ? 0 : value) : null
}

/**
 * 自然数 token（编号、数量、绝对位置）：`0`、`1`、`2`…（可带 `+` 号）；
 * `-1` 是特殊值（无穷大），解析为 Infinity。其余（-1 以外的负数、非整数、超大数）回 null。
 */
function parseNaturalToken(token: string): number | null {
  if (token === '-1') return Infinity
  if (!/^\+?\d+$/u.test(token)) return null
  const value = Number(token)
  return Number.isSafeInteger(value) ? value : null
}

/** 编号类参数（/rewind、/tree 的序号/行号）：只接受自然数，不接受表示无穷大的 -1；其余回 null。 */
export function parseIndexToken(token: string): number | null {
  const value = parseNaturalToken(token)
  return value === Infinity ? null : value
}

/** /pending 参数（args 已 trim）。 */
export type PendingArgs =
  | { kind: 'add'; text: string }
  | { kind: 'list' }
  | { kind: 'remove'; no: number }

/**
 * /pending 参数：空 → null（用法错误）；首 token 是 list / remove / add → 按子命令，否则整个参数是消息内容。
 * list 忽略多余参数；remove 恰好一个编号类自然数（parseIndexToken，不接受 -1）；
 * add 去掉 `add` 与紧跟的一个空白后 trim 为正文（可以是 list、remove …、以 / 开头的文本），空 → null。
 * 消息内容不再二次解析。
 */
export function parsePendingArgs(args: string): PendingArgs | null {
  if (args === '') return null
  const cut = args.search(/\s/u)
  const head = cut === -1 ? args : args.slice(0, cut)
  const rest = cut === -1 ? '' : args.slice(cut + 1)
  if (head === 'list') return { kind: 'list' }
  if (head === 'remove') {
    const tokens = rest.trim().split(/\s+/u).filter(token => token !== '')
    if (tokens.length !== 1) return null
    const no = parseIndexToken(tokens[0])
    return no === null ? null : { kind: 'remove', no }
  }
  if (head === 'add') {
    const text = rest.trim()
    return text === '' ? null : { kind: 'add', text }
  }
  return { kind: 'add', text: args }
}

/** /cua 参数（args 已 trim）。 */
export type CuaArgs =
  | { kind: 'status' }
  | { kind: 'set'; name: CuaSwitch; value: boolean }

/** 命令里的子开关名 → cua.json 的字段名（总开关没有前缀）。 */
const CUA_SWITCHES: Readonly<Record<string, CuaSwitch>> = { 'system-input': 'systemInput', 'danger-full-access': 'dangerFullAccess' }

/**
 * /cua 参数：空 → 三开关状态；`on|off` → 总开关；`system-input on|off`、`danger-full-access on|off` → 对应开关。
 * 其它（单个子命令、未知子命令、多余 token、值不是 on/off）回 null（用法错误）。
 */
export function parseCuaArgs(args: string): CuaArgs | null {
  const tokens = args.split(/\s+/u).filter(token => token !== '')
  if (tokens.length === 0) return { kind: 'status' }
  const [head, rest, extra] = tokens as [string, string | undefined, string | undefined]
  if (extra !== undefined || (rest !== undefined && !Object.hasOwn(CUA_SWITCHES, head))) return null
  const name = rest === undefined ? 'enabled' : CUA_SWITCHES[head]!
  const value = rest ?? head
  if (value !== 'on' && value !== 'off') return null
  return { kind: 'set', name, value: value === 'on' }
}

/**
 * /sessions 参数（args 已 trim），返回 0 起的闭区间编号窗口（Infinity = 到结尾）：
 * 空 → [0, 9]；单参 <数量>（自然数，-1 = 全部）→ [0, 数量 - 1]，0 是空窗口 [0, -1]；
 * 双参 <开始> <结束>（编号或 -1，按原值要求 结束 >= 开始，-1 视为无穷大）→ [开始, 结束]。
 * 其余（超过两个 token、非整数、-1 以外的负数、结束 < 开始）回 null（用法错误）。
 */
export function parseSessionsWindow(args: string): SessionsWindow | null {
  const tokens = args.split(/\s+/u).filter(token => token !== '')
  if (tokens.length === 0) return { start: 0, end: DEFAULT_SESSIONS_COUNT - 1 }
  if (tokens.length === 1) {
    const count = parseNaturalToken(tokens[0]!)
    return count === null ? null : { start: 0, end: count - 1 }
  }
  if (tokens.length === 2) {
    const start = parseNaturalToken(tokens[0]!)
    const end = parseNaturalToken(tokens[1]!)
    if (start === null || end === null || end < start) return null
    return { start, end }
  }
  return null
}

/**
 * /trees 参数：空 → none（当前行上下各 10 行）；`abs <起> <止>` → 输出里的行号（自然数，-1 = 无穷大）；
 * `<起> <止>` → 相对当前行的偏移（任意整数）。正负号可省略，`+5` 与 `5` 相同。
 * 带参数的两种写法都按原值要求 止 >= 起（abs 的 -1 视为无穷大），否则回 null（用法错误，不自动互换）。
 * token 不是 0 个或 2 个（abs 后必须恰好 2 个）、不是整数，同样回 null。
 */
export function parseTreeWindowSpec(args: string): TreeWindowSpec | null {
  const tokens = args.split(/\s+/u).filter(token => token !== '')
  if (tokens.length === 0) return { mode: 'none' }
  const abs = tokens[0] === 'abs'
  const operands = abs ? tokens.slice(1) : tokens
  if (operands.length !== 2) return null
  const parse = abs ? parseNaturalToken : parseIntegerToken
  const from = parse(operands[0]!)
  const to = parse(operands[1]!)
  if (from === null || to === null || to < from) return null
  return { mode: abs ? 'abs' : 'rel', from, to }
}
