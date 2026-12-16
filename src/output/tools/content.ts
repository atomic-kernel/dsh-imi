/**
 * 内容型输入工具的共用适配器（tool-renderers §4.3 / §4.5）：把视图（types.ts）变成与既有工具
 * 同形状的 { call, section }。预算、宽度、markdown 包裹、拼接只有这一份实现；工具文件只负责
 * 「从参数和结果取出字段」。并入失败不经过这里——render.ts 的失败路径先于分发。
 */

import { ELLIPSIS, NO_OUTPUT, argsLineWidth, fenced, inlineCode, toolResultsLineWidth } from '../format.js';
import { truncateLine } from '../truncate.js';
import { isMarkdown, isToolFailure, joinCallResult, nonEmpty, normalize, resultLimit, resultVisible } from './shared.js';
import type { ToolModule } from './index.js';
import type { BubbleView, ContentSegment, ContentTool, ToolView } from './types.js';
import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

export function defineContentTool(name: string, tool: ContentTool): ToolModule {
  return {
    call(argsRaw, result, prefs) {
      // 并入失败时只要调用头、不输出内容（错误文本由失败路径给出），所以视图只会收到「没有结果」或「并入成功」。
      const failed = result !== undefined && isToolFailure(result);
      const view = tool.view(argsRaw, failed ? undefined : result, prefs);
      if (view === undefined) return undefined;
      return joinCallResult(headerText(name, view.header, prefs), failed ? '' : contentText(name, view.content, prefs), prefs);
    },
    section(result, prefs, standalone, argsRaw) {
      return standalone
        ? bubbleText(tool, name, result, argsRaw, prefs)
        : mergedText(tool, argsRaw ?? '', result, prefs);
    },
  };
}

/** 调用头：字段各自处理（truncate → argsLineWidth 截断；code → markdown 行内代码）后用 sep 连接；没有字段时只有工具名。 */
function headerText(name: string, header: ToolView['header'], prefs: RenderPrefs | undefined): string {
  const fields = header.fields
    .filter((field) => nonEmpty(field.text))
    .map((field) => {
      const text = field.truncate === true ? truncateLine(field.text, argsLineWidth(prefs)) : field.text;
      return field.code === true && isMarkdown(prefs) ? inlineCode(text) : text;
    });
  const title = fields.join(header.sep ?? ', ');
  if (isMarkdown(prefs)) return title === '' ? `**${name}**` : `**${name}**(${title})`;
  return title === '' ? `[${name}]` : `[${name}] ${title}`;
}

/**
 * 并入成功的结果文本：工具定义了 `resultText` 时以它为准（返回 undefined = 结果退回通用渲染），
 * 否则取视图的 resultText（视图未命中 = 调用已退回通用渲染，结果同样退回；没有 resultText = 不追加）。
 */
function mergedText(tool: ContentTool, argsRaw: string, result: ToolResult, prefs: RenderPrefs): string | undefined {
  if (tool.resultText !== undefined) {
    const text = tool.resultText(result, prefs);
    return text === undefined ? undefined : statusText(text, prefs);
  }
  const view = tool.view(argsRaw, result, prefs);
  if (view === undefined) return undefined;
  return view.resultText === undefined ? '' : statusText(view.resultText, prefs);
}

/** 结果气泡正文：文件行（不占额度、不受正则控制）→ 内容（占额度、受正则控制）→ 状态句；缺省气泡 = 宿主正文（空时 `(no output)`）。 */
function bubbleText(tool: ContentTool, name: string, result: ToolResult, argsRaw: string | undefined, prefs: RenderPrefs): string {
  const view: BubbleView = tool.bubble?.(result, argsRaw, prefs) ?? { status: hostText(result) };
  return [
    fileLinesText(view.fileLines, prefs),
    contentText(name, view.content, prefs),
    view.status === undefined ? '' : statusText(view.status, prefs),
  ]
    .filter((part) => part !== '')
    .join(isMarkdown(prefs) ? '\n\n' : '\n');
}

function hostText(result: ToolResult): string {
  const text = normalize(result.text);
  return text.trim() === '' ? NO_OUTPUT : text;
}

function fileLinesText(lines: string[] | undefined, prefs: RenderPrefs | undefined): string {
  if (lines === undefined) return '';
  return isMarkdown(prefs) ? lines.map((line) => inlineCode(line)).join('\n\n') : lines.join('\n');
}

/** 确认句 / 状态句的形状：不占额度、不截断；markdown 下单行用行内代码，多行整段放进 text 代码块。 */
function statusText(text: string, prefs: RenderPrefs | undefined): string {
  const value = normalize(text);
  return isMarkdown(prefs) ? (value.includes('\n') ? fenced(value, 'text') : inlineCode(value)) : value;
}

/** 扁平化后的一行；`edge` = 它是该段最后一个内容行（段标题恒为 false，截断落在标题上按边界处理）。 */
interface ContentLine { text: string; segment: number; title: boolean; edge: boolean }

/**
 * 内容段 → 文本：受 /show-tools-result 正则控制，扁平化后先到先得占行数额度（段标题也占一行），
 * 逐行按 toolResultsLineWidth 截断。markdown 下每段一个代码块（标题行在块外、行内代码），
 * 没有内容行进入额度的段只输出标题行，不生成空块或只含 `...` 的块；截断落在段边界时 `...`
 * 单独成行，落在段内部时作为该块最后一行。plain 下各行按顺序换行连接。
 */
function contentText(name: string, segments: ContentSegment[] | undefined, prefs: RenderPrefs | undefined): string {
  if (segments === undefined || segments.length === 0 || !resultVisible(name, prefs)) return '';
  const all = flatten(segments);
  const limit = resultLimit(prefs);
  if (limit === 0 || all.length === 0) return '';
  const shown = limit < 0 ? all : all.slice(0, limit);
  const capped = shown.map((line) => truncateLine(line.text, toolResultsLineWidth(prefs)));
  const truncated = limit >= 0 && all.length > limit;
  const last = shown[shown.length - 1];
  // 截断落在标题或某段最后一个内容行之后 = 段边界；否则落在该段内部。
  const standalone = last.title || last.edge;

  if (!isMarkdown(prefs)) return [...capped, ...truncated ? [ELLIPSIS] : []].join('\n');

  // 按段分组还原；`...` 跟在额度内最后一行所在的段后面。
  const groups = new Map<number, { title?: number; lines: number[] }>();
  shown.forEach((line, index) => {
    const group = groups.get(line.segment) ?? { lines: [] };
    if (line.title) group.title = index;
    else group.lines.push(index);
    groups.set(line.segment, group);
  });
  const parts: string[] = [];
  for (const [segment, group] of groups) {
    if (group.title !== undefined) parts.push(inlineCode(capped[group.title]));
    if (group.lines.length === 0) continue;
    const lines = group.lines.map((index) => capped[index]);
    if (truncated && !standalone && last.segment === segment) lines.push(ELLIPSIS);
    parts.push(fenced(lines.join('\n'), segments[segment].lang));
  }
  if (truncated && standalone) parts.push(ELLIPSIS);
  return parts.join('\n\n');
}

function flatten(segments: ContentSegment[]): ContentLine[] {
  const lines: ContentLine[] = [];
  segments.forEach((segment, index) => {
    const title = segment.title;
    if (title !== undefined && title.trim() !== '') {
      lines.push({ text: title, segment: index, title: true, edge: false });
    }
    segment.lines.forEach((text, line) => {
      lines.push({ text, segment: index, title: false, edge: line === segment.lines.length - 1 });
    });
  });
  return lines;
}
