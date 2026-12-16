/** job_output（原样搬迁自 render.ts）：调用头 = 任务 id（wait 标注）；正文 = 本次读到的增量 + 预算外的状态行。 */
import { fenced, toolResultsLineWidth } from '../format.js';
import { truncateResult } from '../truncate.js';
import { genericSection, inlineStatusLines, isMarkdown, jobCall, normalize, resultLimit } from './shared.js';
import type { ToolModule } from './index.js';
import type { RenderPrefs } from '../render.js';
import type { ToolResult } from '../blocks.js';

const JOB_STATUS = /^\[status: .+\]$/u;

/**
 * job_output body: the consuming read's delta, then the host's trailing
 * `[status: …]` (and an optional `[output truncated]` marker) outside the
 * line budget. The status must stay visible even when the delta is long.
 */
function jobOutputSection(result: ToolResult, prefs: RenderPrefs | undefined, standalone: boolean): string {
  const lines = normalize(result?.text).split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const status = lines.length > 0 && JOB_STATUS.test(lines[lines.length - 1].trim())
    ? (lines.pop() as string).trim()
    : undefined;
  if (status === undefined) return genericSection(result, prefs, standalone);

  let trailer = status;
  if (lines.length > 0 && lines[lines.length - 1].trim() === '[output truncated]') {
    lines.pop();
    trailer = `[output truncated]\n${status}`;
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const trailerText = isMarkdown(prefs) ? inlineStatusLines(trailer) : trailer;

  const limit = resultLimit(prefs);
  const body = limit === 0
    ? ''
    : truncateResult(lines.join('\n'), limit, toolResultsLineWidth(prefs));
  if (body === '') return trailerText;
  return isMarkdown(prefs) ? fenced(body, 'text') + `\n\n${trailerText}` : `${body}\n${trailerText}`;
}

export default {
  call: (argsRaw, _result, prefs) => jobCall('job_output', argsRaw, prefs),
  section: jobOutputSection,
} satisfies ToolModule;
