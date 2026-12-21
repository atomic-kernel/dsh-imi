/**
 * Pure block renderer.
 *
 * Input is one of the A/B/C/E/N/K block shapes (K is realtime output) from
 * design §4.2 plus a complete Prefs snapshot.  Output is the block's parts
 * (`BubblePart[]`: text, with inline images and presented files in place —
 * media.md §5); `[]` means the block is hidden and must be dropped by
 * `finalize`.  No footer, no inter-block blank lines, no host imports, no
 * state.  `readable` (宿主路径是否可读) is injected as a third argument: the
 * assistant body and `present` results turn readable absolute paths into
 * media parts; callers that omit it (attempt, realtime blocks) get text only.
 *
 * Plain and markdown share the same block/data path; only the text shapes and
 * the section joins differ (see docs/requirements/tools-and-rendering.md).
 * Without media the output is exactly one text part holding the same string
 * as before.
 */

import { isAbsolute } from 'node:path';
import type { Bubble, BubblePart } from '../backends.js';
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
  blockquote,
  fenced,
  hasVisibleParts,
  joinPartSections,
  sectionSeparator,
  textPart,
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

/**
 * 宿主路径是否可读（文件存在且是普通文件）。machine 注入；默认 `statSync().isFile()`，
 * SSH 等远程工作区的路径在本机读不到 → false，`![]()` 原样保留为文字。
 */
export type ReadableFn = (path: string) => boolean;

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

/** 首尾 text 部件去首尾空行（stripBlankEdges 的部件版）；空白 text 部件不留。 */
function finishParts(parts: BubblePart[]): BubblePart[] {
  const first = parts[0];
  if (first !== undefined && first.type === 'text') parts[0] = textPart(stripBlankEdges(first.text));
  const last = parts[parts.length - 1];
  if (parts.length > 1 && last !== undefined && last.type === 'text') {
    parts[parts.length - 1] = textPart(stripBlankEdges(last.text));
  }
  return parts.filter(part => part.type !== 'text' || part.text.trim() !== '');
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

/**
 * 模块的交付物（media.md §5.2）：present 成功结果里宿主可读的路径 → file 部件。
 * 在 `/show-tools`、`/show-tools-result` 门之外计算——工具卡可以隐藏，交付物不隐藏。
 * `readable` 未注入（实时块）时没有媒体。
 */
function toolMedia(name: string, result: ToolResult | undefined, argsRaw: string | undefined, readable: ReadableFn | undefined): BubblePart[] {
  if (result === undefined || readable === undefined || isToolFailure(result)) return [];
  return toolModule(name)?.media?.(result, argsRaw, readable) ?? [];
}

function renderToolUnit(
  name: string,
  argsRaw: string,
  result: ToolResult | undefined,
  prefs: RenderPrefs | undefined,
  callId?: string,
  readable?: ReadableFn,
): BubblePart[] {
  if (name === 'ask_user_question') return [];
  const media = toolMedia(name, result, argsRaw, readable);
  if (!callVisible(name, prefs)) return media;

  // 旁边没有结果时标注 callId（tools-and-rendering §1）；结果只是被过滤时不标。
  const header = headerWithCallId(toolCall(name, argsRaw, result, prefs), name, result === undefined ? callId : undefined);
  if (!result) return [textPart(header)];
  // 内容型工具的确认句、状态句、文件行不受 /show-tools-result 正则控制（内容由适配器自己按正则隐藏）。
  if (!resultVisible(name, prefs) && !CONTENT_TOOLS.has(name)) return [textPart(header), ...media];
  return [textPart(joinCallResult(header, resultSection(name, result, prefs, false, argsRaw), prefs)), ...media];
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

/**
 * 正文扫描（media.md §5.1）：代码整段跳过，图片语法原位换成 image 部件。
 * 交替 1 = 围栏代码块：≥3 个反引号开栏，闭栏长度不短于开栏（反向引用 + 其后不能再有反引号），
 *   未闭合到文末；本仓库 `fenced()` 产出的 ≥4 反引号围栏内嵌 ``` 也不会被误判为闭栏。
 * 交替 2 = 行内代码：反引号串与同长度反引号串配对。
 * 交替 3 = `![alt](path)` / `![alt](<path with spaces>)`，可带尾随 `"title"` / `'title'`。
 */
// 围栏只认反引号（设计 §5.1 只写反引号）；`~~~` 波浪线围栏是已知差异，模型极少用，不处理。
const IMAGE_SCAN = /(`{3,})[\s\S]*?(?:\1(?!`)|$)|(`+)[\s\S]*?\2(?!`)|!\[(?<alt>[^\]\n]*)\]\(\s*(?:<(?<angled>[^<>\n]*)>|(?<bare>[^\s()]+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/gu;

/**
 * Assistant body: text parts with inline images. Only a `![]()` whose path is
 * an absolute path readable on the host is extracted (and only when `readable`
 * is injected); everything else — fenced / inline code, http(s):, data:, relative
 * or unreadable paths — stays as text. Each run of text around an image becomes
 * its own text part, edge-stripped and width-capped like the body used to be.
 */
function textSection(text: unknown, prefs: RenderPrefs | undefined, readable: ReadableFn | undefined): BubblePart[] {
  const value = stripBlankEdges(String(text ?? ''));
  if (value.trim() === '') return [];
  const width = textResultsLineWidth(prefs);
  if (readable === undefined) return [textPart(truncateTextLines(value, width))];
  const parts: BubblePart[] = [];
  const pushText = (raw: string) => {
    const piece = stripBlankEdges(raw);
    if (piece.trim() !== '') parts.push(textPart(truncateTextLines(piece, width)));
  };
  let cursor = 0;
  for (const match of value.matchAll(IMAGE_SCAN)) {
    if (match[1] !== undefined || match[2] !== undefined) continue;
    const path = match.groups?.angled ?? match.groups?.bare ?? '';
    if (!isAbsolute(path) || !readable(path)) continue;
    pushText(value.slice(cursor, match.index));
    const alt = match.groups?.alt ?? '';
    parts.push({ type: 'image', path, ...(alt === '' ? {} : { name: alt }) });
    cursor = match.index + match[0].length;
  }
  pushText(value.slice(cursor));
  return parts;
}

/**
 * Shared A/E rendering: thinking, text, then absorbed tool segments. A with
 * no visible content stays empty. `readable` is only passed for A: attempt
 * blocks never extract images.
 */
function renderAssistant(
  block: { reasoningText?: string; text?: string; thinkingMs?: number; segments?: unknown } | undefined,
  prefs: RenderPrefs | undefined,
  readable?: ReadableFn,
): BubblePart[] {
  const sections: BubblePart[][] = [];
  const reasoning = String(block?.reasoningText ?? '');
  const thinking = thinkingPrefs(prefs);

  if (thinking.enabled && reasoning.trim() !== '') {
    // 行数口径（tools-and-rendering §8）：按换行拆分，去掉首尾空白行，中间空行计入。
    const { lines, total } = capLines(stripBlankEdges(normalize(reasoning)), thinking.maxLines, thinking.maxWidth);
    const content = lines.join('\n');
    const header = thinkingHeader(total, lines.length, block?.thinkingMs, prefs);
    if (content === '') {
      sections.push([textPart(header)]);
    } else {
      sections.push([textPart(isMarkdown(prefs) ? `${header}\n${blockquote(content)}` : `${header}\n${content}`)]);
    }
  }

  sections.push(textSection(block?.text, prefs, readable));

  for (const segment of Array.isArray(block?.segments) ? block.segments : []) {
    if (!segment) continue;
    // 宿主数据信任边界：segment 形状由 machine 构造（AssistantSegment），这里一次收窄。
    const view = segment as { callId?: string; name: string; argsRaw: string; result?: ToolResult; unfinished?: boolean };
    // 未结束工具调用（tool-renderers §4.6 ②）：调用段已并入 A 但 step/end 时仍无结果，用警告行替换这一段，不显示内容。
    const unit = view.unfinished === true && view.result === undefined
      ? [textPart(`${UNFINISHED_CALL_TAG} ${callLabel(view.name, view.callId)}`)]
      : renderToolUnit(view.name, view.argsRaw, view.result, prefs, view.callId, readable);
    sections.push(unit);
  }

  return joinPartSections(sections, sectionSeparator(prefs));
}

/**
 * E (output-flow §2.4): the fixed non-complete header, then the A-style
 * thinking/text of the attempt. Never empty.
 */
function renderAttempt(block: { reasoningText?: string; text?: string; thinkingMs?: number }, prefs: RenderPrefs | undefined): BubblePart[] {
  const body = renderAssistant(block, prefs);
  if (!hasVisibleParts(body)) return [textPart(ATTEMPT_HEADER)];
  return joinPartSections([[textPart(ATTEMPT_HEADER)], body], isMarkdown(prefs) ? '\n\n' : '\n');
}

// ---------------------------------------------------------------- N/K/C

function renderN(block: { source?: string; text?: string }, prefs: RenderPrefs | undefined): BubblePart[] {
  if (block.source === 'subagent-settled' && !prefs?.showSubagentResult) return [];
  const label = N_LABELS[block.source ?? ''];
  if (!label) return [];

  const text = String(block.text ?? '');
  if (text.trim() === '') return [];
  const limited = truncateLines(text, 20);
  return [textPart(isMarkdown(prefs)
    ? `**[${label}]**\n\n${fenced(limited, 'text')}`
    : `[${label}]\n${limited}`)];
}

// K：开始/结束/中止三种实时输出（output-flow §2.6）。ctx 取 machine 在事件时刻给出的
// 上下文占用，口径同 footer；结束气泡的摘要行数由 `/show-compact-summary` 控制
// （-1 不限制，0 只显示头部；不应用宽度截断）。
function renderK(block: CompactBlock, prefs: RenderPrefs | undefined): BubblePart[] {
  const markdown = isMarkdown(prefs);
  const suffix = `，当前ctx ${formatCtx(block.ctx?.used, block.ctx?.window)}`;
  if (block.phase === 'start') {
    return [textPart(markdown ? `**[压缩]** 已开始压缩${suffix}` : `[压缩] 已开始压缩${suffix}`)];
  }
  if (block.phase === 'abort') {
    return [textPart(markdown ? '**[压缩]** 压缩已中止。' : '[压缩] 压缩已中止。')];
  }
  if (block.phase !== 'end') return [];
  const head = markdown ? `**[压缩]** 压缩已结束${suffix}` : `[压缩] 压缩已结束${suffix}`;
  const summary = String(block.summaryText ?? '');
  const body = summary.trim() === ''
    ? ''
    : truncateLines(summary, prefs?.showCompactSummary?.maxLines ?? DEFAULT_COMPACT_SUMMARY_LINES);
  if (body === '') return [textPart(head)];
  return [textPart(markdown ? `${head}，摘要：\n\n${body}` : `${head}，摘要：\n${body}`)];
}

function renderC(block: { name?: string; callId?: string; result?: ToolResult; argsRaw?: string }, prefs: RenderPrefs | undefined, readable?: ReadableFn): BubblePart[] {
  if (block.name === 'ask_user_question') return [];

  const result = block.result;
  if (!result) return [];
  // Visibility and envelope classification use the original name; the header
  // fallback `工具` is only for an absent name.
  // 内容型工具不因 /show-tools-result 正则不匹配而整体隐藏：确认句、状态句、文件行照常，正文为空时只剩结果头也发出。
  const name = block.name ?? '';
  // 交付物不受 /show-* 控制（media.md §5.2）：工具卡隐藏时仍发出文件部件。
  const media = toolMedia(name, result, block.argsRaw, readable);
  if (!callVisible(name, prefs) || (!CONTENT_TOOLS.has(name) && !resultVisible(name, prefs))) return media;
  const displayName = callLabel(nonEmpty(block.name) ? String(block.name) : '工具', block.callId);

  const header = isMarkdown(prefs)
    ? `**[工具结果]** ${displayName}`
    : `[工具结果] ${displayName}`;
  const body = resultSection(name, result, prefs, true, block.argsRaw);
  if (body === '') return [textPart(header), ...media];
  return [textPart(isMarkdown(prefs) ? `${header}\n\n${body}` : `${header}\n${body}`), ...media];
}

/**
 * Unexpected tool event (output-flow §2.3): a call/result arriving after its
 * step or turn ended, or a result with no matching call. Diagnostic text: it
 * ignores the `/show-*` regexes and has the same shape in plain and markdown
 * mode; a content body keeps the `/show-tools-result` line count. It never
 * enters the FIFO and carries no footer.
 */
function renderUnexpected(block: UnexpectedBlock, prefs: RenderPrefs | undefined): BubblePart[] {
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
    return [textPart(detail === '' ? `${UNEXPECTED_CALL_TAG} ${label}` : `${UNEXPECTED_CALL_TAG} ${label} ${detail}`)];
  }
  // 查不到调用记录时 name 已经是 `callId <id>`，不重复标注。
  const label = block.name.startsWith('callId ') ? block.name : callLabel(block.name, block.callId);
  const header = `${UNEXPECTED_RESULT_TAG} ${label}`;
  if (!block.result) return [textPart(header)];
  const body = resultSection(block.name, block.result, prefs, true, block.argsRaw);
  if (body === '') return [textPart(header)];
  return [textPart(isMarkdown(prefs) ? `${header}\n\n${body}` : `${header}\n${body}`)];
}

/**
 * Render one block into parts. `[]` means hidden/empty.
 *
 * @param block A/B/C/E/N/回合结束提示/K block, or the realtime unexpected-tool shape
 * @param prefs complete display preference snapshot
 * @param readable 宿主路径可读判定；缺省不抽图、不出文件（attempt 与实时块也不传）
 */
export function render(block: Block, prefs: RenderPrefs, readable?: ReadableFn): Bubble {
  if (!block || typeof block !== 'object') return [];

  let parts: BubblePart[];
  switch (block.kind) {
    case 'assistant':
      parts = renderAssistant(block, prefs, readable);
      break;
    case 'tool':
      // 未结束工具调用（output-flow §2.2 异常）：固定提示行，诊断文本不受 /show-* 影响。
      parts = block.unfinished === true
        ? [textPart(`${UNFINISHED_CALL_TAG} ${callLabel(block.name, block.callId)}`)]
        : renderToolUnit(block.name, block.argsRaw, block.result, prefs, block.callId, readable);
      break;
    case 'result':
      parts = renderC(block, prefs, readable);
      break;
    case 'attempt':
      parts = renderAttempt(block, prefs);
      break;
    case 'async':
      parts = renderN(block, prefs);
      break;
    case 'turn-end':
      parts = [textPart(block.text)];
      break;
    case 'compact':
      parts = renderK(block, prefs);
      break;
    case 'unexpected':
      parts = renderUnexpected(block, prefs);
      break;
    default:
      parts = [];
  }
  return finishParts(parts);
}
