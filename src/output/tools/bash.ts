/**
 * 命令类工具（bash / pwsh）：调用头 = 命令行；正文 = stdout/stderr 分流 + 预算外的状态行。
 *
 * pwsh 与 bash 共用本模块：DSH 的 dsh-tool-pwsh 渲染器是 dsh-tool-bash 的 deliberate twin
 * （dsh-tool-pwsh/src/render.ts），模型可见文本同形——stdout、单独一行 `[stderr]`、stderr、
 * 末尾各占一行的状态标记（exit 标记最后）；参数字段同名（命令也是 `command`）。两者只差
 * 调用头里的工具名与多行命令 fence 的语言（见 pwsh.ts）。
 */

import { ELLIPSIS, NO_OUTPUT, argsLineWidth, fenced, inlineCode, toolResultsLineWidth } from '../format.js';
import { collapseWhitespace, truncateLine } from '../truncate.js';
import { argLimit, inlineStatusLines, isMarkdown, nonEmpty, normalize, parseArgs, resultLimit } from './shared.js';
import type { ToolModule } from './index.js';
import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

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

/** 命令行：来自解析后的 args.command（可多行），否则用压成一行的原始参数。 */
function commandLines(argsRaw: string): string[] {
  const args = parseArgs(argsRaw);
  if (args && typeof args.command === 'string') {
    const command = args.command.replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
    if (command.trim() === '') return [];
    return command.split('\n');
  }
  const raw = collapseWhitespace(argsRaw);
  return raw === '' ? [] : [raw];
}

function isStatusLine(line: string): boolean {
  const value = line.trim();
  return STATUS_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Strip DSH status markers from the end of a shell result. Only the trailing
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
 * Split the remaining text on the last standalone `[stderr]` line.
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
function shellBudget(stdoutLines: string[], stderrLines: string[], limit: number): { stdout: string[]; stderr: string[] } {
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

function shellSection(result: ToolResult, prefs: RenderPrefs | undefined): string {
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
    const shown = shellBudget(stdout, stderr, limit);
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

/**
 * Build one shell tool's render module.
 * @param name - tool name in the call header (`bash` / `pwsh`).
 * @param lang - fence language for a multi-line command under markdown.
 * @returns the `{ call, section }` module for the dispatch table.
 */
export function defineShellTool(name: string, lang: string): ToolModule {
  function call(argsRaw: string, prefs: RenderPrefs | undefined): string {
    const lines = commandLines(argsRaw);
    const limit = argLimit(prefs);
    // No command means no arguments: `()` even when maxArgLines hides parameters.
    if (lines.length === 0) return isMarkdown(prefs) ? `**${name}**()` : `[${name}] ()`;
    // maxArgLines=0 hides existing parameters: `[bash]`, not `[bash] ()`.
    if (limit === 0) return isMarkdown(prefs) ? `**${name}**` : `[${name}]`;

    const truncated = limit !== -1 && lines.length > limit;
    const shown = (truncated ? lines.slice(0, limit) : lines)
      .map((line) => truncateLine(line, argsLineWidth(prefs)));
    // markdown 下行数为 1 时只显示第一行、不追加 `...`：省略已由 `/show-tools` 的行数设置说明（bash.md §3.1）。
    const display = truncated && !(limit === 1 && isMarkdown(prefs)) ? [...shown, ELLIPSIS] : shown;

    if (isMarkdown(prefs)) {
      if (display.length === 1) return `**${name}**(${inlineCode(display[0])})`;
      return `**${name}**\n\n${fenced(display.join('\n'), lang)}`;
    }
    return `[${name}] (${display.join('\n')})`;
  }
  return {
    call: (argsRaw, _result, prefs) => call(argsRaw, prefs),
    section: shellSection,
  } satisfies ToolModule;
}

export default defineShellTool('bash', 'bash');
