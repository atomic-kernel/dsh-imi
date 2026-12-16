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
export const DEFAULT_TOOL_ARG_LINES = 1
export const DEFAULT_TOOL_RESULT_LINES = 3
export const DEFAULT_THINKING_LINES = 3
export const DEFAULT_THINKING_WIDTH = 80
export const DEFAULT_COMPACT_SUMMARY_LINES = 3
export const DEFAULT_SEPARATOR = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
export const DEFAULT_MARKDOWN = false

export const NO_OUTPUT = '(no output)'
export const UNKNOWN_ERROR = '（未知错误）'
export const TOOL_ERROR_MARKER = '[工具执行失败]'
export const TOOL_ERROR_MARKER_MARKDOWN = '**工具执行失败**'
/** 尝试块（E）首行（output-flow §2.4）：这次模型输出没有完整结束，不代表回合已结束。 */
export const ATTEMPT_HEADER = '[WARNING: 非完整块] assistant/attempt'
/** 非预期工具事件提示头（output-flow §2.3）：所属 step/turn 结束后才到的调用/结果，或没有对应调用的结果。 */
export const UNEXPECTED_CALL_TAG = '[WARNING：非预期工具调用]'
export const UNEXPECTED_RESULT_TAG = '[WARNING：非预期工具结果]'
/** 未结束工具调用提示头（output-flow §2.2）：step/end 时仍开放、始终没有结果的 B。 */
export const UNFINISHED_CALL_TAG = '[WARNING：非预期未结束工具调用]'

export const ELLIPSIS = '...'
export const MIN_WIDTH = 1

/** format 层消费的展示偏好子集（完整快照是 render 侧的 RenderPrefs）。 */
export interface FormatPrefs {
  markdown?: boolean
  separator?: string
  argsLineWidth?: number
  toolResultsLineWidth?: number
  textResultsLineWidth?: number
}

function isMarkdown(prefs: FormatPrefs | undefined): boolean {
  return prefs?.markdown === true;
}

/**
 * Separator inserted between two non-empty sections/blocks.
 * - plain with a non-empty separator: `\n<separator>\n`
 * - plain with an empty separator: `\n\n`
 * - markdown: `\n\n---\n\n`
 */
export function sectionSeparator(prefs: FormatPrefs = {}): string {
  if (isMarkdown(prefs)) return '\n\n---\n\n';
  const separator = typeof prefs.separator === 'string' ? prefs.separator : '';
  return separator === '' ? '\n\n' : `\n${separator}\n`;
}

/**
 * Footer is never separated by the section separator:
 * plain keeps one newline, markdown gets a blank line so the footer is its own
 * paragraph instead of a soft break inside the last block.
 */
export function footerSeparator(prefs: FormatPrefs = {}): string {
  return isMarkdown(prefs) ? '\n\n' : '\n';
}

/**
 * Join non-empty sections in order. Empty/whitespace sections contribute no
 * separator and no leading/trailing separator.
 */
export function joinSections(sections: readonly string[], prefs: FormatPrefs = {}): string {
  const visible: string[] = [];
  for (const section of Array.isArray(sections) ? sections : []) {
    if (typeof section !== 'string' || section.trim() === '') continue;
    visible.push(section);
  }
  return visible.join(sectionSeparator(prefs));
}

export function argsLineWidth(prefs: FormatPrefs = {}): number {
  return positiveWidth(prefs.argsLineWidth, DEFAULT_ARGS_LINE_WIDTH);
}

export function toolResultsLineWidth(prefs: FormatPrefs = {}): number {
  return positiveWidth(prefs.toolResultsLineWidth, DEFAULT_TOOL_RESULTS_LINE_WIDTH);
}

export function textResultsLineWidth(prefs: FormatPrefs = {}): number {
  return positiveWidth(prefs.textResultsLineWidth, DEFAULT_TEXT_RESULTS_LINE_WIDTH);
}

/** 宽度口径（全仓唯一）：安全整数且 >= MIN_WIDTH，否则回退；非数字输入同样回退。 */
export function positiveWidth(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_WIDTH ? value : fallback;
}

/** Markdown fences/inline code need a delimiter longer than any run inside. */
export function inlineCode(text: unknown): string {
  const value = String(text ?? '');
  if (value === '') return '';
  let longest = 0;
  for (const match of value.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${value}${ticks}`;
}

export function fenced(text: unknown, language = ''): string {
  const value = String(text ?? '')
    .replace(/\r\n?/gu, '\n')
    .replace(/\n+$/u, '');
  let longest = 0;
  for (const match of value.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  // Start at four backticks so a nested triple-backtick block in model/tool
  // text cannot close our fence; lengthen further when the content needs it.
  const ticks = '`'.repeat(Math.max(4, longest + 1));
  const info = language === '' ? '' : language;
  return `${ticks}${info}\n${value}\n${ticks}`;
}

/**
 * Preserve source line breaks in markdown command replies: a single newline
 * between two non-empty lines becomes a paragraph break (`\n\n`). Existing
 * blank lines are left alone, so the helper is idempotent. Host passthrough
 * text is sent raw and never reaches this helper; core-generated command
 * replies are plain text, so no fence/table parser is needed here.
 */
export function paragraphLines(text: unknown): string {
  const value = String(text ?? '').replace(/\r\n?/gu, '\n');
  if (!value.includes('\n')) return value;
  return value.replace(/(?<=[^\n])\n(?=[^\n])/gu, '\n\n');
}
