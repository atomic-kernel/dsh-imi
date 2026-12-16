/** present（原样搬迁自 render.ts）：调用头 = 文件个数；正文 = 解析出的 Presented 路径（带声明里的描述）。 */
import { fenced, toolResultsLineWidth } from '../format.js';
import { truncateResult } from '../truncate.js';
import { genericCall, genericSection, isMarkdown, normalize, parseArgs, resultLimit } from './shared.js';
import type { ToolModule } from './index.js';
import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

const PRESENT = 'present';

/** Declared present files (path + optional one-line description). */
function presentFiles(args: Record<string, unknown> | undefined): Array<{ path: string; description?: string }> | undefined {
  if (!args || !Array.isArray(args.files)) return undefined;
  const files: Array<{ path: string; description?: string }> = [];
  for (const entry of args.files) {
    if (!entry || typeof entry !== 'object') continue;
    const view = entry as Record<string, unknown>;
    if (typeof view.path !== 'string' || view.path.trim() === '') continue;
    const description = typeof view.description === 'string'
      ? view.description.replace(/\s+/gu, ' ').trim()
      : '';
    files.push({
      path: view.path,
      ...(description === '' ? {} : { description }),
    });
  }
  return files;
}

function presentCall(argsRaw: string, prefs: RenderPrefs | undefined): string {
  const files = presentFiles(parseArgs(argsRaw));
  if (files === undefined || files.length === 0) return genericCall(PRESENT, argsRaw, prefs);
  const title = `${files.length} 个文件`;
  return isMarkdown(prefs) ? `**${PRESENT}**(${title})` : `[${PRESENT}] ${title}`;
}

/** `Presented <absolute>` lines from a settled present result, in call order. */
function presentedPaths(text: unknown): string[] {
  const paths: string[] = [];
  for (const line of normalize(text).split('\n')) {
    const match = /^Presented (.*)$/u.exec(line);
    if (match !== null && match[1].trim() !== '') paths.push(match[1]);
  }
  return paths;
}

function presentSection(argsRaw: string | undefined, result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const declared = presentFiles(parseArgs(argsRaw));
  const resolved = presentedPaths(result?.text);
  const lines: string[] = [];

  if (declared !== undefined && declared.length > 0) {
    // The tool renders one resolved path per declared file, in call order.
    const targets = resolved.length === declared.length ? resolved : undefined;
    for (let index = 0; index < declared.length; index += 1) {
      const file = declared[index];
      const target = targets === undefined ? file.path : targets[index];
      lines.push(file.description === undefined ? target : `${target} — ${file.description}`);
    }
  } else if (resolved.length > 0) {
    lines.push(...resolved);
  } else {
    return genericSection(result, prefs, standalone);
  }

  const limit = resultLimit(prefs);
  if (limit === 0) return '';
  const body = truncateResult(lines.join('\n'), limit, toolResultsLineWidth(prefs));
  if (body === '') return '';
  return isMarkdown(prefs) ? fenced(body, 'text') : body;
}

export default {
  call: (argsRaw, _result, prefs) => presentCall(argsRaw, prefs),
  section: (result, prefs, standalone, argsRaw) => presentSection(argsRaw, result, prefs, standalone),
} satisfies ToolModule;
