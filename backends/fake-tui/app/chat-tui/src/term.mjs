// Small terminal toolkit for the fake-tui TUI: display width, ANSI lines, keys.

const ANSI_RE = /\x1b\[[0-9;]*m/g

export function stripAnsi(text) {
  return String(text).replace(ANSI_RE, '')
}

function isWide(codePoint) {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  )
}

/** Visible width of a string (ANSI removed, CJK/emoji count as 2). */
export function displayWidth(text) {
  let width = 0
  for (const char of stripAnsi(text)) {
    const code = char.codePointAt(0)
    if (code === 0xfe0f) continue // variation selector
    if (code >= 0x0300 && code <= 0x036f) continue // combining marks
    width += isWide(code) ? 2 : 1
  }
  return width
}

export function truncateDisplay(text, width) {
  if (width <= 0) return ''
  let result = ''
  let used = 0
  for (const char of stripAnsi(text)) {
    const code = char.codePointAt(0)
    const size = isWide(code) ? 2 : 1
    if (used + size > width) return result + (width > 0 ? '…' : '')
    result += char
    used += size
  }
  return result
}

export function fitLine(text, width) {
  const clipped = displayWidth(text) > width ? truncateDisplay(text, Math.max(0, width - 1)) : text
  const used = displayWidth(clipped)
  return clipped + ' '.repeat(Math.max(0, width - used))
}

export const ansi = {
  reset: '\x1b[0m',
  bold: (text) => `\x1b[1m${text}\x1b[0m`,
  dim: (text) => `\x1b[2m${text}\x1b[0m`,
  inverse: (text) => `\x1b[7m${text}\x1b[0m`,
  cyan: (text) => `\x1b[36m${text}\x1b[0m`,
  green: (text) => `\x1b[32m${text}\x1b[0m`,
  red: (text) => `\x1b[31m${text}\x1b[0m`,
}

export function enterFullscreen() {
  process.stdout.write('\x1b[?1049h\x1b[?25l')
}

export function leaveFullscreen() {
  process.stdout.write('\x1b[?25h\x1b[?1049l')
}

export function drawFrame(lines) {
  process.stdout.write('\x1b[H' + lines.join('\n') + '\x1b[J')
}

/**
 * Parse one stdin chunk into key tokens. Multi-byte printable characters are
 * returned as-is; escape sequences for arrows and common control keys are
 * normalized to stable names.
 */
export function parseKeys(chunk) {
  const keys = []
  const text = String(chunk)
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\x1b') {
      if (text[i + 1] === '[') {
        const rest = text.slice(i + 2)
        const match = /^([0-9;]*)([A-Za-z~])/.exec(rest)
        if (match) {
          const [, params, final] = match
          i += 1 + match[0].length
          if (final === 'A') keys.push('up')
          else if (final === 'B') keys.push('down')
          else if (final === 'C') keys.push('right')
          else if (final === 'D') keys.push('left')
          else if (final === '~' && params === '3') keys.push('delete')
          continue
        }
      }
      keys.push('escape')
      continue
    }
    if (char === '\t') keys.push('tab')
    else if (char === '\r' || char === '\n') keys.push('enter')
    else if (char === '\x7f' || char === '\b') keys.push('backspace')
    else if (char === '\x03') keys.push('ctrl-c')
    else if (char === '\x15') keys.push('ctrl-u')
    else if (char === '\x04') keys.push('ctrl-d')
    else if (char >= ' ') keys.push(char)
  }
  return keys
}
