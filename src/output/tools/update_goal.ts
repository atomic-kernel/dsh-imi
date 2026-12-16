/**
 * update_goal（requirements/tools/update_goal.md）：调用头带 `action`，参数 `objective` 不进入渲染；内容只来自结果
 * （`<phase> · <objective>`）。结果为 `{"goal":null}` 时没有内容，显示状态句；结果 JSON 解析失败或形状不符时
 * 只有结果退回通用渲染。
 */
import { contentLines, genericBubble, parseArgs, parseGoalResult, textSegment } from './shared.js';
import type { ContentTool } from './types.js';

/** 状态句（update_goal.md §3.1）：结果为 `{"goal":null}`（goal 不存在）时显示，不占额度、不受正则控制。 */
const GOAL_MISSING = '[错误] goal 不存在。';

export default {
  view(argsRaw, result) {
    const action = parseArgs(argsRaw)?.action;
    const goal = parseGoalResult(result);
    return {
      header: { fields: [{ text: typeof action === 'string' ? action.trim() : '', code: true, truncate: true }] },
      // goal 不存在或结果不可用（退回通用渲染）时没有内容。
      content: goal === null || goal === undefined ? undefined : textSegment(phaseLines(goal)),
    };
  },
  resultText(result) {
    const goal = parseGoalResult(result);
    if (goal === undefined) return undefined; // 结果退回通用渲染
    return goal === null ? GOAL_MISSING : ''; // 正常结果没有确认句
  },
  bubble(result) {
    const goal = parseGoalResult(result);
    if (goal === undefined) return genericBubble(result); // 结果气泡退回通用渲染（正文受正则、行数、宽度限制）
    return goal === null ? { status: GOAL_MISSING } : { content: textSegment(phaseLines(goal)) };
  },
} satisfies ContentTool;

/** `<phase> · <objective>`：objective 按换行分行，`<phase> · ` 只加在第一行前面。 */
function phaseLines(goal: { objective: string; phase: string }): string[] | undefined {
  const lines = contentLines(goal.objective);
  if (lines !== undefined) lines[0] = `${goal.phase} · ${lines[0]}`;
  return lines;
}
