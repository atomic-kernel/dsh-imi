/** grep（原样搬迁自 render.ts）：调用头 = 搜索标题；正文 = matches meta 的分组匹配行。 */
import { fenced } from '../format.js';
import { genericSection, isMarkdown, searchBody, searchCall, searchMeta } from './shared.js';
import type { ToolModule } from './index.js';
import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

function grepSection(result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const meta = searchMeta(result);
  if (meta?.shape === 'matches' && meta.files.length > 0) {
    const lines: string[] = [];
    for (const file of meta.files) {
      lines.push(file.path);
      for (const match of file.matches) lines.push(`${match.lineNumber}: ${match.line}`);
    }
    const body = searchBody(
      lines,
      meta.truncated === true && Number.isFinite(meta.total) ? meta.total : undefined,
      prefs,
    );
    if (body === '') return '';
    return isMarkdown(prefs) ? fenced(body, 'text') : body;
  }
  return genericSection(result, prefs, standalone);
}

export default {
  call: (argsRaw, _result, prefs) => searchCall('grep', argsRaw, prefs),
  section: grepSection,
} satisfies ToolModule;
