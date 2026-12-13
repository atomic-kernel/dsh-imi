/**
 * Pure block renderer.
 *
 * Input is one of the A/B/C/E/N/K block shapes (K is realtime output) from
 * design §4.2 plus a complete
 * Prefs snapshot.  Output is the block's final text; `''` means the block is
 * hidden and must be dropped by `finalize`.  No footer, no inter-block blank
 * lines, no host imports, no state.
 *
 * Plain and markdown share the same block/data path; only the text shapes and
 * the section joins differ (see docs/requirements/tools-and-rendering.md).
 */

import {
  ATTEMPT_HEADER,
  DEFAULT_COMPACT_SUMMARY_LINES,
  DEFAULT_THINKING_LINES,
  DEFAULT_TOOL_ARG_LINES,
  DEFAULT_TOOL_RESULT_LINES,
  ELLIPSIS,
  NO_OUTPUT,
  TOOL_ERROR_MARKER,
  TOOL_ERROR_MARKER_MARKDOWN,
  UNEXPECTED_CALL_TAG,
  UNEXPECTED_RESULT_TAG,
  UNFINISHED_CALL_TAG,
  UNKNOWN_ERROR,
  argsLineWidth,
  fenced,
  inlineCode,
  joinSections,
  textResultsLineWidth,
  toolResultsLineWidth,
  type FormatPrefs,
} from './format.js';
import {
  collapseWhitespace,
  truncateLine,
  truncateLines,
  truncateResult,
  truncateText,
  truncateTextLines,
} from './truncate.js';
import { formatCtx } from './footer.js';
import type { Block, CompactBlock, UnexpectedBlock, ToolResult, ToolResultError } from './blocks.js';

const BASH = 'bash';
const FILE_TOOLS = new Set(['read', 'write', 'edit']);
const SEARCH_TOOLS = new Set(['glob', 'grep']);
const JOB_TOOLS = new Set(['job_output', 'job_kill', 'job_list']);
const PRESENT = 'present';
const N_LABELS: Record<string, string> = {
  'tool-jobs': '任务',
  'subagent-settled': '子 agent',
  'agent-message': 'agent',
  'team-message': 'team',
  webhook: 'webhook',
  schedule: 'schedule',
};

const STATUS_PATTERNS = [
  /^\[exit code: -?\d+\]$/u,
  /^\[killed by signal: .+\]$/u,
  /^\[still running after .+; moved to background job .+\]$/u,
  /^\[timed out after .+\]$/u,
  /^\[stopped: .+\]$/u,
  /^\[sandbox: .+\]$/u,
  /^\[output truncated; full output: .+\]$/u,
  /^\[some output was dropped from memory; full output: .+\]$/u,
];

/** 展示偏好快照（window/display-prefs 的产物；format 层子集 + 过滤项）。 */
export interface RenderPrefs extends FormatPrefs {
  showTools?: { pattern?: RegExp; maxArgLines?: number }
  showToolsResult?: { pattern?: RegExp; maxResultLines?: number }
  showThinking?: { enabled?: boolean; maxLines?: number }
  showCompactSummary?: { maxLines?: number }
  showSubagentResult?: boolean
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

function matches(pattern: unknown, name: unknown): boolean {
  return pattern instanceof RegExp && pattern.test(String(name ?? ''));
}

function isMarkdown(prefs: RenderPrefs | undefined): boolean {
  return prefs?.markdown === true;
}

function normalize(text: unknown): string {
  return String(text ?? '').replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
}

function stripBlankEdges(text: unknown): string {
  return String(text ?? '')
    .replace(/^(?:[ \t]*\n)+/u, '')
    .replace(/(?:\n[ \t]*)+$/u, '');
}

function clampLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return value < -1 ? -1 : value;
}

function argLimit(prefs: RenderPrefs | undefined): number {
  return clampLimit(prefs?.showTools?.maxArgLines, DEFAULT_TOOL_ARG_LINES);
}

function resultLimit(prefs: RenderPrefs | undefined): number {
  return clampLimit(prefs?.showToolsResult?.maxResultLines, DEFAULT_TOOL_RESULT_LINES);
}

function thinkingPrefs(prefs: RenderPrefs | undefined): { enabled: boolean; maxLines: number } {
  const value = prefs?.showThinking ?? {};
  return {
    enabled: value.enabled !== false,
    maxLines: value.maxLines !== undefined && Number.isFinite(value.maxLines)
      ? value.maxLines
      : DEFAULT_THINKING_LINES,
  };
}

function parseArgs(argsRaw: unknown): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(String(argsRaw ?? ''));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function callVisible(name: string, prefs: RenderPrefs | undefined): boolean {
  return matches(prefs?.showTools?.pattern, name);
}

function resultVisible(name: string, prefs: RenderPrefs | undefined): boolean {
  return matches(prefs?.showToolsResult?.pattern, name);
}

// ---------------------------------------------------------------- call

/** 工具名带 callId 的显示（tools-and-rendering §1）：`bash(callId: c1)`；没有 callId 时原样。 */
function callLabel(name: string, callId: string | undefined): string {
  return nonEmpty(callId) ? `${name}(callId: ${callId})` : name;
}

/**
 * Give a rendered call header its callId: the leading `[name]` / `**name**`
 * becomes `[name(callId: …)]` / `**name(callId: …)**`. Used only when the
 * call is shown without its result.
 */
function headerWithCallId(header: string, name: string, callId: string | undefined): string {
  if (!nonEmpty(callId)) return header;
  const label = callLabel(name, callId);
  return header
    .replace(`[${name}]`, () => `[${label}]`)
    .replace(`**${name}**`, () => `**${label}**`);
}

/** Collapse/normalize raw JSON args for display; explicit `""` means no args. */
function argsText(argsRaw: unknown): string {
  const collapsed = collapseWhitespace(argsRaw);
  if (collapsed === '""') return '';
  return collapsed
    .replace(/^([{[])\s+/u, '$1')
    .replace(/\s+([}\]])$/u, '$1');
}

function genericCall(name: string, argsRaw: string, prefs: RenderPrefs | undefined): string {
  const args = truncateLine(argsText(argsRaw), argsLineWidth(prefs));
  if (isMarkdown(prefs)) {
    return args === '' ? `**${name}**()` : `**${name}**(${inlineCode(args)})`;
  }
  return args === '' ? `[${name}] ()` : `[${name}] (${args})`;
}

/**
 * glob/grep call header: the search title from dsh-tui's search card
 * (`Glob <pattern> in <path>`, `Grep <pattern> in <path> (<include>)`), not the
 * raw argument JSON. Malformed arguments keep the generic fallback.
 */
function searchCall(name: string, argsRaw: string, prefs: RenderPrefs | undefined): string {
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

/** Declared present files (path + optional one-line description). */
function presentFiles(args: Record<string, unknown> | undefined): Array<{ path: string; description?: string }> | undefined {
  if (!args || !Array.isArray(args.files)) return undefined;
  const files: Array<{ path: string; description?: string }> = [];
  for (const entry of args.files) {
    if (!entry || typeof entry !== 'object') continue;
    const view = entry as Record<string, unknown>;
    if (typeof view.path !== 'string' || view.path.trim() === '') continue;
    const description = typeof view.description === 'string'
      ? view.description.replace(/\s+/gu, ' ').trim()
      : '';
    files.push({
      path: view.path,
      ...(description === '' ? {} : { description }),
    });
  }
  return files;
}

/** present call header: dsh-tui's delivery card count, e.g. `present(2 个文件)`. */
function presentCall(argsRaw: string, prefs: RenderPrefs | undefined): string {
  const files = presentFiles(parseArgs(argsRaw));
  if (files === undefined || files.length === 0) return genericCall(PRESENT, argsRaw, prefs);
  const title = `${files.length} 个文件`;
  return isMarkdown(prefs) ? `**${PRESENT}**(${title})` : `[${PRESENT}] ${title}`;
}

/**
 * job control call header: show the job id instead of raw JSON. `wait` is the
 * only job_output option worth surfacing; timeout_ms and the kill reason stay
 * hidden (they are execution details, not identity).
 */
function jobCall(name: string, argsRaw: string, prefs: RenderPrefs | undefined): string {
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

/**
 * Parse a complete host file envelope. The match is anchored and the body is
 * greedy so an embedded `\n</content>` cannot truncate early. A `<path>` token
 * is only trusted when it belongs to this complete envelope.
 */
function parseFileEnvelope(text: unknown): { path: string | undefined; content: string } | undefined {
  const match = /^<path>([^\n]*)<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*)\r?\n<\/content>\s*$/u
    .exec(String(text ?? ''));
  if (!match) return undefined;
  return {
    path: nonEmpty(match[1]) ? match[1] : undefined,
    content: match[2],
  };
}

function argsFilePath(argsRaw: string): string | undefined {
  const args = parseArgs(argsRaw);
  const filePath = args?.file_path;
  return nonEmpty(filePath) ? filePath as string : undefined;
}

function resultPath(argsRaw: string, result: ToolResult | undefined): string | undefined {
  const meta = result?.meta as Record<string, unknown> | null | undefined;
  if (meta !== null && meta !== undefined && typeof meta.path === 'string' && meta.path.trim() !== '') {
    return meta.path;
  }
  const envelope = parseFileEnvelope(result?.text);
  if (envelope?.path !== undefined) return envelope.path;
  return argsFilePath(argsRaw);
}

function fileCall(name: string, argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs | undefined): string {
  const path = resultPath(argsRaw, result);
  if (!nonEmpty(path)) return genericCall(name, argsRaw, prefs);
  const shown = truncateLine(path, argsLineWidth(prefs));
  if (isMarkdown(prefs)) return `**${name}**(${inlineCode(shown)})`;
  return `[${name}] ${shown}`;
}

/** bash command lines from the parsed args, or the collapsed raw args. */
function bashCommandLines(argsRaw: string): string[] {
  const args = parseArgs(argsRaw);
  if (args && typeof args.command === 'string') {
    const command = args.command.replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
    if (command.trim() === '') return [];
    return command.split('\n');
  }
  const raw = collapseWhitespace(argsRaw);
  return raw === '' ? [] : [raw];
}

function bashCall(argsRaw: string, prefs: RenderPrefs | undefined): string {
  const lines = bashCommandLines(argsRaw);
  const limit = argLimit(prefs);
  // No command means no arguments: `()` even when maxArgLines hides parameters.
  if (lines.length === 0) return isMarkdown(prefs) ? `**${BASH}**()` : `[${BASH}] ()`;
  // maxArgLines=0 hides existing parameters: `[bash]`, not `[bash] ()`.
  if (limit === 0) return isMarkdown(prefs) ? `**${BASH}**` : `[${BASH}]`;

  const truncated = limit !== -1 && lines.length > limit;
  const shown = (truncated ? lines.slice(0, limit) : lines)
    .map((line) => truncateLine(line, argsLineWidth(prefs)));
  const display = truncated ? [...shown, ELLIPSIS] : shown;

  if (isMarkdown(prefs)) {
    if (display.length === 1) return `**${BASH}**(${inlineCode(display[0])})`;
    return `**${BASH}**\n\n${fenced(display.join('\n'), BASH)}`;
  }
  return `[${BASH}] (${display.join('\n')})`;
}

// Tool-specific formatting extends here and in `resultSection`. Keep the
// generic fallback until several tools need genuinely different shapes; a
// small name -> formatter table is enough at that point (no presenter layer).
// `result` is only used to recover a file path for read/write/edit calls.
function toolCall(name: string, argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs | undefined): string {
  if (name === BASH) return bashCall(argsRaw, prefs);
  if (SEARCH_TOOLS.has(name)) return searchCall(name, argsRaw, prefs);
  if (JOB_TOOLS.has(name)) return jobCall(name, argsRaw, prefs);
  if (name === PRESENT) return presentCall(argsRaw, prefs);
  if (FILE_TOOLS.has(name)) return fileCall(name, argsRaw, result, prefs);
  return genericCall(name, argsRaw, prefs);
}

function joinCallResult(header: string, body: string, prefs: RenderPrefs | undefined): string {
  if (body === '') return header;
  // Markdown only needs a paragraph break here; the thematic break is reserved
  // for joins between sections/blocks, not between a call and its result.
  return isMarkdown(prefs) ? `${header}\n\n${body}` : `${header}\n${body}`;
}

// ---------------------------------------------------------------- result

function errorText(result: ToolResult | undefined): string {
  const error: ToolResultError | undefined | null = result?.error;
  const combined = error
    && nonEmpty(error.name)
    && nonEmpty(error.code)
    ? `${error.name}: ${error.code}${nonEmpty(error.reason) ? ` — ${error.reason}` : ''}`
    : '';
  return combined || String(result?.text ?? '').trim() || UNKNOWN_ERROR;
}

function errorSection(result: ToolResult, prefs: RenderPrefs | undefined): string {
  const limit = resultLimit(prefs);
  const marker = isMarkdown(prefs) ? TOOL_ERROR_MARKER_MARKDOWN : TOOL_ERROR_MARKER;
  if (limit === 0) return marker;

  const text = errorText(result);
  const body = truncateResult(text, limit, toolResultsLineWidth(prefs)) || UNKNOWN_ERROR;
  return isMarkdown(prefs) ? `${marker}\n\n${fenced(body, 'text')}` : `${marker}\n${body}`;
}

function isStatusLine(line: string): boolean {
  const value = line.trim();
  return STATUS_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Strip DSH status markers from the end of a bash result. Only the trailing
 * run is considered; `[output truncated; ...]` can also appear mid-body (before
 * `[stderr]`) and stays there. `[exit code: 0]` is hidden.
 */
function splitStatus(text: string): { body: string; status: string[] } {
  const lines = normalize(text).split('\n');
  if (lines.length === 1 && lines[0] === '') return { body: '', status: [] };

  const status: string[] = [];
  while (lines.length > 0 && isStatusLine(lines[lines.length - 1])) {
    status.unshift(lines.pop() as string);
  }
  return {
    body: lines.join('\n'),
    status: status.filter((line) => !/^\[exit code: 0\]$/u.test(line.trim())),
  };
}

/**
 * Split the remaining bash text on the last standalone `[stderr]` line.
 * The structural newline before the marker is dropped; an empty stderr section
 * removes the marker. A line that happens to be exactly `[stderr]` in command
 * output can therefore split incorrectly (documented limitation).
 */
function splitStderr(text: string): { stdout: string[]; stderr: string[] } {
  if (text === '') return { stdout: [], stderr: [] };
  const lines = text.split('\n');
  let index = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim() === '[stderr]') {
      index = i;
      break;
    }
  }
  if (index === -1) return { stdout: lines, stderr: [] };

  const stdout = lines.slice(0, index);
  while (stdout.length > 0 && stdout[stdout.length - 1] === '') stdout.pop();
  const stderr = lines.slice(index + 1);
  if (stderr.join('\n').trim() === '') return { stdout, stderr: [] };
  return { stdout, stderr };
}

/** ceil(B/2) per stream, with unused quota borrowed by the other stream. */
function bashBudget(stdoutLines: string[], stderrLines: string[], limit: number): { stdout: string[]; stderr: string[] } {
  if (limit < 0) return { stdout: stdoutLines, stderr: stderrLines };
  const q = Math.ceil(limit / 2);
  let stdoutQuota = q;
  let stderrQuota = q;
  if (stdoutLines.length < q) stderrQuota += q - stdoutLines.length;
  if (stderrLines.length < q) stdoutQuota += q - stderrLines.length;
  return {
    stdout: stdoutLines.slice(0, stdoutQuota),
    stderr: stderrLines.slice(0, stderrQuota),
  };
}

/** Wrap each status line as inline code for markdown (one line per entry). */
function inlineStatusLines(text: string): string {
  return String(text ?? '')
    .split('\n')
    .map(line => inlineCode(line))
    .join('\n');
}

function bashSection(result: ToolResult, prefs: RenderPrefs | undefined): string {
  const limit = resultLimit(prefs);
  const { body, status } = splitStatus(normalize(result?.text));
  const statusText = isMarkdown(prefs)
    ? inlineStatusLines(status.join('\n'))
    : status.join('\n');

  if (limit === 0) return statusText;

  const { stdout, stderr } = body.trim() === ''
    ? { stdout: [] as string[], stderr: [] as string[] }
    : splitStderr(body);
  const width = toolResultsLineWidth(prefs);
  let content: string;

  if (stdout.length === 0 && stderr.length === 0) {
    content = NO_OUTPUT;
  } else {
    const shown = bashBudget(stdout, stderr, limit);
    const lines: string[] = [];
    if (shown.stdout.length > 0) {
      lines.push(...shown.stdout.map((line) => truncateLine(line, width)));
      if (stdout.length > shown.stdout.length) lines.push(ELLIPSIS);
    }
    if (shown.stderr.length > 0) {
      lines.push('[stderr]');
      lines.push(...shown.stderr.map((line) => truncateLine(line, width)));
      if (stderr.length > shown.stderr.length) lines.push(ELLIPSIS);
    }
    content = lines.join('\n');
  }

  if (isMarkdown(prefs)) {
    return [fenced(content, 'text'), statusText].filter(nonEmpty).join('\n\n');
  }
  return [content, statusText].filter(nonEmpty).join('\n');
}

function genericSection(result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const limit = resultLimit(prefs);
  if (limit === 0) return '';

  const text = String(result?.text ?? '');
  if (text.trim() === '') return standalone ? NO_OUTPUT : '';

  const body = truncateResult(text, limit, toolResultsLineWidth(prefs));
  if (body === '') return '';
  return isMarkdown(prefs) ? fenced(body, 'text') : body;
}

function fileContent(name: string, result: ToolResult): string {
  if (FILE_TOOLS.has(name)) {
    const envelope = parseFileEnvelope(result?.text);
    if (envelope !== undefined) return envelope.content;
  }
  return String(result?.text ?? '');
}

/**
 * `- old` / `+ new` lines from `result.meta.diffs`. `oldText: null` means the
 * before-image is unknown (pure insertion / new file) and yields no `-` lines.
 * Non-`oldText/newText` shapes (patch-carrying backends) are ignored.
 */
function diffLines(diffs: unknown): string[] {
  const lines: string[] = [];
  for (const diff of Array.isArray(diffs) ? diffs : []) {
    if (!diff || typeof diff !== 'object') continue;
    const view = diff as Record<string, unknown>;
    if (typeof view.oldText === 'string') {
      for (const line of normalize(view.oldText).split('\n')) {
        if (line !== '') lines.push(`- ${line}`);
      }
    }
    if (typeof view.newText === 'string') {
      for (const line of normalize(view.newText).split('\n')) {
        if (line !== '') lines.push(`+ ${line}`);
      }
    }
  }
  return lines;
}

function fileSection(name: string, result: ToolResult, prefs: RenderPrefs | undefined): string {
  const limit = resultLimit(prefs);
  const text = normalize(fileContent(name, result));
  const width = toolResultsLineWidth(prefs);

  if (name === 'read') {
    if (limit === 0) return '';
    const body = text.trim() === ''
      ? NO_OUTPUT
      : truncateResult(text, limit, width);
    if (body === '') return '';
    return isMarkdown(prefs) ? fenced(body, 'text') : body;
  }

  // write/edit: host confirmation is unbudgeted, diff lines consume the budget.
  const host = text.trim() === '' ? '' : truncateResult(text, -1, width);
  let diff = '';
  if (limit !== 0) {
    const meta = result?.meta as Record<string, unknown> | null | undefined;
    const all = diffLines(meta === null || meta === undefined ? undefined : meta.diffs);
    const shown = limit < 0 ? all : all.slice(0, limit);
    if (shown.length > 0) {
      const lines = shown.map((line) => truncateLine(line, width));
      if (limit >= 0 && all.length > shown.length) lines.push(ELLIPSIS);
      diff = lines.join('\n');
    }
  }

  if (host === '' && diff === '') {
    if (limit === 0) return '';
    return isMarkdown(prefs) ? fenced(NO_OUTPUT, 'text') : NO_OUTPUT;
  }
  if (isMarkdown(prefs)) {
    return [host, diff === '' ? '' : fenced(diff, 'diff')]
      .filter(nonEmpty)
      .join('\n\n');
  }
  return [host, diff].filter(nonEmpty).join('\n');
}

/** glob 的 paths meta（searchMeta 收窄产物）。 */
interface PathsMeta {
  shape: 'paths'
  paths: string[]
  truncated?: boolean
  total?: number
}

/** grep 的 matches meta（searchMeta 收窄产物）。 */
interface MatchesMeta {
  shape: 'matches'
  files: Array<{ path: string; matches: Array<{ lineNumber: number; line: string }> }>
  truncated?: boolean
  total?: number
}

/** Narrow DSH's search `presentationMeta` for glob/grep. */
function searchMeta(result: ToolResult | undefined): PathsMeta | MatchesMeta | undefined {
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
function searchBody(lines: string[], total: number | undefined, prefs: RenderPrefs | undefined): string {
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

function globSection(result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const meta = searchMeta(result);
  if (meta?.shape === 'paths' && meta.paths.length > 0) {
    const body = searchBody(
      meta.paths,
      meta.truncated === true && Number.isFinite(meta.total) ? meta.total : undefined,
      prefs,
    );
    if (body === '') return '';
    return isMarkdown(prefs) ? fenced(body, 'text') : body;
  }
  return genericSection(result, prefs, standalone);
}

function grepSection(result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const meta = searchMeta(result);
  if (meta?.shape === 'matches' && meta.files.length > 0) {
    const lines: string[] = [];
    for (const file of meta.files) {
      lines.push(file.path);
      for (const match of file.matches) lines.push(`${match.lineNumber}: ${match.line}`);
    }
    const body = searchBody(
      lines,
      meta.truncated === true && Number.isFinite(meta.total) ? meta.total : undefined,
      prefs,
    );
    if (body === '') return '';
    return isMarkdown(prefs) ? fenced(body, 'text') : body;
  }
  return genericSection(result, prefs, standalone);
}

/** `Presented <absolute>` lines from a settled present result, in call order. */
function presentedPaths(text: unknown): string[] {
  const paths: string[] = [];
  for (const line of normalize(text).split('\n')) {
    const match = /^Presented (.*)$/u.exec(line);
    if (match !== null && match[1].trim() !== '') paths.push(match[1]);
  }
  return paths;
}

function presentSection(argsRaw: string | undefined, result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const declared = presentFiles(parseArgs(argsRaw));
  const resolved = presentedPaths(result?.text);
  const lines: string[] = [];

  if (declared !== undefined && declared.length > 0) {
    // The tool renders one resolved path per declared file, in call order.
    const targets = resolved.length === declared.length ? resolved : undefined;
    for (let index = 0; index < declared.length; index += 1) {
      const file = declared[index];
      const target = targets === undefined ? file.path : targets[index];
      lines.push(file.description === undefined ? target : `${target} — ${file.description}`);
    }
  } else if (resolved.length > 0) {
    lines.push(...resolved);
  } else {
    return genericSection(result, prefs, standalone);
  }

  const limit = resultLimit(prefs);
  if (limit === 0) return '';
  const body = truncateResult(lines.join('\n'), limit, toolResultsLineWidth(prefs));
  if (body === '') return '';
  return isMarkdown(prefs) ? fenced(body, 'text') : body;
}

const JOB_STATUS = /^\[status: .+\]$/u;

/**
 * job_output body: the consuming read's delta, then the host's trailing
 * `[status: …]` (and an optional `[output truncated]` marker) outside the
 * line budget. The status must stay visible even when the delta is long.
 */
function jobOutputSection(result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const lines = normalize(result?.text).split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const status = lines.length > 0 && JOB_STATUS.test(lines[lines.length - 1].trim())
    ? (lines.pop() as string).trim()
    : undefined;
  if (status === undefined) return genericSection(result, prefs, standalone);

  let trailer = status;
  if (lines.length > 0 && lines[lines.length - 1].trim() === '[output truncated]') {
    lines.pop();
    trailer = `[output truncated]\n${status}`;
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const trailerText = isMarkdown(prefs) ? inlineStatusLines(trailer) : trailer;

  const limit = resultLimit(prefs);
  const body = limit === 0
    ? ''
    : truncateResult(lines.join('\n'), limit, toolResultsLineWidth(prefs));
  if (body === '') return trailerText;
  return isMarkdown(prefs) ? fenced(body, 'text') + `\n\n${trailerText}` : `${body}\n${trailerText}`;
}

function resultSection(
  name: string,
  result: ToolResult | undefined,
  prefs: RenderPrefs | undefined,
  standalone = false,
  argsRaw?: string,
): string {
  if (!result) return '';
  if (result.isError === true || result.error != null) return errorSection(result, prefs);
  if (name === BASH) return bashSection(result, prefs);
  if (SEARCH_TOOLS.has(name)) {
    return name === 'glob'
      ? globSection(result, prefs, standalone)
      : grepSection(result, prefs, standalone);
  }
  if (name === 'job_output') return jobOutputSection(result, prefs, standalone);
  if (name === PRESENT) return presentSection(argsRaw, result, prefs, standalone);
  if (FILE_TOOLS.has(name)) return fileSection(name, result, prefs);
  return genericSection(result, prefs, standalone);
}

function renderToolUnit(
  name: string,
  argsRaw: string,
  result: ToolResult | undefined,
  prefs: RenderPrefs | undefined,
  callId?: string,
): string {
  if (name === 'ask_user_question') return '';
  if (!callVisible(name, prefs)) return '';

  // 旁边没有结果时标注 callId（tools-and-rendering §1）；结果只是被过滤时不标。
  const header = headerWithCallId(toolCall(name, argsRaw, result, prefs), name, result === undefined ? callId : undefined);
  if (!result || !resultVisible(name, prefs)) return header;
  return joinCallResult(header, resultSection(name, result, prefs, false, argsRaw), prefs);
}

// ---------------------------------------------------------------- assistant

function thinkingHeader(thinkingMs: number | undefined, prefs: RenderPrefs | undefined): string {
  const seconds = thinkingMs !== undefined && Number.isFinite(thinkingMs) && thinkingMs >= 1000
    ? Math.floor(thinkingMs / 1000)
    : undefined;
  if (isMarkdown(prefs)) {
    return seconds === undefined ? '_思考_' : `_思考 · ${seconds}s_`;
  }
  return seconds === undefined ? '[思考]' : `[思考] · ${seconds}s`;
}

function blockquote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
}

function textSection(text: unknown, prefs: RenderPrefs | undefined): string {
  const value = stripBlankEdges(String(text ?? ''));
  if (value.trim() === '') return '';
  return truncateTextLines(value, textResultsLineWidth(prefs));
}

/**
 * Shared A/E rendering: thinking, text, then absorbed tool segments. A with
 * no visible content stays empty.
 */
function renderAssistant(
  block: { reasoningText?: string; text?: string; thinkingMs?: number; segments?: unknown } | undefined,
  prefs: RenderPrefs | undefined,
): string {
  const sections: string[] = [];
  const reasoning = String(block?.reasoningText ?? '');
  const thinking = thinkingPrefs(prefs);

  if (thinking.enabled && reasoning.trim() !== '') {
    const content = thinking.maxLines === 0
      ? ''
      : truncateText(reasoning, thinking.maxLines, textResultsLineWidth(prefs));
    const header = thinkingHeader(block?.thinkingMs, prefs);
    if (content === '') {
      sections.push(header);
    } else {
      sections.push(isMarkdown(prefs) ? `${header}\n${blockquote(content)}` : `${header}\n${content}`);
    }
  }

  const body = textSection(block?.text, prefs);
  if (body !== '') sections.push(body);

  for (const segment of Array.isArray(block?.segments) ? block.segments : []) {
    if (!segment) continue;
    // 宿主数据信任边界：segment 形状由 machine 构造（AssistantSegment），这里一次收窄。
    const view = segment as { callId?: string; name: string; argsRaw: string; result?: ToolResult };
    const unit = renderToolUnit(view.name, view.argsRaw, view.result, prefs, view.callId);
    if (unit !== '') sections.push(unit);
  }

  return joinSections(sections, prefs);
}

/**
 * E (output-flow §2.4): the fixed non-complete header, then the A-style
 * thinking/text of the attempt. Never empty.
 */
function renderAttempt(block: { reasoningText?: string; text?: string; thinkingMs?: number }, prefs: RenderPrefs | undefined): string {
  const body = renderAssistant(block, prefs);
  if (body === '') return ATTEMPT_HEADER;
  return isMarkdown(prefs) ? `${ATTEMPT_HEADER}\n\n${body}` : `${ATTEMPT_HEADER}\n${body}`;
}

// ---------------------------------------------------------------- N/K/C

function renderN(block: { source?: string; text?: string }, prefs: RenderPrefs | undefined): string {
  if (block.source === 'subagent-settled' && !prefs?.showSubagentResult) return '';
  const label = N_LABELS[block.source ?? ''];
  if (!label) return '';

  const text = String(block.text ?? '');
  if (text.trim() === '') return '';
  const limited = truncateLines(text, 20);
  return isMarkdown(prefs)
    ? `**[${label}]**\n\n${limited}`
    : `[${label}]\n${limited}`;
}

// K：开始/结束/中止三种实时输出（output-flow §2.6）。ctx 取 machine 在事件时刻给出的
// 上下文占用，口径同 footer；结束气泡的摘要行数由 `/show-compact-summary` 控制
// （-1 不限制，0 只显示头部；不应用宽度截断）。
function renderK(block: CompactBlock, prefs: RenderPrefs | undefined): string {
  const markdown = isMarkdown(prefs);
  const suffix = `，当前ctx ${formatCtx(block.ctx?.used, block.ctx?.window)}`;
  if (block.phase === 'start') {
    return markdown ? `**[压缩]** 已开始压缩${suffix}` : `[压缩] 已开始压缩${suffix}`;
  }
  if (block.phase === 'abort') {
    return markdown ? '**[压缩]** 压缩已中止。' : '[压缩] 压缩已中止。';
  }
  if (block.phase !== 'end') return '';
  const head = markdown ? `**[压缩]** 压缩已结束${suffix}` : `[压缩] 压缩已结束${suffix}`;
  const summary = String(block.summaryText ?? '');
  const body = summary.trim() === ''
    ? ''
    : truncateLines(summary, prefs?.showCompactSummary?.maxLines ?? DEFAULT_COMPACT_SUMMARY_LINES);
  if (body === '') return head;
  return markdown ? `${head}，摘要：\n\n${body}` : `${head}，摘要：\n${body}`;
}

function renderC(block: { name?: string; callId?: string; result?: ToolResult }, prefs: RenderPrefs | undefined): string {
  if (block.name === 'ask_user_question') return '';

  const result = block.result;
  if (!result) return '';
  // Visibility and envelope classification use the original name; the header
  // fallback `工具` is only for an absent name.
  if (!callVisible(block.name ?? '', prefs) || !resultVisible(block.name ?? '', prefs)) return '';
  const displayName = callLabel(nonEmpty(block.name) ? String(block.name) : '工具', block.callId);

  const header = isMarkdown(prefs)
    ? `**[工具结果]** ${displayName}`
    : `[工具结果] ${displayName}`;
  const body = resultSection(block.name ?? '', result, prefs, true);
  if (body === '') return header;
  return isMarkdown(prefs) ? `${header}\n\n${body}` : `${header}\n${body}`;
}

/**
 * Unexpected tool event (output-flow §2.3): a call/result arriving after its
 * step or turn ended, or a result with no matching call. Diagnostic text: it
 * ignores `/show-*` filters and has the same shape in plain and markdown mode.
 * It never enters the FIFO and carries no footer.
 */
function renderUnexpected(block: UnexpectedBlock, prefs: RenderPrefs | undefined): string {
  if (block.variant === 'call') {
    // Reuse the plain call header, dropping its leading `[tool]` tag.
    const plain = toolCall(block.name, block.argsRaw ?? '', undefined, { ...prefs, markdown: false });
    const detail = plain.replace(/^\[[^\]]*\]\s?/u, '');
    const label = callLabel(block.name, block.callId);
    return detail === '' ? `${UNEXPECTED_CALL_TAG} ${label}` : `${UNEXPECTED_CALL_TAG} ${label} ${detail}`;
  }
  // 查不到调用记录时 name 已经是 `callId <id>`，不重复标注。
  const label = block.name.startsWith('callId ') ? block.name : callLabel(block.name, block.callId);
  const header = `${UNEXPECTED_RESULT_TAG} ${label}`;
  if (!block.result) return header;
  const body = resultSection(block.name, block.result, prefs, true);
  if (body === '') return header;
  return isMarkdown(prefs) ? `${header}\n\n${body}` : `${header}\n${body}`;
}

/**
 * Render one block. `''` means hidden/empty; `finalize` still trims as a
 * defensive empty check.
 *
 * @param block A/B/C/E/N/回合结束提示/K block, or the realtime unexpected-tool shape
 * @param prefs complete display preference snapshot
 */
export function render(block: Block, prefs: RenderPrefs): string {
  if (!block || typeof block !== 'object') return '';

  let out: string;
  switch (block.kind) {
    case 'assistant':
      out = renderAssistant(block, prefs);
      break;
    case 'tool':
      // 未结束工具调用（output-flow §2.2 异常）：固定提示行，诊断文本不受 /show-* 影响。
      out = block.unfinished === true
        ? `${UNFINISHED_CALL_TAG} ${callLabel(block.name, block.callId)}`
        : renderToolUnit(block.name, block.argsRaw, block.result, prefs, block.callId);
      break;
    case 'result':
      out = renderC(block, prefs);
      break;
    case 'attempt':
      out = renderAttempt(block, prefs);
      break;
    case 'async':
      out = renderN(block, prefs);
      break;
    case 'turn-end':
      out = block.text;
      break;
    case 'compact':
      out = renderK(block, prefs);
      break;
    case 'unexpected':
      out = renderUnexpected(block, prefs);
      break;
    default:
      out = '';
  }
  return stripBlankEdges(out);
}
