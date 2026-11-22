/**
 * Pure block renderer.
 *
 * Input is one of the A/B/C/E/N/K block shapes from design §4.2 plus a complete
 * Prefs snapshot.  Output is the block's final text; `''` means the block is
 * hidden and must be dropped by `finalize`.  No footer, no inter-block blank
 * lines, no host imports, no state.
 */

import {
  collapseWhitespace,
  truncateLine,
  truncateLines,
  truncateResult,
} from './truncate.mjs';

const SPECIAL_TOOLS = new Set(['bash', 'read', 'write', 'edit']);
const FILE_TOOLS = new Set(['read', 'write', 'edit']);
const N_LABELS = {
  'tool-jobs': '任务',
  'subagent-settled': '子 agent',
  'agent-message': 'agent',
  'team-message': 'team',
  webhook: 'webhook',
  schedule: 'schedule',
};

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function matches(pattern, name) {
  return pattern instanceof RegExp && pattern.test(String(name ?? ''));
}

function parseArgs(argsRaw) {
  try {
    const value = JSON.parse(String(argsRaw ?? ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function stripBlankEdges(text) {
  return String(text ?? '').replace(/^\n+/u, '').replace(/\n+$/u, '');
}

function callVisible(name, prefs) {
  return matches(prefs.showTools.pattern, name);
}

function resultVisible(name, prefs) {
  return matches(prefs.showToolsResult.pattern, name);
}

function truncateArg(argsRaw, prefs) {
  const collapsed = collapseWhitespace(argsRaw);
  // F4 (accepted by lead): an explicit empty JSON string is a no-argument
  // call, and whitespace immediately inside outer JSON delimiters is display
  // padding. These two simplifications are locked by B17/B18.
  if (collapsed === '""') return '';
  const compact = collapsed
    .replace(/^([{\[])\s+/u, '$1')
    .replace(/\s+([}\]])$/u, '$1');
  return truncateLine(compact, prefs.toolArgMaxChars);
}

function truncatePath(path, prefs) {
  return truncateLine(String(path), prefs.toolArgMaxChars);
}

function argsFilePath(argsRaw) {
  const args = parseArgs(argsRaw);
  return nonEmpty(args?.file_path) ? args.file_path : undefined;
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

function resultPath(argsRaw, result) {
  if (typeof result?.meta?.path === 'string' && result.meta.path.trim() !== '') {
    return result.meta.path;
  }
  const envelope = parseFileEnvelope(result?.text);
  if (envelope?.path !== undefined) return envelope.path;
  return argsFilePath(argsRaw);
}

function errorText(result) {
  const error = result?.error;
  const combined = error
    && nonEmpty(error.name)
    && nonEmpty(error.code)
    ? `${error.name}: ${error.code}${nonEmpty(error.reason) ? ` — ${error.reason}` : ''}`
    : '';
  return combined || String(result?.text ?? '').trim() || '（未知错误）';
}

function toolResultText(name, result) {
  if (FILE_TOOLS.has(name)) {
    const envelope = parseFileEnvelope(result?.text);
    if (envelope !== undefined) return envelope.content;
  }
  return String(result?.text ?? '');
}

function resultBody(name, result, maxResultLines) {
  if (maxResultLines === 0) return '';
  if (result?.isError) return truncateResult(errorText(result), maxResultLines);

  const text = toolResultText(name, result);
  if (text.trim() === '') {
    if (name === 'bash' || name === 'read') return '（无输出）';
    if (name === 'write') return '（已写入）';
    if (name === 'edit') return '（已修改）';
    return '';
  }
  return truncateResult(text, maxResultLines);
}

function bashHeader(argsRaw, prefs) {
  const args = parseArgs(argsRaw);
  let lines = [];

  if (args && typeof args.command === 'string') {
    const command = args.command.replace(/\r\n?/gu, '\n');
    if (command.trim() !== '') {
      lines = command.replace(/\n+$/u, '').split('\n');
    }
  } else if (String(argsRaw ?? '').trim() !== '') {
    lines = [collapseWhitespace(argsRaw)];
  }

  lines = lines.map((line) => truncateLine(line, prefs.toolArgMaxChars));
  const configured = prefs.showTools.maxArgLines;
  const limit = configured === undefined ? -1 : (configured < -1 ? -1 : configured);
  if (limit === 0) lines = [];
  else if (limit !== -1 && lines.length > limit) lines = [...lines.slice(0, limit), '…'];
  return lines.length === 0 ? '[bash]' : `[bash] (${lines.join('\n')})`;
}

function fileHeader(name, argsRaw, result, prefs) {
  const path = resultPath(argsRaw, result);
  return nonEmpty(path) ? `[${name}] ${truncatePath(path, prefs)}` : `[${name}]`;
}

function normalHeader(name, argsRaw, result, prefs) {
  if (name === 'bash') return bashHeader(argsRaw, prefs);
  if (FILE_TOOLS.has(name)) return fileHeader(name, argsRaw, result, prefs);
  const args = truncateArg(argsRaw, prefs);
  return args === '' ? `[${name}]` : `[${name}] (${args})`;
}

function failureHeader(name, argsRaw, prefs) {
  const args = truncateArg(argsRaw, prefs);
  return args === '' ? `[工具失败] ${name}` : `[工具失败] ${name}(${args})`;
}

function toolHeader(name, argsRaw, result, prefs, failure = false) {
  if (failure && !SPECIAL_TOOLS.has(name)) return failureHeader(name, argsRaw, prefs);
  return normalHeader(name, argsRaw, result, prefs);
}

function renderToolUnit(name, argsRaw, result, prefs, context) {
  if (name === 'ask_user_question') return '';
  if (!callVisible(name, prefs)) return '';

  const failure = context === 'tool' && !SPECIAL_TOOLS.has(name) && result?.isError === true;
  const header = toolHeader(name, argsRaw, result, prefs, failure);
  if (!result) return header;
  if (!resultVisible(name, prefs)) return header;

  const body = resultBody(name, result, prefs.showToolsResult.maxResultLines);
  return body === '' ? header : `${header}\n${body}`;
}

function renderThinking(reasoningText, thinkingMs, showThinking) {
  if (!showThinking?.enabled) return '';
  const text = String(reasoningText ?? '');
  if (text.trim() === '') return '';

  let header = '[思考]';
  if (Number.isFinite(thinkingMs) && thinkingMs >= 1000) {
    header += ` · ${Math.floor(thinkingMs / 1000)}s`;
  }
  const content = showThinking.maxLines === 0 ? '' : truncateLines(text, showThinking.maxLines);
  return content === '' ? header : `${header}\n${content}`;
}

function renderA(block, prefs) {
  const sections = [];

  const thinking = renderThinking(block.reasoningText, block.thinkingMs, prefs.showThinking);
  if (thinking !== '') sections.push(thinking);

  const body = String(block.text ?? '');
  if (body.trim() !== '') sections.push(body);

  for (const segment of Array.isArray(block.segments) ? block.segments : []) {
    if (!segment) continue;
    const unit = renderToolUnit(segment.name, segment.argsRaw, segment.result, prefs, 'assistant');
    if (unit !== '') sections.push(unit);
  }

  return sections.join('\n\n');
}

function renderB(block, prefs) {
  return renderToolUnit(block.name, block.argsRaw, block.result, prefs, 'tool');
}

function renderC(block, prefs) {
  if (block.name === 'ask_user_question') return '';

  const result = block.result;
  if (!result) return '';
  // Visibility and envelope classification use the original name; the header
  // fallback `工具` is only for an absent name.
  if (!callVisible(block.name, prefs) || !resultVisible(block.name, prefs)) return '';
  const displayName = nonEmpty(block.name) ? block.name : '工具';

  const header = result.isError ? `[工具失败] ${displayName}` : `[工具结果] ${displayName}`;
  const maxResultLines = prefs.showToolsResult.maxResultLines;
  if (maxResultLines === 0) return header;

  let body;
  if (result.isError) {
    body = truncateResult(errorText(result), maxResultLines);
  } else {
    const text = toolResultText(block.name, result);
    body = text.trim() === '' ? '（无输出）' : truncateResult(text, maxResultLines);
  }
  return body === '' ? header : `${header}\n${body}`;
}

function renderE(block, prefs) {
  const thinkingEnabled = prefs.showThinking.enabled
    && String(block.reasoningText ?? '').trim() !== '';
  const body = String(block.text ?? '').trim() === '' ? '' : String(block.text);
  if (!thinkingEnabled && body === '') return '';

  const parts = [];
  if (thinkingEnabled) {
    const content = prefs.showThinking.maxLines === 0
      ? ''
      : truncateLines(block.reasoningText, prefs.showThinking.maxLines);
    if (content !== '') parts.push(content);
  }
  if (body !== '') parts.push(body);

  return parts.length === 0 ? '[尝试]' : `[尝试]\n${parts.join('\n\n')}`;
}

function renderN(block, prefs) {
  if (block.source === 'subagent-settled' && !prefs.showSubagentResult) return '';
  const label = N_LABELS[block.source];
  if (!label) return '';

  const text = String(block.text ?? '');
  if (text.trim() === '') return '';
  return `[${label}]\n${truncateLines(text, 20)}`;
}

function renderK(block, prefs) {
  if (block.phase === 'start') return '[压缩] 已开始压缩。';
  if (block.phase !== 'summary') return '';
  if (!prefs.showCompact) return '';

  const summary = String(block.summaryText ?? '');
  if (summary.trim() === '') return '';
  return `[压缩摘要]\n${summary}`;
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
      out = renderA(block, prefs);
      break;
    case 'tool':
      out = renderB(block, prefs);
      break;
    case 'result':
      out = renderC(block, prefs);
      break;
    case 'attempt':
      out = renderE(block, prefs);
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
