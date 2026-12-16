/**
 * 工具渲染的跨工具小函数（tool-renderers §3）：参数/信封解析、路径来源、可见性与额度、
 * 通用兜底（genericCall / genericSection），搜索、job 两族共用的调用头与正文，
 * 以及内容型工具视图共用的助手。
 * 纯函数，运行时只依赖 format.ts / truncate.ts；既有工具的函数体从 render.ts 原样搬入，行为不变。
 */

import {
  DEFAULT_TOOL_ARG_LINES,
  DEFAULT_TOOL_RESULT_LINES,
  ELLIPSIS,
  NO_OUTPUT,
  argsLineWidth,
  fenced,
  inlineCode,
  toolResultsLineWidth,
} from '../format.js';
import { collapseWhitespace, truncateLine, truncateResult } from '../truncate.js';
import type { BubbleView, ContentSegment, HeaderField } from './types.js';
import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

// ---------------------------------------------------------------- 基础

export function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

export function matches(pattern: unknown, name: unknown): boolean {
  return pattern instanceof RegExp && pattern.test(String(name ?? ''));
}

export function isMarkdown(prefs: RenderPrefs | undefined): boolean {
  return prefs?.markdown === true;
}

export function normalize(text: unknown): string {
  return String(text ?? '').replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
}

function clampLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return value < -1 ? -1 : value;
}

export function argLimit(prefs: RenderPrefs | undefined): number {
  return clampLimit(prefs?.showTools?.maxArgLines, DEFAULT_TOOL_ARG_LINES);
}

export function resultLimit(prefs: RenderPrefs | undefined): number {
  return clampLimit(prefs?.showToolsResult?.maxResultLines, DEFAULT_TOOL_RESULT_LINES);
}

/** JSON 文本 → 普通对象；解析失败或不是对象（含数组、null）时为 undefined。 */
export function parseJsonObject(text: unknown): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(String(text ?? ''));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseArgs(argsRaw: unknown): Record<string, unknown> | undefined {
  return parseJsonObject(argsRaw);
}

export function callVisible(name: string, prefs: RenderPrefs | undefined): boolean {
  return matches(prefs?.showTools?.pattern, name);
}

export function resultVisible(name: string, prefs: RenderPrefs | undefined): boolean {
  return matches(prefs?.showToolsResult?.pattern, name);
}

/** 失败结果判据（并入失败与结果气泡失败共用）。 */
export function isToolFailure(result: ToolResult): boolean {
  return result.isError === true || result.error != null;
}

// ---------------------------------------------------------------- 通用兜底与拼接

export function joinCallResult(header: string, body: string, prefs: RenderPrefs | undefined): string {
  if (body === '') return header;
  // Markdown only needs a paragraph break here; the thematic break is reserved
  // for joins between sections/blocks, not between a call and its result.
  return isMarkdown(prefs) ? `${header}\n\n${body}` : `${header}\n${body}`;
}

/** Collapse/normalize raw JSON args for display; explicit `""` means no args. */
function argsText(argsRaw: unknown): string {
  const collapsed = collapseWhitespace(argsRaw);
  if (collapsed === '""') return '';
  return collapsed
    .replace(/^([{[])\s+/u, '$1')
    .replace(/\s+([}\]])$/u, '$1');
}

export function genericCall(name: string, argsRaw: string, prefs: RenderPrefs | undefined): string {
  const args = truncateLine(argsText(argsRaw), argsLineWidth(prefs));
  if (isMarkdown(prefs)) {
    return args === '' ? `**${name}**()` : `**${name}**(${inlineCode(args)})`;
  }
  return args === '' ? `[${name}] ()` : `[${name}] (${args})`;
}

export function genericSection(result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const limit = resultLimit(prefs);
  if (limit === 0) return '';

  const text = String(result?.text ?? '');
  if (text.trim() === '') return standalone ? NO_OUTPUT : '';

  const body = truncateResult(text, limit, toolResultsLineWidth(prefs));
  if (body === '') return '';
  return isMarkdown(prefs) ? fenced(body, 'text') : body;
}

// ---------------------------------------------------------------- 文件族（write / edit 视图共用的路径、信封）

/**
 * Parse a complete host file envelope. The match is anchored and the body is
 * greedy so an embedded `\n</content>` cannot truncate early. A `<path>` token
 * is only trusted when it belongs to this complete envelope. read 只认
 * `<type>file</type>`；write 的信封 `<type>` 值不限（write.md §1）。
 */
function envelopePattern(type: string): RegExp {
  return new RegExp(`^<path>([^\\n]*)</path>\\r?\\n<type>${type}</type>\\r?\\n<content>\\r?\\n([\\s\\S]*)\\r?\\n</content>\\s*$`, 'u');
}
const FILE_ENVELOPE = envelopePattern('file');
const ANY_TYPE_ENVELOPE = envelopePattern('[^\\n]*');

export function parseFileEnvelope(text: unknown, anyType = false): { path: string | undefined; content: string } | undefined {
  const match = (anyType ? ANY_TYPE_ENVELOPE : FILE_ENVELOPE).exec(String(text ?? ''));
  if (!match) return undefined;
  return {
    path: nonEmpty(match[1]) ? match[1] : undefined,
    content: match[2],
  };
}

export function argsFilePath(argsRaw: string): string | undefined {
  const args = parseArgs(argsRaw);
  const filePath = args?.file_path;
  return nonEmpty(filePath) ? filePath as string : undefined;
}

/** `result.meta.path`（去掉首尾空白后非空的字符串）；没有时 undefined。 */
export function metaPath(result: ToolResult | undefined): string | undefined {
  const meta = result?.meta as Record<string, unknown> | null | undefined;
  return meta != null && typeof meta.path === 'string' && meta.path.trim() !== '' ? meta.path : undefined;
}

/** 文件名来源：`meta.path` → 完整信封里的路径 → 参数 `file_path`（`anyType`：信封 `<type>` 值不限，write 用）。 */
export function resultPath(argsRaw: string, result: ToolResult | undefined, anyType = false): string | undefined {
  return metaPath(result) ?? parseFileEnvelope(result?.text, anyType)?.path ?? argsFilePath(argsRaw);
}

/** 文件名 → 调用头的短字段（markdown 行内代码，按 argsLineWidth 截断）；没有文件名时没有字段，只有工具名。 */
export function fileField(path: string | undefined): HeaderField[] {
  return path === undefined ? [] : [{ text: path, code: true, truncate: true }];
}

// ---------------------------------------------------------------- 搜索族（glob / grep）

/**
 * glob/grep call header: the search title from dsh-tui's search card
 * (`Glob <pattern> in <path>`, `Grep <pattern> in <path> (<include>)`), not the
 * raw argument JSON. Malformed arguments keep the generic fallback.
 */
export function searchCall(name: string, argsRaw: string, prefs: RenderPrefs | undefined): string {
  const args = parseArgs(argsRaw);
  if (!args || typeof args.pattern !== 'string') return genericCall(name, argsRaw, prefs);
  const pattern = args.pattern.replace(/\r\n?/gu, '\n').replace(/\n/gu, ' ');
  if ((name === 'glob' && pattern.trim() === '') || pattern === '') {
    return genericCall(name, argsRaw, prefs);
  }

  let title = pattern;
  if (nonEmpty(args.path)) title += ` in ${args.path}`;
  if (name === 'grep' && nonEmpty(args.include)) title += ` (${args.include})`;
  title = truncateLine(title, argsLineWidth(prefs));
  return isMarkdown(prefs) ? `**${name}**(${inlineCode(title)})` : `[${name}] ${title}`;
}

/** glob 的 paths meta（searchMeta 收窄产物）。 */
export interface PathsMeta {
  shape: 'paths'
  paths: string[]
  truncated?: boolean
  total?: number
}

/** grep 的 matches meta（searchMeta 收窄产物）。 */
export interface MatchesMeta {
  shape: 'matches'
  files: Array<{ path: string; matches: Array<{ lineNumber: number; line: string }> }>
  truncated?: boolean
  total?: number
}

/** Narrow DSH's search `presentationMeta` for glob/grep. */
export function searchMeta(result: ToolResult | undefined): PathsMeta | MatchesMeta | undefined {
  const meta = result?.meta;
  if (meta === null || typeof meta !== 'object') return undefined;
  const view = meta as Record<string, unknown>;
  if (view.shape === 'paths' && Array.isArray(view.paths)
      && view.paths.every(path => typeof path === 'string')) {
    return meta as PathsMeta;
  }
  if (view.shape === 'matches' && Array.isArray(view.files)
      && view.files.every(file => file !== null && typeof file === 'object'
        && typeof (file as Record<string, unknown>).path === 'string'
        && Array.isArray((file as Record<string, unknown>).matches)
        && ((file as Record<string, unknown>).matches as unknown[]).every(match => match !== null && typeof match === 'object'
          && Number.isFinite((match as Record<string, unknown>).lineNumber)
          && typeof (match as Record<string, unknown>).line === 'string'))) {
    return meta as MatchesMeta;
  }
  return undefined;
}

/**
 * Search body with the tool-card budget. When the tool itself capped the
 * result, the final marker carries the pre-cap total (dsh-tui's `… (N total)`).
 */
export function searchBody(lines: string[], total: number | undefined, prefs: RenderPrefs | undefined): string {
  const limit = resultLimit(prefs);
  if (limit === 0) return '';
  const width = toolResultsLineWidth(prefs);
  const shown = limit < 0 ? lines : lines.slice(0, limit);
  const capped = shown.map(line => truncateLine(line, width));
  const budgetTruncated = limit >= 0 && lines.length > limit;
  if (budgetTruncated || Number.isFinite(total)) {
    capped.push(Number.isFinite(total) ? `${ELLIPSIS} (${total} total)` : ELLIPSIS);
  }
  return capped.join('\n');
}

// ---------------------------------------------------------------- job 族

/**
 * job control call header: show the job id instead of raw JSON. `wait` is the
 * only job_output option worth surfacing; timeout_ms and the kill reason stay
 * hidden (they are execution details, not identity).
 */
export function jobCall(name: string, argsRaw: string, prefs: RenderPrefs | undefined): string {
  if (name === 'job_list') {
    return isMarkdown(prefs) ? `**${name}**()` : `[${name}]`;
  }
  const args = parseArgs(argsRaw);
  const id = typeof args?.job_id === 'string' ? (args.job_id as string).trim() : '';
  if (id === '') return genericCall(name, argsRaw, prefs);

  let title = id;
  if (name === 'job_output' && args?.wait === true) title += ' (wait)';
  title = truncateLine(title, argsLineWidth(prefs));
  return isMarkdown(prefs) ? `**${name}**(${inlineCode(title)})` : `[${name}] ${title}`;
}

/** Wrap each status line as inline code for markdown (one line per entry). */
export function inlineStatusLines(text: string): string {
  return String(text ?? '')
    .split('\n')
    .map(line => inlineCode(line))
    .join('\n');
}

// ---------------------------------------------------------------- 内容型工具共用（subagent / send_message / goal）

/** 多行文本 → 内容行：非字符串或只有空白时没有内容；先去掉末尾换行再按换行分行，空行保留（占额度）。 */
export function contentLines(value: unknown): string[] | undefined {
  if (typeof value !== 'string') return undefined;
  const text = normalize(value);
  return text.trim() === '' ? undefined : text.split('\n');
}

/** 内容行 → 一个 text 内容段；没有行时没有内容。 */
export function textSegment(lines: string[] | undefined): ContentSegment[] | undefined {
  return lines === undefined ? undefined : [{ lines, lang: 'text' }];
}

/**
 * 并入成功时的确认句取舍（tools-and-rendering §1.3）：调用头里有名字（`template` 有值）且宿主文本去掉首尾空白后
 * 与模板逐字相等时省略（undefined）；否则保留宿主文本。宿主文本是多行时只比对首行：首行匹配模板时只省略首行，
 * 其余行作为状态句保留。没有并入结果时没有确认句。
 */
export function confirmationText(result: ToolResult | undefined, template: string | undefined): string | undefined {
  if (result === undefined) return undefined;
  const text = normalize(result.text);
  const lineBreak = text.indexOf('\n');
  const firstLine = lineBreak === -1 ? text : text.slice(0, lineBreak);
  if (template === undefined || firstLine.trim() !== template) return text;
  const status = lineBreak === -1 ? '' : text.slice(lineBreak + 1);
  return status.trim() === '' ? undefined : status;
}

/** goal 工具结果 JSON 里的 goal：`{ objective, phase }`；null = goal 不存在（`{"goal":null}`）。 */
export type GoalResult = { objective: string; phase: string } | null

/**
 * goal 工具（create_goal / update_goal）的结果：解析失败或形状不符（`goal` 不是对象，或 `objective`、`phase`
 * 不是字符串）时为 undefined，调用侧据此让结果退回通用渲染。
 */
export function parseGoalResult(result: ToolResult | undefined): GoalResult | undefined {
  const goal = parseJsonObject(result?.text)?.goal;
  if (goal === null) return null;
  if (typeof goal !== 'object') return undefined;
  const { objective, phase } = goal as Record<string, unknown>;
  if (typeof objective !== 'string' || typeof phase !== 'string') return undefined;
  return { objective, phase };
}

// ---------------------------------------------------------------- 内容型工具视图共用（write / edit / todo_write / apply_patch）

/** 宿主正文（去掉末尾换行）；空白时 undefined，调用方据此省略确认句 / 状态句。 */
export function hostBody(result: ToolResult): string | undefined {
  const text = normalize(result.text);
  return text.trim() === '' ? undefined : text;
}

/** 参数来源的文本按行加前缀（write 的 `+` 行、edit 的 `-`/`+` 行）：空行保留，显示为只有前缀。 */
export function prefixedLines(text: unknown, prefix: string): string[] {
  return (contentLines(text) ?? []).map((line) => `${prefix}${line}`);
}

/** `result.meta.diffs`（write / edit 的新旧对比数组）。 */
export function metaDiffs(result: ToolResult | undefined): unknown {
  const meta = result?.meta;
  return meta !== null && typeof meta === 'object' ? (meta as Record<string, unknown>).diffs : undefined;
}

function nonBlankLines(text: string): string[] {
  return normalize(text).split('\n').filter((line) => line.trim() !== '');
}

/**
 * `meta.diffs` 的 `-`/`+` 行（write.md / edit.md §1）：按数组顺序逐项先 `oldText` 的非空行加 `-`，
 * 再 `newText` 的非空行加 `+`，跳过空行。`oldText: null`（纯新增 / 新建文件）不出 `-` 行；
 * 非 oldText/newText 形状忽略。
 */
export function diffLines(diffs: unknown): string[] {
  const lines: string[] = [];
  for (const diff of Array.isArray(diffs) ? diffs : []) {
    if (diff === null || typeof diff !== 'object') continue;
    const { oldText, newText } = diff as Record<string, unknown>;
    if (typeof oldText === 'string') lines.push(...nonBlankLines(oldText).map((line) => `-${line}`));
    if (typeof newText === 'string') lines.push(...nonBlankLines(newText).map((line) => `+${line}`));
  }
  return lines;
}

/**
 * 调用退回通用渲染时的结果气泡正文：宿主正文原样，占额度、受 /show-tools-result 正则控制、按宽度截断
 * （与 genericSection 的正文逐字等价）。空白正文返回 undefined，交给缺省气泡出 `(no output)`。
 */
export function genericBubble(result: ToolResult): BubbleView | undefined {
  const text = hostBody(result);
  return text === undefined ? undefined : { content: [{ lines: text.split('\n'), lang: 'text' }] };
}
