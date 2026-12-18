// Pure text and key helpers for the chat client: display width, ANSI colors,
// fitting and wrapping lines, and decoding terminal key sequences. No I/O:
// everything here works without a TTY, which is what the tests rely on.

const ANSI_RE = /\x1b\[[0-9;]*m/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  )
}

/** Columns one character occupies: 0 for variation selectors and combining marks, 2 for CJK and emoji, else 1. */
function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0
  if (code === 0xfe0f || (code >= 0x0300 && code <= 0x036f)) return 0
  return isWide(code) ? 2 : 1
}

/** Visible width of a string; ANSI color codes are not counted. */
export function displayWidth(text: string): number {
  let width = 0
  for (const char of stripAnsi(text)) width += charWidth(char)
  return width
}

/** The leading part of `text` that fits in `width` columns, ending with `…` when something was cut. */
function truncateDisplay(text: string, width: number): string {
  if (width <= 0) return ''
  let result = ''
  let used = 0
  for (const char of stripAnsi(text)) {
    const size = charWidth(char)
    // One column is kept for the ellipsis, so a cut line never exceeds the width.
    if (used + size > width - 1) return `${result}…`
    result += char
    used += size
  }
  return result
}

/** `text` clipped or padded with spaces to exactly `width` columns. */
export function fitLine(text: string, width: number): string {
  const clipped = displayWidth(text) > width ? truncateDisplay(text, width) : text
  return clipped + ' '.repeat(Math.max(0, width - displayWidth(clipped)))
}

/** The trailing part of `text` that fits in `width` columns. */
export function fitTail(text: string, width: number): string {
  if (width <= 0) return ''
  const chars = Array.from(text)
  let start = chars.length
  let used = 0
  while (start > 0) {
    const size = charWidth(chars[start - 1])
    if (used + size > width) break
    used += size
    start -= 1
  }
  return chars.slice(start).join('')
}

/** `text` split into lines of at most `width` columns; newlines in the text start new lines. */
export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(1, width)
  const lines: string[] = []
  for (const paragraph of stripAnsi(text).replace(/\r\n/g, '\n').split('\n')) {
    let line = ''
    let used = 0
    for (const char of paragraph) {
      const size = charWidth(char)
      if (line !== '' && used + size > limit) {
        lines.push(line)
        line = ''
        used = 0
      }
      line += char
      used += size
    }
    lines.push(line)
  }
  return lines
}

export const ansi = {
  bold: (text: string): string => `\x1b[1m${text}\x1b[0m`,
  dim: (text: string): string => `\x1b[2m${text}\x1b[0m`,
  inverse: (text: string): string => `\x1b[7m${text}\x1b[0m`,
  cyan: (text: string): string => `\x1b[36m${text}\x1b[0m`,
  green: (text: string): string => `\x1b[32m${text}\x1b[0m`,
  red: (text: string): string => `\x1b[31m${text}\x1b[0m`,
}

/**
 * Decode one stdin chunk into key names: the arrow keys and control keys the
 * client uses become stable names (`up`, `enter`, `ctrl-c`, …); anything
 * printable is returned as itself.
 */
export function parseKeys(chunk: string): string[] {
  const keys: string[] = []
  const text = String(chunk)
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\x1b') {
      // A whole escape sequence is consumed, recognized or not: CSI (ESC [ …)
      // and SS3 (ESC O …). Only the arrows mean anything here; the rest (Home,
      // End, left / right, function keys…) are dropped rather than leaking
      // their bytes into the input as an Esc followed by stray characters.
      const sequence = /^\x1b\[[0-9;]*[@-~]/.exec(text.slice(i)) ?? /^\x1bO[@-~]/.exec(text.slice(i))
      if (sequence !== null) {
        const last = sequence[0].at(-1)
        if (last === 'A') keys.push('up')
        else if (last === 'B') keys.push('down')
        i += sequence[0].length - 1
      } else {
        keys.push('escape') // a bare Esc key
      }
      continue
    }
    if (char === '\t') keys.push('tab')
    else if (char === '\r' || char === '\n') keys.push('enter')
    else if (char === '\x7f' || char === '\b') keys.push('backspace')
    else if (char === '\x03') keys.push('ctrl-c')
    else if (char === '\x15') keys.push('ctrl-u')
    else if (char >= ' ') keys.push(char)
  }
  return keys
}
