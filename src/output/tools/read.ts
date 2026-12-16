/** read（原样搬迁自 render.ts）：调用头 = 文件路径；正文 = 信封里的内容。 */
import { NO_OUTPUT, argsLineWidth, fenced, inlineCode, toolResultsLineWidth } from '../format.js';
import { truncateLine, truncateResult } from '../truncate.js';
import {
  genericCall, isMarkdown, nonEmpty, normalize, parseFileEnvelope, resultLimit, resultPath,
} from './shared.js';
import type { ToolModule } from './index.js';
import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

function fileCall(name: string, argsRaw: string, result: ToolResult | undefined, prefs: RenderPrefs | undefined): string {
  const path = resultPath(argsRaw, result);
  if (!nonEmpty(path)) return genericCall(name, argsRaw, prefs);
  const shown = truncateLine(path, argsLineWidth(prefs));
  if (isMarkdown(prefs)) return `**${name}**(${inlineCode(shown)})`;
  return `[${name}] ${shown}`;
}

function fileContent(result: ToolResult): string {
  return parseFileEnvelope(result?.text)?.content ?? String(result?.text ?? '');
}

/** read 的正文：信封时只显示 `<content>` 里的正文；空结果 `(no output)`。 */
function fileSection(result: ToolResult, prefs: RenderPrefs | undefined): string {
  const limit = resultLimit(prefs);
  const text = normalize(fileContent(result));
  if (limit === 0) return '';
  const body = text.trim() === ''
    ? NO_OUTPUT
    : truncateResult(text, limit, toolResultsLineWidth(prefs));
  if (body === '') return '';
  return isMarkdown(prefs) ? fenced(body, 'text') : body;
}

export default {
  call: (argsRaw, result, prefs) => fileCall('read', argsRaw, result, prefs),
  section: (result, prefs) => fileSection(result, prefs),
} satisfies ToolModule;
