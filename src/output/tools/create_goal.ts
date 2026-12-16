/**
 * create_goal（requirements/tools/create_goal.md）：调用头没有短字段，参数不进入渲染；内容只来自结果
 * （结果 JSON 里 goal 的 `objective`）。结果 JSON 解析失败或形状不符（含 `{"goal":null}`）时只有结果退回通用渲染。
 */
import { contentLines, genericBubble, parseGoalResult, textSegment } from './shared.js';
import type { GoalResult } from './shared.js';
import type { ContentTool } from './types.js';
import type { ToolResult } from '../blocks.js';

export default {
  view(_argsRaw, result) {
    return { header: { fields: [] }, content: textSegment(contentLines(goalOf(result)?.objective)) };
  },
  resultText(result) {
    // 正常结果没有确认句；返回 undefined = 并入时结果退回通用渲染（由 render.ts 按通用规则显示）。
    return goalOf(result) === undefined ? undefined : '';
  },
  bubble(result) {
    const goal = goalOf(result);
    // 结果不可用时结果气泡退回通用渲染（正文受正则、行数、宽度限制）。
    return goal === undefined ? genericBubble(result) : { content: textSegment(contentLines(goal.objective)) };
  },
} satisfies ContentTool;

/** create_goal 不会返回 `{"goal":null}`；收到时与解析失败一样按形状不符处理（没有可用的 goal）。 */
function goalOf(result: ToolResult | undefined): Exclude<GoalResult, null> | undefined {
  const goal = parseGoalResult(result);
  return goal === null ? undefined : goal;
}
