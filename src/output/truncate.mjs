/**
 * Text truncation primitives shared by the renderer.
 *
 * Line limits and the fixed 1000-character result-line limit are intentionally
 * separate: `truncateLines` handles the configured line count, while
 * `truncateResult` applies the fixed per-line cap after selecting lines.
 */

/** Collapse all whitespace runs to one space and trim. Used for raw tool args. */
export function collapseWhitespace(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim();
}

/**
 * Truncate one line to `maxChars` characters and append an ellipsis.
 * The ellipsis is not counted against the budget.
 */
export function truncateLine(text, maxChars) {
  const value = String(text ?? '');
  if (!Number.isFinite(maxChars) || maxChars < 0 || value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}…`;
}

/** Normalize CRLF and remove trailing newlines so they do not count as lines. */
function normalizeLines(text) {
  return String(text ?? '').replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
}

/**
 * Keep at most `maxLines` lines; append a standalone `…` line when truncated.
 * `-1` means unlimited and `0` means no content.  This helper does not apply
 * the fixed 1000-character line cap.
 */
export function truncateLines(text, maxLines) {
  const value = normalizeLines(text);
  if (value === '') return '';

  const limit = maxLines === undefined ? -1 : maxLines < -1 ? -1 : maxLines;
  const lines = value.split('\n');
  if (limit === -1 || lines.length <= limit) return lines.join('\n');
  if (limit === 0) return '';
  return `${lines.slice(0, limit).join('\n')}\n…`;
}

/**
 * Tool-result truncation: select lines first, then apply the fixed per-line
 * character cap.  The standalone `…` marker is added after the selected lines
 * and is not part of the 1000-character budget.
 */
export function truncateResult(resultText, maxResultLines, maxLineChars = 1000) {
  const value = normalizeLines(resultText);
  const limit = maxResultLines === undefined ? -1 : maxResultLines < -1 ? -1 : maxResultLines;
  if (value.trim() === '' || limit === 0) return '';

  const lines = value.split('\n');
  const shown = limit === -1 ? lines : lines.slice(0, limit);
  const capped = shown.map((line) => truncateLine(line, maxLineChars));
  if (limit !== -1 && lines.length > limit) capped.push('…');
  return capped.join('\n');
}
