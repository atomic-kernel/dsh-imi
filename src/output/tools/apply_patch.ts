/**
 * apply_patch —— 内容型输入工具的视图（docs/requirements/tools/apply_patch.md）。调用头列 patch 里的文件
 * （最多 3 个，合成一个行内代码字段）；内容按 patch 文件顺序每个文件一段：文件行「状态字母 路径」
 * （Move to 显示原路径）+ 该文件的 diff 行；并入成功时宿主结果里 patch 找不到的文件在内容末尾只出
 * 文件行，其它状态句放在内容后；结果气泡只放文件行和状态句。patch 没有文件头时调用退回通用渲染。
 * 预算、宽度、markdown 包裹、拼接由 content.ts 的适配器完成。
 */
import { argsLineWidth } from '../format.js';
import { truncateLine } from '../truncate.js';
import { genericBubble, hostBody, normalize, parseArgs } from './shared.js';
import type { ContentSegment, ContentTool } from './types.js';
import type { ToolResult } from '../blocks.js';

/** apply_patch file header (`*** Add/Update/Delete File: <path>`) on one line. */
const PATCH_FILE = /^\*\*\* (Add|Update|Delete) File: (.*)$/u;
const PATCH_STATUS: Record<string, string> = { Add: 'A', Update: 'M', Delete: 'D' };
const HOST_SUCCESS = 'Success. Updated the following files:';
/** 宿主结果里的文件行（`A|M|D <路径>`）。 */
const HOST_FILE = /^([AMD]) (.*)$/u;

interface PatchFile { path: string; title: string; lines: string[] }

/**
 * patch 按文件头分段（只按行前缀识别，不解析 patch 语法）：title = 「状态字母 路径」，
 * lines = 该文件的 diff 行（`***`/`@@` 行不显示，空行保留）。`*** Move to:` 行不显示，文件行用原路径。
 * 没有任何文件头（含空补丁、input 不是字符串）时为 undefined。
 */
function patchFiles(argsRaw: string | undefined): PatchFile[] | undefined {
  const input = parseArgs(argsRaw)?.input;
  if (typeof input !== 'string') return undefined;
  const files: PatchFile[] = [];
  let current: PatchFile | undefined;
  for (const line of normalize(input).split('\n')) {
    if (line.startsWith('*** End Patch')) break;
    const header = PATCH_FILE.exec(line);
    if (header !== null) {
      const path = header[2].trim();
      if (path !== '') {
        current = { path, title: `${PATCH_STATUS[header[1]]} ${path}`, lines: [] };
        files.push(current);
      }
      continue;
    }
    if (line.startsWith('***') || line.startsWith('@@')) continue;
    current?.lines.push(line);
  }
  return files.length === 0 ? undefined : files;
}

const patchPaths = (files: PatchFile[]): Set<string> => new Set(files.map((file) => file.path));

/**
 * 宿主成功结果的取舍（apply_patch.md §2「结果文本」）：首行（去首尾空白）是
 * `Success. Updated the following files:` 时省略首行，其后的 `A `/`M `/`D ` 行是文件行——与 patch
 * 文件头路径相同的丢弃（状态字母以 patch 为准），patch 里找不到的（extraFiles）在内容末尾只显示
 * 文件行；其余行是状态句。首行不是它（如中途停止）时整段是状态句，不解析其中的文件行。
 */
function hostOutcome(result: ToolResult, patchPaths: Set<string>): { extraFiles: string[]; status?: string } {
  const lines = normalize(result.text).split('\n');
  if (lines[0].trim() !== HOST_SUCCESS) return { extraFiles: [], status: hostBody(result) };
  const extraFiles: string[] = [];
  const status: string[] = [];
  for (const line of lines.slice(1)) {
    const file = HOST_FILE.exec(line);
    if (file === null) status.push(line);
    else if (!patchPaths.has(file[2].trim())) extraFiles.push(line.trim());
  }
  const text = status.join('\n');
  return { extraFiles, status: text.trim() === '' ? undefined : text };
}

export default {
  view(argsRaw, result, prefs) {
    const files = patchFiles(argsRaw);
    if (files === undefined) return undefined;
    const outcome = result === undefined ? { extraFiles: [] } : hostOutcome(result, patchPaths(files));
    // 调用头：≤3 个路径合成一个 code 字段（每个路径先按 argsLineWidth 截断）；超过 3 个显示「N 个文件」。
    const listed = files.length <= 3;
    const title = listed
      ? files.map((file) => truncateLine(file.path, argsLineWidth(prefs))).join(', ')
      : `${files.length} 个文件`;
    const content: ContentSegment[] = files.map((file) => ({ title: file.title, lines: file.lines, lang: 'diff' }));
    for (const extra of outcome.extraFiles) content.push({ title: extra, lines: [], lang: 'diff' });
    return {
      header: { fields: [{ text: title, code: listed }] },
      content,
      resultText: outcome.status,
    };
  },
  bubble(result, argsRaw) {
    const files = patchFiles(argsRaw);
    // 调用退回通用渲染（没有文件头）时结果同样按通用渲染显示。
    if (files === undefined) return genericBubble(result);
    const outcome = hostOutcome(result, patchPaths(files));
    return { fileLines: [...files.map((file) => file.title), ...outcome.extraFiles], status: outcome.status };
  },
} satisfies ContentTool;
