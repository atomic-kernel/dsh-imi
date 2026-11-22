// slash 解析与参数小工具（design §6）。未 trim，和 dsh-tui parseCommandName 一致。

export const SLASH = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/

/**
 * @param {string} text 完整用户气泡
 * @returns {{name:string, rawInput:string}|null} rawInput 含命令名后的分隔空白
 */
export function parseSlash(text) {
  if (typeof text !== 'string' || !text.startsWith('/')) return null
  const match = SLASH.exec(text)
  if (match === null) return null
  return { name: match[1], rawInput: text.slice(match[0].length) }
}

/**
 * /show-tools、/show-tools-result：最后一个空白后的整数是行数，之前是正则。
 * 正则必须非空且可编译；行数必须是整数且 >= -1。
 * @param {string} args 已 trim 的命令参数
 * @returns {{pattern:RegExp, maxLines:number}|null}
 */
export function parseShowRule(args) {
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
 * /show-thinking：恰好 <on|off> <整数>，行数整数且 >= -1。
 * @param {string} args
 * @returns {{enabled:boolean, maxLines:number}|null}
 */
export function parseShowThinking(args) {
  const match = /^(on|off)\s+(-?\d+)$/.exec(args)
  if (match === null) return null
  const maxLines = Number(match[2])
  if (!Number.isInteger(maxLines) || maxLines < -1) return null
  return { enabled: match[1] === 'on', maxLines }
}

/**
 * /output-interval：普通十进制，0..86400 含端点。
 * @param {string} args
 * @returns {number|null}
 */
export function parseOutputInterval(args) {
  if (!/^\d+(\.\d+)?$/.test(args)) return null
  const sec = Number(args)
  if (!Number.isFinite(sec) || sec < 0 || sec > 86400) return null
  return sec
}
