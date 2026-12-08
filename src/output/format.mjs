// Output formatting constants and section joins shared by the renderer and the
// output machine's flush. Pure functions; no host imports, no state.
//
// Plain mode uses the configured `separator` between visible sections/blocks.
// Markdown mode always uses a thematic break with blank lines. A missing
// separator (fake test prefs) falls back to a blank line so old harnesses keep
// the historical `\n\n` join; the real window snapshot always carries a string.

export const DEFAULT_ARGS_LINE_WIDTH = 150
export const DEFAULT_TOOL_RESULTS_LINE_WIDTH = 500
export const DEFAULT_TEXT_RESULTS_LINE_WIDTH = 10000
export const DEFAULT_SEPARATOR = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
export const DEFAULT_MARKDOWN = false

export const NO_OUTPUT = '(no output)'
export const UNKNOWN_ERROR = '（未知错误）'
export const TOOL_ERROR_MARKER = '[dsh错误：工具失败]'
export const TOOL_ERROR_MARKER_MARKDOWN = '**dsh错误：工具失败**'
export const ATTEMPT_WARNING = '[WARNING：回合中断]'

export const ELLIPSIS = '...'
export const MIN_WIDTH = 1

function isMarkdown(prefs) {
  return prefs?.markdown === true;
}

/**
 * Separator inserted between two non-empty sections/blocks.
 * - plain with a non-empty separator: `\n<separator>\n`
 * - plain with an empty separator: `\n\n`
 * - markdown: `\n\n---\n\n`
 * @param {object} prefs
 * @returns {string}
 */
export function sectionSeparator(prefs = {}) {
  if (isMarkdown(prefs)) return '\n\n---\n\n';
  const separator = typeof prefs.separator === 'string' ? prefs.separator : '';
  return separator === '' ? '\n\n' : `\n${separator}\n`;
}

/**
 * Footer is never separated by the section separator:
 * plain keeps one newline, markdown gets a blank line so the footer is its own
 * paragraph instead of a soft break inside the last block.
 * @param {object} prefs
 * @returns {string}
 */
export function footerSeparator(prefs = {}) {
  return isMarkdown(prefs) ? '\n\n' : '\n';
}

/**
 * Join non-empty sections in order. Empty/whitespace sections contribute no
 * separator and no leading/trailing separator.
 * @param {readonly string[]} sections
 * @param {object} prefs
 * @returns {string}
 */
export function joinSections(sections, prefs = {}) {
  const visible = [];
  for (const section of Array.isArray(sections) ? sections : []) {
    if (typeof section !== 'string' || section.trim() === '') continue;
    visible.push(section);
  }
  return visible.join(sectionSeparator(prefs));
}

/** @param {object} prefs */
export function argsLineWidth(prefs = {}) {
  return positiveWidth(prefs.argsLineWidth, DEFAULT_ARGS_LINE_WIDTH);
}

/** @param {object} prefs */
export function toolResultsLineWidth(prefs = {}) {
  return positiveWidth(prefs.toolResultsLineWidth, DEFAULT_TOOL_RESULTS_LINE_WIDTH);
}

/** @param {object} prefs */
export function textResultsLineWidth(prefs = {}) {
  return positiveWidth(prefs.textResultsLineWidth, DEFAULT_TEXT_RESULTS_LINE_WIDTH);
}

function positiveWidth(value, fallback) {
  return Number.isSafeInteger(value) && value >= MIN_WIDTH ? value : fallback;
}

/** Markdown fences/inline code need a delimiter longer than any run inside. */
export function inlineCode(text) {
  const value = String(text ?? '');
  if (value === '') return '';
  let longest = 0;
  for (const match of value.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${value}${ticks}`;
}

export function fenced(text, language = '') {
  const value = String(text ?? '')
    .replace(/\r\n?/gu, '\n')
    .replace(/\n+$/u, '');
  let longest = 0;
  for (const match of value.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  const info = language === '' ? '' : language;
  return `${ticks}${info}\n${value}\n${ticks}`;
}

/**
 * Preserve source line breaks in markdown command replies: a single newline
 * between two non-empty lines becomes a paragraph break (`\n\n`). Existing
 * blank lines are left alone, so the helper is idempotent. Host passthrough
 * text is sent raw and never reaches this helper; core-generated command
 * replies are plain text, so no fence/table parser is needed here.
 * @param {string} text
 * @returns {string}
 */
export function paragraphLines(text) {
  const value = String(text ?? '').replace(/\r\n?/gu, '\n');
  if (!value.includes('\n')) return value;
  return value.replace(/(?<=[^\n])\n(?=[^\n])/gu, '\n\n');
}
