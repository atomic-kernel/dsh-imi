/**
 * edit —— 内容型输入工具的视图（docs/requirements/tools/edit.md）。调用头 = 文件名（meta.path → 参数
 * file_path，edit 的结果不是信封）；内容并入成功时取 meta.diffs 的 -/+ 行（跳空行），没并入结果时取
 * 参数 old_string 的 - 行 + new_string 的 + 行（保留空行）；成功句并入时放在内容后。
 * 预算、宽度、markdown 包裹、拼接由 content.ts 的适配器完成。
 */
import {
  argsFilePath, diffLines, fileField, hostBody, metaDiffs, metaPath, parseArgs, prefixedLines,
} from './shared.js';
import type { ContentTool } from './types.js';

export default {
  view(argsRaw, result) {
    const args = parseArgs(argsRaw);
    const lines = result === undefined
      ? [...prefixedLines(args?.old_string, '-'), ...prefixedLines(args?.new_string, '+')]
      : diffLines(metaDiffs(result));
    return {
      header: { fields: fileField(metaPath(result) ?? argsFilePath(argsRaw)) },
      content: lines.length === 0 ? undefined : [{ lines, lang: 'diff' }],
      resultText: result === undefined ? undefined : hostBody(result),
    };
  },
} satisfies ContentTool;
