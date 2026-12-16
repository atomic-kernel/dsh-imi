/**
 * send_message（requirements/tools/send_message.md）：调用头是目标 agent 名，内容是参数 `message`；
 * 确认句 `message delivered to agent <agent>` 只由调用头里已有的名字拼成，宿主文本与之逐字相等时省略，否则保留。
 * `agent` 不是字符串时整条调用退回通用渲染（`message` 只留在参数 JSON 里），结果也按通用渲染。
 */
import { confirmationText, contentLines, genericBubble, parseArgs, textSegment } from './shared.js';
import type { ContentTool } from './types.js';

export default {
  view(argsRaw, result) {
    const args = parseArgs(argsRaw);
    const agent = agentOf(args);
    if (agent === undefined) return undefined;
    const name = agent.trim();
    return {
      header: { fields: [{ text: name, code: true, truncate: true }] },
      content: textSegment(contentLines(args?.message)),
      resultText: confirmationText(result, name === '' ? undefined : `message delivered to agent ${name}`),
    };
  },
  // 调用退回通用渲染时（agent 不是字符串）结果气泡同样按通用渲染；否则用缺省气泡（确认句一律保留）。
  // 判据与调用侧相同：结果气泡拿不到参数（argsRaw 缺失）时调用本身也只能是通用形式，按退回通用处理。
  bubble(result, argsRaw) {
    return agentOf(parseArgs(argsRaw)) === undefined ? genericBubble(result) : undefined;
  },
} satisfies ContentTool;

/** 参数 `agent`：只有字符串才有效，否则整条调用与结果都退回通用渲染。 */
function agentOf(args: Record<string, unknown> | undefined): string | undefined {
  return typeof args?.agent === 'string' ? args.agent : undefined;
}
