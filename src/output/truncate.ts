/**
 * Text truncation primitives shared by the renderer.
 *
 * Line limits and per-line character caps are independent:
 * - `truncateLines` keeps at most N lines and appends a standalone `...` line;
 * - `truncateLine` keeps at most N characters and appends `...`;
 * - `truncateResult` selects lines first, then caps every selected line;
 * - `capLines` selects and caps the same way but adds no marker, and reports
 *   the total line count so the caller can describe the omission.
 *
 * `...` never consumes the width/line budget.
 */

import { DEFAULT_TOOL_RESULTS_LINE_WIDTH, ELLIPSIS } from './format.js'

/** Collapse all whitespace runs to one space and trim. Used for raw tool args. */
export function collapseWhitespace(text: unknown): string {
  return String(text ?? '').replace(/\s+/gu, ' ').trim()
}

/**
 * Truncate one line to `maxChars` characters and append `...`.
 * The marker is not counted against the budget.
 */
export function truncateLine(text: unknown, maxChars: number | undefined): string {
  const value = String(text ?? '')
  if (maxChars === undefined || !Number.isFinite(maxChars) || maxChars < 0 || value.length <= maxChars) return value
  return `${value.slice(0, Math.floor(maxChars))}${ELLIPSIS}`
}

/** Normalize CRLF and remove trailing newlines so they do not count as lines. */
function normalizeLines(text: unknown): string {
  return String(text ?? '').replace(/\r\n?/gu, '\n').replace(/\n+$/u, '')
}

/**
 * Keep at most `maxLines` lines; append a standalone `...` line when truncated.
 * `-1` (and any smaller negative) means unlimited and `0` means no content.
 * This helper does not apply the per-line character cap.
 */
export function truncateLines(text: unknown, maxLines: number | undefined): string {
  const value = normalizeLines(text)
  if (value === '') return ''

  const limit = maxLines === undefined ? -1 : maxLines < -1 ? -1 : maxLines
  const lines = value.split('\n')
  if (limit === -1 || lines.length <= limit) return lines.join('\n')
  if (limit === 0) return ''
  return `${lines.slice(0, limit).join('\n')}\n${ELLIPSIS}`
}

/**
 * Select at most `maxLines` lines, cap each to `maxChars` and report the
 * total line count before the limit. No standalone marker is added: the
 * caller describes the omission itself. `-1` (and any smaller negative)
 * means unlimited and `0` selects no lines. CRLF is normalized and
 * trailing newlines do not count as lines.
 */
export function capLines(
  text: unknown,
  maxLines: number,
  maxChars: number,
): { lines: string[]; total: number } {
  const value = normalizeLines(text);
  const lines = value === '' ? [] : value.split('\n');
  const limit = maxLines < -1 ? -1 : maxLines;
  return {
    lines: (limit === -1 ? lines : lines.slice(0, limit)).map((line) => truncateLine(line, maxChars)),
    total: lines.length,
  };
}

/**
 * Cap every line of a text (no line-count limit). Used for assistant body
 * output.
 */
export function truncateTextLines(text: unknown, maxChars: number | undefined): string {
  const value = normalizeLines(text)
  if (value === '') return ''
  return value.split('\n').map((line) => truncateLine(line, maxChars)).join('\n')
}

/**
 * Tool-result truncation: select lines first, then cap each selected line.
 * The standalone `...` marker is added after the selected lines and is not
 * counted against the line or character budget.
 */
export function truncateResult(
  resultText: unknown,
  maxResultLines: number | undefined,
  maxLineChars: number = DEFAULT_TOOL_RESULTS_LINE_WIDTH,
): string {
  const value = normalizeLines(resultText)
  const limit = maxResultLines === undefined ? -1 : maxResultLines < -1 ? -1 : maxResultLines
  if (value.trim() === '' || limit === 0) return ''

  const lines = value.split('\n')
  const shown = limit === -1 ? lines : lines.slice(0, limit)
  const capped = shown.map((line) => truncateLine(line, maxLineChars))
  if (limit !== -1 && lines.length > limit) capped.push(ELLIPSIS)
  return capped.join('\n')
}
