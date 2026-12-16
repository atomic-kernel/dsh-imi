/**
 * todo_write —— 内容型输入工具的视图（docs/requirements/tools/todo_write.md）。调用头并入成功时放宿主
 * 确认句的首行，其它情况是「N 项」（todos 原始长度）；内容是清单（每条 todo 一行，跳过非法项）；
 * todos 不是数组时调用退回通用渲染。预算、宽度、markdown 包裹、拼接由 content.ts 的适配器完成。
 */
import { collapseWhitespace } from '../truncate.js';
import { genericBubble, normalize, parseArgs } from './shared.js';
import type { ContentTool } from './types.js';

/** dsh-tui todo panel symbols: pending / in_progress / completed. */
const TODO_SYMBOLS = new Map<string, string>([
  ['pending', '○ '],
  ['in_progress', '● '],
  ['completed', '✓ '],
]);

/** 清单行：保持模型给出的顺序；条目不是对象、content 不是字符串或去掉首尾空白后为空、status 不在三值内的跳过。 */
function listLines(todos: unknown[]): string[] {
  const lines: string[] = [];
  for (const todo of todos) {
    if (todo === null || typeof todo !== 'object') continue;
    const view = todo as Record<string, unknown>;
    const symbol = typeof view.status === 'string' ? TODO_SYMBOLS.get(view.status) : undefined;
    const content = typeof view.content === 'string' ? collapseWhitespace(view.content) : '';
    if (symbol !== undefined && content !== '') lines.push(`${symbol}${content}`);
  }
  return lines;
}

export default {
  view(argsRaw, result) {
    const todos = parseArgs(argsRaw)?.todos;
    if (!Array.isArray(todos)) return undefined;
    // 并入成功：宿主确认句（去首尾空白）的首行代替「N 项」；没并入结果、并入失败或确认句为空时是「N 项」。
    const confirmation = result === undefined ? '' : normalize(result.text).split('\n')[0].trim();
    const lines = listLines(todos);
    return {
      header: { fields: [{ text: confirmation === '' ? `${todos.length} 项` : confirmation }] },
      content: lines.length === 0 ? undefined : [{ lines, lang: 'text' }],
    };
  },
  bubble(result, argsRaw) {
    // todos 不是数组（调用退回通用渲染）时结果同样按通用渲染显示；否则缺省气泡（确认句）。
    return Array.isArray(parseArgs(argsRaw)?.todos) ? undefined : genericBubble(result);
  },
} satisfies ContentTool;
