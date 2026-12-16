/**
 * subagent（requirements/tools/subagent.md）：调用头是「名字 · 描述」，内容是参数 `prompt`；
 * 确认句 `started subagent <name>` 在调用头里有名字且宿主文本与之逐字相等时省略，否则保留。
 * 没有退回通用渲染的情形：`name`、`description`、`prompt` 缺失或类型不对只是省略对应部分。
 */
import { confirmationText, contentLines, parseArgs, textSegment } from './shared.js';
import type { ContentTool } from './types.js';

export default {
  view(argsRaw, result) {
    const args = parseArgs(argsRaw);
    // 短字段去掉首尾空白后为空时不显示（由适配器过滤）；name 同时用来拼确认句模板。
    const name = typeof args?.name === 'string' ? args.name.trim() : '';
    const description = typeof args?.description === 'string' ? args.description.trim() : '';
    return {
      header: {
        fields: [{ text: name, code: true, truncate: true }, { text: description, truncate: true }],
        sep: ' · ',
      },
      content: textSegment(contentLines(args?.prompt)),
      resultText: confirmationText(result, name === '' ? undefined : `started subagent ${name}`),
    };
  },
} satisfies ContentTool;
