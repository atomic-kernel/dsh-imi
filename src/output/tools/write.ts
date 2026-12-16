/**
 * write —— 内容型输入工具的视图（docs/requirements/tools/write.md）。调用头 = 文件名
 * （meta.path → 信封 → 参数 file_path）；内容并入成功时取 meta.diffs 的 -/+ 行（新建文件时是参数
 * content 的 + 行），没并入结果时取参数 content 的 + 行；确认句（信封 content 段里的文字）并入时
 * 放在内容后，结果气泡里单独输出。预算、宽度、markdown 包裹、拼接由 content.ts 的适配器完成。
 */
import {
  diffLines, fileField, hostBody, metaDiffs, parseArgs, parseFileEnvelope, prefixedLines, resultPath,
} from './shared.js';
import type { ContentTool } from './types.js';
import type { ToolResult } from '../blocks.js';

/** 确认句：信封取 content 段里的文字（去首尾空白），否则整段宿主正文；都没有时 undefined。 */
function confirmation(result: ToolResult): string | undefined {
  const envelope = parseFileEnvelope(result.text, true);
  if (envelope === undefined) return hostBody(result);
  const content = envelope.content.trim();
  return content === '' ? undefined : content;
}

export default {
  view(argsRaw, result) {
    const diffs = metaDiffs(result);
    // 并入成功：meta.diffs 非空取 diff 行（跳空行），否则（新建文件）参数 content 的 + 行；没并入结果时只有参数可用。
    const lines = result !== undefined && Array.isArray(diffs) && diffs.length > 0
      ? diffLines(diffs)
      : prefixedLines(parseArgs(argsRaw)?.content, '+');
    return {
      header: { fields: fileField(resultPath(argsRaw, result, true)) },
      content: lines.length === 0 ? undefined : [{ lines, lang: 'diff' }],
      resultText: result === undefined ? undefined : confirmation(result),
    };
  },
  bubble(result) {
    // 信封：只放确认句（content 段为空时正文为空，不打出整段信封）；不是信封：缺省气泡（宿主正文，空时 (no output)）。
    if (parseFileEnvelope(result.text, true) === undefined) return undefined;
    const text = confirmation(result);
    return text === undefined ? {} : { status: text };
  },
} satisfies ContentTool;
