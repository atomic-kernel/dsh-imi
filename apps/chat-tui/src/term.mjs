/** Small terminal toolkit: display width, wrapping, ANSI frames, key parsing. */

const ESC = '\x1b[';

/** Display width of one code point (CJK and emoji count as 2). */
export function codePointWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff) return 0;
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x1fa70 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

/** Display width of a string. */
export function displayWidth(text) {
  let width = 0;
  for (const char of String(text)) width += codePointWidth(char.codePointAt(0));
  return width;
}

/** Truncate to a display width, appending an ellipsis when cut. */
export function truncate(text, width) {
  if (width <= 0) return '';
  if (displayWidth(text) <= width) return text;
  let out = '';
  let used = 0;
  for (const char of String(text)) {
    const w = codePointWidth(char.codePointAt(0));
    if (used + w > width - 1) break;
    out += char;
    used += w;
  }
  return out + '…';
}

/** Pad with spaces to an exact display width. */
export function padEnd(text, width) {
  const clipped = truncate(text, width);
  return clipped + ' '.repeat(Math.max(0, width - displayWidth(clipped)));
}

/**
 * Word-aware wrap by display width. CJK text wraps per character; Latin text
 * prefers the last space. Explicit newlines are preserved.
 */
export function wrap(text, width) {
  if (width <= 0) return [''];
  const result = [];
  for (const paragraph of String(text).split('\n')) {
    if (paragraph === '') {
      result.push('');
      continue;
    }
    let line = '';
    let used = 0;
    let lastSpace = -1;
    for (const char of paragraph) {
      const w = codePointWidth(char.codePointAt(0));
      if (char === ' ') lastSpace = line.length;
      if (used + w > width && line) {
        if (lastSpace > 0 && /[a-z0-9]$/i.test(line.slice(0, lastSpace).trimEnd())) {
          const head = line.slice(0, lastSpace).trimEnd();
          const tail = line.slice(lastSpace + 1);
          result.push(head);
          line = tail;
          used = displayWidth(line);
        } else {
          result.push(line);
          line = '';
          used = 0;
        }
        lastSpace = -1;
      }
      line += char;
      used += w;
    }
    result.push(line);
  }
  return result;
}

/** Style helpers. Apply after width fitting so escape codes never count. */
export const style = {
  reset: '\x1b[0m',
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  reverse: (s) => `\x1b[7m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  gray: (s) => `\x1b[90m${s}\x1b[0m`,
};

/** Enter the alternate screen and hide the hardware cursor. */
export function enterFullscreen(out = process.stdout) {
  out.write(`${ESC}?1049h${ESC}?25l${ESC}2J${ESC}H`);
}

/** Leave the alternate screen and restore the cursor. */
export function leaveFullscreen(out = process.stdout) {
  out.write(`${ESC}?25h${ESC}?1049l`);
}

/** Draw a full frame. `lines` must already be fitted to the terminal width. */
export function drawFrame(lines, out = process.stdout) {
  out.write(`${ESC}H${lines.join('\r\n')}${ESC}J`);
}

/**
 * Parse one decoded input chunk into key events.
 * Returns objects like { type: 'char', value }, { type: 'up' }, { type: 'enter' }.
 */
export function parseKeys(chunk) {
  const keys = [];
  let index = 0;
  while (index < chunk.length) {
    const char = chunk[index];
    if (char === '\x1b') {
      if (chunk[index + 1] === '[') {
        let end = index + 2;
        while (end < chunk.length && !/[@-~]/.test(chunk[end])) end += 1;
        const body = chunk.slice(index + 2, end + 1);
        const finale = chunk[end];
        if (finale === 'A') keys.push({ type: 'up' });
        else if (finale === 'B') keys.push({ type: 'down' });
        else if (finale === 'C') keys.push({ type: 'right' });
        else if (finale === 'D') keys.push({ type: 'left' });
        else if (finale === 'H' || body === '1~' || body === '7~') keys.push({ type: 'home' });
        else if (finale === 'F' || body === '4~' || body === '8~') keys.push({ type: 'end' });
        else if (body === '5~') keys.push({ type: 'pageup' });
        else if (body === '6~') keys.push({ type: 'pagedown' });
        else if (finale === 'Z') keys.push({ type: 'shift-tab' });
        else keys.push({ type: 'unknown-escape' });
        index = end + 1;
        continue;
      }
      if (chunk[index + 1] === 'O') {
        const finale = chunk[index + 2];
        if (finale === 'A') keys.push({ type: 'up' });
        else if (finale === 'B') keys.push({ type: 'down' });
        else if (finale === 'C') keys.push({ type: 'right' });
        else if (finale === 'D') keys.push({ type: 'left' });
        else keys.push({ type: 'unknown-escape' });
        index += 3;
        continue;
      }
      keys.push({ type: 'esc' });
      index += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      keys.push({ type: 'enter' });
      index += 1;
      continue;
    }
    if (char === '\t') {
      keys.push({ type: 'tab' });
      index += 1;
      continue;
    }
    if (char === '\x7f' || char === '\b') {
      keys.push({ type: 'backspace' });
      index += 1;
      continue;
    }
    const code = char.codePointAt(0);
    if (code < 32) {
      keys.push({ type: 'ctrl', key: String.fromCharCode(code + 96) });
      index += 1;
      continue;
    }
    keys.push({ type: 'char', value: char });
    index += char.length;
  }
  return keys;
}
