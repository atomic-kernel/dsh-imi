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
  DEFAULT_THINKING_WIDTH,
  TOOL_ERROR_MARKER,
  TOOL_ERROR_MARKER_MARKDOWN,
  UNEXPECTED_CALL_TAG,
  UNEXPECTED_RESULT_TAG,
  UNFINISHED_CALL_TAG,
  UNKNOWN_ERROR,
  fenced,
  joinSections,
  textResultsLineWidth,
  toolResultsLineWidth,
  type FormatPrefs,
} from './format.js';
import { capLines, truncateLines, truncateResult, truncateTextLines } from './truncate.js';
import { formatCtx } from './footer.js';
import type { Block, CompactBlock, UnexpectedBlock, ToolResult, ToolResultError } from './blocks.js';
import { CONTENT_TOOLS, TOOL_MODULES } from './tools/index.js';
import type { ToolModule } from './tools/index.js';
import {
  callVisible, genericCall, genericSection, isMarkdown, isToolFailure, joinCallResult, nonEmpty, normalize,
  resultLimit, resultVisible,
} from './tools/shared.js';

const N_LABELS: Record<string, string> = {
  'tool-jobs': '任务',
  'subagent-settled': '子 agent',
  'agent-message': 'agent',
  'team-message': 'team',
  webhook: 'webhook',
  schedule: 'schedule',
};

/** 展示偏好快照（window/display-prefs 的产物；format 层子集 + 过滤项）。 */
export interface RenderPrefs extends FormatPrefs {
  showTools?: { pattern?: RegExp; maxArgLines?: number }
  showToolsResult?: { pattern?: RegExp; maxResultLines?: number }
  showThinking?: { enabled?: boolean; maxLines?: number; maxWidth?: number }
  showCompactSummary?: { maxLines?: number }
  showSubagentResult?: boolean
}

function stripBlankEdges(text: unknown): string {
  return String(text ?? '')
    .replace(/^(?:[ \t]*\n)+/u, '')
    .replace(/(?:\n[ \t]*)+$/u, '');
}

function thinkingPrefs(prefs: RenderPrefs | undefined): { enabled: boolean; maxLines: number; maxWidth: number } {
  const value = prefs?.showThinking ?? {};
  return {
    enabled: value.enabled !== false,
    maxLines: value.maxLines !== undefined && Number.isFinite(value.maxLines)
      ? value.maxLines
      : DEFAULT_THINKING_LINES,
    maxWidth: value.maxWidth ?? DEFAULT_THINKING_WIDTH,
  };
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

/** 分发表的模块查找：只认自有键，工具名为 `constructor` / `toString` 等时不会命中原型（按未登记处理）。 */
function toolModule(name: string): ToolModule | undefined {
  return Object.hasOwn(TOOL_MODULES, name) ? TOOL_MODULES[name] : undefined;
}

/** 分发表的调用头：模块未登记、或内容型工具的视图未命中时为 undefined（= 调用退回通用渲染）。 */
function moduleCall(name: string, argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs | undefined): string | undefined {
  return toolModule(name)?.call(argsRaw, result, prefs ?? {});
}

/** 专用工具走分发表（tools/index.ts，一工具一模块），退回通用时用通用调用头。`result` 只供 read 取 meta.path。 */
function toolCall(name: string, argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs | undefined): string {
  return moduleCall(name, argsRaw, result, prefs) ?? genericCall(name, argsRaw, prefs);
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

/**
 * 内容型工具且本次调用没有退回通用渲染时的错误文本：首行 `name: code — reason`
 * （name 与 code 都有才有），其后接宿主正文每一行；两者皆无时 `（未知错误）`。
 */
function contentErrorLines(result: ToolResult): string[] {
  const { name, code, reason } = result.error ?? {};
  const lines: string[] = [];
  if (nonEmpty(name) && nonEmpty(code)) {
    lines.push(`${name}: ${code}${nonEmpty(reason) ? ` — ${reason}` : ''}`);
  }
  const text = normalize(result.text);
  if (text.trim() !== '') lines.push(...text.split('\n'));
  return lines.length > 0 ? lines : [UNKNOWN_ERROR];
}

/**
 * 错误文本的两种组成（tools-and-rendering 失败规则）：内容型工具且调用未退回通用时用
 * contentErrorLines，其它情况沿用通用规则（`name: code — reason`，缺字段用结果文本）。
 */
function errorLines(name: string, result: ToolResult, prefs: RenderPrefs | undefined, argsRaw: string | undefined): string[] {
  const content = CONTENT_TOOLS.has(name) && moduleCall(name, argsRaw ?? '', result, prefs) !== undefined;
  return content ? contentErrorLines(result) : [errorText(result)];
}

/** 失败正文：标记（不占预算）+ 预算内错误文本（按 toolResultsLineWidth 截断）。 */
function errorSection(lines: string[], prefs: RenderPrefs | undefined): string {
  const limit = resultLimit(prefs);
  const marker = isMarkdown(prefs) ? TOOL_ERROR_MARKER_MARKDOWN : TOOL_ERROR_MARKER;
  if (limit === 0) return marker;

  const body = truncateResult(lines.join('\n'), limit, toolResultsLineWidth(prefs)) || UNKNOWN_ERROR;
  return isMarkdown(prefs) ? `${marker}\n\n${fenced(body, 'text')}` : `${marker}\n${body}`;
}

/**
 * 结果正文：失败走失败路径；成功查分发表，模块的 section 返回 undefined = 退回通用渲染。
 * 内容型工具不因 `/show-tools-result` 正则整体短路（确认句、状态句、文件行不受正则控制，
 * 内容由适配器自己隐藏）；只在退回通用渲染与失败文本上补回正则控制。
 * `argsRaw`：并入时（调用与结果同一条气泡）照常交给各工具的 section（present 用它取说明）；
 * 结果气泡（C、非预期结果）只有结果、没有调用参数，只有内容型工具的 section 才拿到 argsRaw
 * （apply_patch 的文件行顺序等），其它工具的 C 规则不变（tools-and-rendering §7）。
 */
function resultSection(
  name: string,
  result: ToolResult | undefined,
  prefs: RenderPrefs | undefined,
  standalone = false,
  argsRaw?: string,
): string {
  if (!result) return '';
  if (isToolFailure(result)) {
    if (CONTENT_TOOLS.has(name) && !resultVisible(name, prefs)) return '';
    return errorSection(errorLines(name, result, prefs, argsRaw), prefs);
  }
  const args = standalone && !CONTENT_TOOLS.has(name) ? undefined : argsRaw;
  const section = toolModule(name)?.section(result, prefs ?? {}, standalone, args);
  if (section !== undefined) return section;
  if (CONTENT_TOOLS.has(name) && !resultVisible(name, prefs)) return '';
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
  if (!result) return header;
  // 内容型工具的确认句、状态句、文件行不受 /show-tools-result 正则控制（内容由适配器自己按正则隐藏）。
  if (!resultVisible(name, prefs) && !CONTENT_TOOLS.has(name)) return header;
  return joinCallResult(header, resultSection(name, result, prefs, false, argsRaw), prefs);
}

// ---------------------------------------------------------------- assistant

/** 思考头（tools-and-rendering §8）：`思考（共<总行数>行）`，因行数限制省略时加 `，仅显示前<显示行数>行`；时长 >= 1s 才带 ` · Ns`。 */
function thinkingHeader(total: number, shown: number, thinkingMs: number | undefined, prefs: RenderPrefs | undefined): string {
  const seconds = thinkingMs !== undefined && Number.isFinite(thinkingMs) && thinkingMs >= 1000
    ? Math.floor(thinkingMs / 1000)
    : undefined;
  const label = `思考（共${total}行${shown < total ? `，仅显示前${shown}行` : ''}）`;
  if (isMarkdown(prefs)) {
    return seconds === undefined ? `_${label}_` : `_${label} · ${seconds}s_`;
  }
  return seconds === undefined ? `[${label}]` : `[${label}] · ${seconds}s`;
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
    // 行数口径（tools-and-rendering §8）：按换行拆分，去掉首尾空白行，中间空行计入。
    const { lines, total } = capLines(stripBlankEdges(normalize(reasoning)), thinking.maxLines, thinking.maxWidth);
    const content = lines.join('\n');
    const header = thinkingHeader(total, lines.length, block?.thinkingMs, prefs);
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
    const view = segment as { callId?: string; name: string; argsRaw: string; result?: ToolResult; unfinished?: boolean };
    // 未结束工具调用（tool-renderers §4.6 ②）：调用段已并入 A 但 step/end 时仍无结果，用警告行替换这一段，不显示内容。
    const unit = view.unfinished === true && view.result === undefined
      ? `${UNFINISHED_CALL_TAG} ${callLabel(view.name, view.callId)}`
      : renderToolUnit(view.name, view.argsRaw, view.result, prefs, view.callId);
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
    ? `**[${label}]**\n\n${fenced(limited, 'text')}`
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

function renderC(block: { name?: string; callId?: string; result?: ToolResult; argsRaw?: string }, prefs: RenderPrefs | undefined): string {
  if (block.name === 'ask_user_question') return '';

  const result = block.result;
  if (!result) return '';
  // Visibility and envelope classification use the original name; the header
  // fallback `工具` is only for an absent name.
  // 内容型工具不因 /show-tools-result 正则不匹配而整体隐藏：确认句、状态句、文件行照常，正文为空时只剩结果头也发出。
  const name = block.name ?? '';
  if (!callVisible(name, prefs) || (!CONTENT_TOOLS.has(name) && !resultVisible(name, prefs))) return '';
  const displayName = callLabel(nonEmpty(block.name) ? String(block.name) : '工具', block.callId);

  const header = isMarkdown(prefs)
    ? `**[工具结果]** ${displayName}`
    : `[工具结果] ${displayName}`;
  const body = resultSection(name, result, prefs, true, block.argsRaw);
  if (body === '') return header;
  return isMarkdown(prefs) ? `${header}\n\n${body}` : `${header}\n${body}`;
}

/**
 * Unexpected tool event (output-flow §2.3): a call/result arriving after its
 * step or turn ended, or a result with no matching call. Diagnostic text: it
 * ignores the `/show-*` regexes and has the same shape in plain and markdown
 * mode; a content body keeps the `/show-tools-result` line count. It never
 * enters the FIFO and carries no footer.
 */
function renderUnexpected(block: UnexpectedBlock, prefs: RenderPrefs | undefined): string {
  if (block.variant === 'call') {
    // Reuse the plain call text, dropping its leading `[tool]` tag; a
    // multi-line body (content tools) follows the label, unaffected by the
    // `/show-tools-result` regex (forced to match) but limited by its line count.
    const plain = toolCall(block.name, block.argsRaw ?? '', undefined, {
      ...prefs,
      markdown: false,
      showToolsResult: { ...prefs?.showToolsResult, pattern: /.*/ },
    });
    const detail = plain.replace(/^\[[^\]]*\]\s?/u, '');
    const label = callLabel(block.name, block.callId);
    return detail === '' ? `${UNEXPECTED_CALL_TAG} ${label}` : `${UNEXPECTED_CALL_TAG} ${label} ${detail}`;
  }
  // 查不到调用记录时 name 已经是 `callId <id>`，不重复标注。
  const label = block.name.startsWith('callId ') ? block.name : callLabel(block.name, block.callId);
  const header = `${UNEXPECTED_RESULT_TAG} ${label}`;
  if (!block.result) return header;
  const body = resultSection(block.name, block.result, prefs, true, block.argsRaw);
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
