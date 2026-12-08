/**
 * Pure block renderer.
 *
 * Input is one of the A/B/C/E/N/K block shapes from design §4.2 plus a complete
 * Prefs snapshot.  Output is the block's final text; `''` means the block is
 * hidden and must be dropped by `finalize`.  No footer, no inter-block blank
 * lines, no host imports, no state.
 *
 * Plain and markdown share the same block/data path; only the text shapes and
 * the section joins differ (see docs/requirements/tools-and-rendering.md).
 */

import {
  ATTEMPT_WARNING,
  ELLIPSIS,
  NO_OUTPUT,
  TOOL_ERROR_MARKER,
  TOOL_ERROR_MARKER_MARKDOWN,
  UNKNOWN_ERROR,
  argsLineWidth,
  fenced,
  inlineCode,
  joinSections,
  textResultsLineWidth,
  toolResultsLineWidth,
} from './format.mjs';
import {
  collapseWhitespace,
  truncateLine,
  truncateLines,
  truncateResult,
  truncateText,
  truncateTextLines,
} from './truncate.mjs';

const BASH = 'bash';
const FILE_TOOLS = new Set(['read', 'write', 'edit']);
const N_LABELS = {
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

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function matches(pattern, name) {
  return pattern instanceof RegExp && pattern.test(String(name ?? ''));
}

function isMarkdown(prefs) {
  return prefs?.markdown === true;
}

function normalize(text) {
  return String(text ?? '').replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
}

function stripBlankEdges(text) {
  return String(text ?? '')
    .replace(/^(?:[ \t]*\n)+/u, '')
    .replace(/(?:\n[ \t]*)+$/u, '');
}

function clampLimit(value, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return value < -1 ? -1 : value;
}

function argLimit(prefs) {
  return clampLimit(prefs?.showTools?.maxArgLines, 1);
}

function resultLimit(prefs) {
  return clampLimit(prefs?.showToolsResult?.maxResultLines, 20);
}

function thinkingPrefs(prefs) {
  const value = prefs?.showThinking ?? {};
  return {
    enabled: value.enabled !== false,
    maxLines: Number.isFinite(value.maxLines) ? value.maxLines : 20,
  };
}

function parseArgs(argsRaw) {
  try {
    const value = JSON.parse(String(argsRaw ?? ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function callVisible(name, prefs) {
  return matches(prefs?.showTools?.pattern, name);
}

function resultVisible(name, prefs) {
  return matches(prefs?.showToolsResult?.pattern, name);
}

// ---------------------------------------------------------------- call

/** Collapse/normalize raw JSON args for display; explicit `""` means no args. */
function argsText(argsRaw) {
  const collapsed = collapseWhitespace(argsRaw);
  if (collapsed === '""') return '';
  return collapsed
    .replace(/^([{[])\s+/u, '$1')
    .replace(/\s+([}\]])$/u, '$1');
}

function genericCall(name, argsRaw, prefs) {
  const args = truncateLine(argsText(argsRaw), argsLineWidth(prefs));
  if (isMarkdown(prefs)) {
    return args === '' ? `**${name}**()` : `**${name}**(${inlineCode(args)})`;
  }
  return args === '' ? `[${name}] ()` : `[${name}] (${args})`;
}

/**
 * Parse a complete host file envelope. The match is anchored and the body is
 * greedy so an embedded `\n</content>` cannot truncate early. A `<path>` token
 * is only trusted when it belongs to this complete envelope.
 */
function parseFileEnvelope(text) {
  const match = /^<path>([^\n]*)<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*)\r?\n<\/content>\s*$/u
    .exec(String(text ?? ''));
  if (!match) return undefined;
  return {
    path: nonEmpty(match[1]) ? match[1] : undefined,
    content: match[2],
  };
}

function argsFilePath(argsRaw) {
  const args = parseArgs(argsRaw);
  return nonEmpty(args?.file_path) ? args.file_path : undefined;
}

function resultPath(argsRaw, result) {
  if (typeof result?.meta?.path === 'string' && result.meta.path.trim() !== '') {
    return result.meta.path;
  }
  const envelope = parseFileEnvelope(result?.text);
  if (envelope?.path !== undefined) return envelope.path;
  return argsFilePath(argsRaw);
}

function fileCall(name, argsRaw, result, prefs) {
  const path = resultPath(argsRaw, result);
  if (!nonEmpty(path)) return genericCall(name, argsRaw, prefs);
  const shown = truncateLine(path, argsLineWidth(prefs));
  if (isMarkdown(prefs)) return `**${name}**(${inlineCode(shown)})`;
  return `[${name}] ${shown}`;
}

/** bash command lines from the parsed args, or the collapsed raw args. */
function bashCommandLines(argsRaw) {
  const args = parseArgs(argsRaw);
  if (args && typeof args.command === 'string') {
    const command = args.command.replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
    if (command.trim() === '') return [];
    return command.split('\n');
  }
  const raw = collapseWhitespace(argsRaw);
  return raw === '' ? [] : [raw];
}

function bashCall(argsRaw, prefs) {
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
function toolCall(name, argsRaw, result, prefs) {
  if (name === BASH) return bashCall(argsRaw, prefs);
  if (FILE_TOOLS.has(name)) return fileCall(name, argsRaw, result, prefs);
  return genericCall(name, argsRaw, prefs);
}

function joinCallResult(header, body, prefs) {
  if (body === '') return header;
  return isMarkdown(prefs) ? `${header}\n\n---\n\n${body}` : `${header}\n${body}`;
}

// ---------------------------------------------------------------- result

function errorText(result) {
  const error = result?.error;
  const combined = error
    && nonEmpty(error.name)
    && nonEmpty(error.code)
    ? `${error.name}: ${error.code}${nonEmpty(error.reason) ? ` — ${error.reason}` : ''}`
    : '';
  return combined || String(result?.text ?? '').trim() || UNKNOWN_ERROR;
}

function errorSection(result, prefs) {
  const limit = resultLimit(prefs);
  const marker = isMarkdown(prefs) ? TOOL_ERROR_MARKER_MARKDOWN : TOOL_ERROR_MARKER;
  if (limit === 0) return marker;

  const text = errorText(result);
  const body = truncateResult(text, limit, toolResultsLineWidth(prefs)) || UNKNOWN_ERROR;
  return isMarkdown(prefs) ? `${marker}\n\n${fenced(body, 'text')}` : `${marker}\n${body}`;
}

function isStatusLine(line) {
  const value = line.trim();
  return STATUS_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Strip DSH status markers from the end of a bash result. Only the trailing
 * run is considered; `[output truncated; ...]` can also appear mid-body (before
 * `[stderr]`) and stays there. `[exit code: 0]` is hidden.
 */
function splitStatus(text) {
  const lines = normalize(text).split('\n');
  if (lines.length === 1 && lines[0] === '') return { body: '', status: [] };

  const status = [];
  while (lines.length > 0 && isStatusLine(lines[lines.length - 1])) {
    status.unshift(lines.pop());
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
function splitStderr(text) {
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
function bashBudget(stdoutLines, stderrLines, limit) {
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

function bashSection(result, prefs) {
  const limit = resultLimit(prefs);
  const { body, status } = splitStatus(normalize(result?.text));
  const statusText = status.join('\n');

  if (limit === 0) return statusText;

  const { stdout, stderr } = body.trim() === ''
    ? { stdout: [], stderr: [] }
    : splitStderr(body);
  const width = toolResultsLineWidth(prefs);
  let content;

  if (stdout.length === 0 && stderr.length === 0) {
    content = NO_OUTPUT;
  } else {
    const shown = bashBudget(stdout, stderr, limit);
    const lines = [];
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

function genericSection(result, prefs, standalone) {
  const limit = resultLimit(prefs);
  if (limit === 0) return '';

  const text = String(result?.text ?? '');
  if (text.trim() === '') return standalone ? NO_OUTPUT : '';

  const body = truncateResult(text, limit, toolResultsLineWidth(prefs));
  if (body === '') return '';
  return isMarkdown(prefs) ? fenced(body, 'text') : body;
}

function fileContent(name, result) {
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
function diffLines(diffs) {
  const lines = [];
  for (const diff of Array.isArray(diffs) ? diffs : []) {
    if (!diff || typeof diff !== 'object') continue;
    if (typeof diff.oldText === 'string') {
      for (const line of normalize(diff.oldText).split('\n')) {
        if (line !== '') lines.push(`- ${line}`);
      }
    }
    if (typeof diff.newText === 'string') {
      for (const line of normalize(diff.newText).split('\n')) {
        if (line !== '') lines.push(`+ ${line}`);
      }
    }
  }
  return lines;
}

function fileSection(name, result, prefs) {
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
    const all = diffLines(result?.meta?.diffs);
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

function resultSection(name, result, prefs, standalone = false) {
  if (!result) return '';
  if (result.isError === true || result.error != null) return errorSection(result, prefs);
  if (name === BASH) return bashSection(result, prefs);
  if (FILE_TOOLS.has(name)) return fileSection(name, result, prefs);
  return genericSection(result, prefs, standalone);
}

function renderToolUnit(name, argsRaw, result, prefs) {
  if (name === 'ask_user_question') return '';
  if (!callVisible(name, prefs)) return '';

  const header = toolCall(name, argsRaw, result, prefs);
  if (!result || !resultVisible(name, prefs)) return header;
  return joinCallResult(header, resultSection(name, result, prefs), prefs);
}

// ---------------------------------------------------------------- assistant

function thinkingHeader(thinkingMs, prefs) {
  const seconds = Number.isFinite(thinkingMs) && thinkingMs >= 1000
    ? Math.floor(thinkingMs / 1000)
    : undefined;
  if (isMarkdown(prefs)) {
    return seconds === undefined ? '_思考_' : `_思考 · ${seconds}s_`;
  }
  return seconds === undefined ? '[思考]' : `[思考] · ${seconds}s`;
}

function blockquote(text) {
  return text
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
}

function textSection(text, prefs) {
  const value = stripBlankEdges(String(text ?? ''));
  if (value.trim() === '') return '';
  return truncateTextLines(value, textResultsLineWidth(prefs));
}

/**
 * Shared A/E rendering. E (`warning: true`) appends the fixed interruption
 * warning and is never empty; A with no visible content stays empty.
 */
function renderAssistant(block, prefs, warning) {
  const sections = [];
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
    const unit = renderToolUnit(segment.name, segment.argsRaw, segment.result, prefs);
    if (unit !== '') sections.push(unit);
  }

  let text = joinSections(sections, prefs);
  if (warning === true) {
    if (text === '') return ATTEMPT_WARNING;
    text = isMarkdown(prefs) ? `${text}\n\n${ATTEMPT_WARNING}` : `${text}\n${ATTEMPT_WARNING}`;
  }
  return text;
}

// ---------------------------------------------------------------- N/K/C

function renderN(block, prefs) {
  if (block.source === 'subagent-settled' && !prefs?.showSubagentResult) return '';
  const label = N_LABELS[block.source];
  if (!label) return '';

  const text = String(block.text ?? '');
  if (text.trim() === '') return '';
  const limited = truncateLines(text, 20);
  return isMarkdown(prefs)
    ? `**[${label}]**\n\n${limited}`
    : `[${label}]\n${limited}`;
}

function renderK(block, prefs) {
  if (block.phase === 'start') {
    return isMarkdown(prefs) ? '**[压缩]** 已开始压缩。' : '[压缩] 已开始压缩。';
  }
  if (block.phase !== 'summary') return '';
  if (!prefs?.showCompact) return '';

  const summary = String(block.summaryText ?? '');
  if (summary.trim() === '') return '';
  return isMarkdown(prefs)
    ? `**[压缩摘要]**\n\n${summary}`
    : `[压缩摘要]\n${summary}`;
}

function renderC(block, prefs) {
  if (block.name === 'ask_user_question') return '';

  const result = block.result;
  if (!result) return '';
  // Visibility and envelope classification use the original name; the header
  // fallback `工具` is only for an absent name.
  if (!callVisible(block.name, prefs) || !resultVisible(block.name, prefs)) return '';
  const displayName = nonEmpty(block.name) ? block.name : '工具';

  const header = isMarkdown(prefs)
    ? `**[工具结果]** ${displayName}`
    : `[工具结果] ${displayName}`;
  const body = resultSection(block.name, result, prefs, true);
  if (body === '') return header;
  return isMarkdown(prefs) ? `${header}\n\n${body}` : `${header}\n${body}`;
}

/**
 * Render one block. `''` means hidden/empty; `finalize` still trims as a
 * defensive empty check.
 *
 * @param {object} block A/B/C/E/N/K block
 * @param {object} prefs complete display preference snapshot
 * @returns {string}
 */
export function render(block, prefs) {
  if (!block || typeof block !== 'object') return '';

  let out;
  switch (block.kind) {
    case 'assistant':
      out = renderAssistant(block, prefs, false);
      break;
    case 'tool':
      out = renderToolUnit(block.name, block.argsRaw, block.result, prefs);
      break;
    case 'result':
      out = renderC(block, prefs);
      break;
    case 'attempt':
      out = renderAssistant(block, prefs, true);
      break;
    case 'async':
      out = renderN(block, prefs);
      break;
    case 'compact':
      out = renderK(block, prefs);
      break;
    default:
      out = '';
  }
  return stripBlankEdges(out);
}
