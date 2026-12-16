/** glob（原样搬迁自 render.ts）：调用头 = 搜索标题；正文 = paths meta 的路径列表。 */
import { fenced } from '../format.js';
import { genericSection, isMarkdown, searchBody, searchCall, searchMeta } from './shared.js';
import type { ToolModule } from './index.js';
import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

function globSection(result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const meta = searchMeta(result);
  if (meta?.shape === 'paths' && meta.paths.length > 0) {
    const body = searchBody(
      meta.paths,
      meta.truncated === true && Number.isFinite(meta.total) ? meta.total : undefined,
      prefs,
    );
    if (body === '') return '';
    return isMarkdown(prefs) ? fenced(body, 'text') : body;
  }
  return genericSection(result, prefs, standalone);
}

export default {
  call: (argsRaw, _result, prefs) => searchCall('glob', argsRaw, prefs),
  section: globSection,
} satisfies ToolModule;
