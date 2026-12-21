// 内容型输入工具 write / edit / todo_write / apply_patch 的视图实现（docs/impl/tool-renderers.md §4.2–§4.5）。
// 用例按 docs/requirements/tools/{write,edit,todo_write,apply_patch}.md 的示例逐条断言 plain 与 markdown：
// 并入成功 / 并入失败 / 没并入结果的两条气泡 / 退回通用渲染 / 非预期调用；apply_patch 另覆盖预算、
// 正则不匹配、`*** Move to:`、宿主多出的文件行、中途停止、截断时 `...` 的位置。
// 本文件基础偏好的 maxResultLines 是命令默认值 3；需要其它行数的断言都显式给出。

import test from 'node:test';
import assert from 'node:assert/strict';

import { renderText as render } from './render-helpers.js';
import type { Block, AssistantBlock, ResultBlock, ToolBlock, ToolResult, UnexpectedBlock } from '../src/output/blocks.js';
import type { RenderPrefs } from '../src/output/render.js';
import { UNEXPECTED_CALL_TAG, UNEXPECTED_RESULT_TAG } from './helpers/golden-texts.js';

// 块字面量/工厂只带 render 读取的字段（B/C/A 缺 id/metrics/timer/done，由 machine 填充、render 不读），
// 按 `as unknown as XBlock` 收窄；非预期工具事件块（unexpected）本就无 id/metrics，直接满足 UnexpectedBlock。
// 故意不完整的 result（缺 text）用 `@ts-expect-error` 标注：验证渲染端的防御分支。

const SEP = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎';

const DEFAULT_PREFS = {
  showTools: { pattern: /.*/, maxArgLines: 1 },
  showToolsResult: { pattern: /.*/, maxResultLines: 3 },
  argsLineWidth: 150,
  toolResultsLineWidth: 500,
  textResultsLineWidth: 10000,
  separator: SEP,
  markdown: false,
};

function prefs({
  showTools,
  showToolsResult,
  argsLineWidth,
  toolResultsLineWidth,
  markdown,
}: Partial<RenderPrefs> = {}): RenderPrefs {
  return {
    ...DEFAULT_PREFS,
    showTools: { ...DEFAULT_PREFS.showTools, ...showTools },
    showToolsResult: { ...DEFAULT_PREFS.showToolsResult, ...showToolsResult },
    argsLineWidth: argsLineWidth ?? DEFAULT_PREFS.argsLineWidth,
    toolResultsLineWidth: toolResultsLineWidth ?? DEFAULT_PREFS.toolResultsLineWidth,
    markdown: markdown ?? DEFAULT_PREFS.markdown,
  };
}

/** 假 B 块：缺 id/metrics/timer/done（render 不读）；result 省略 = 没并入结果的调用，extra 补 callId 等。 */
function tool(name: string, argsRaw: string, result: ToolResult | undefined, extra: Partial<ToolBlock> = {}): ToolBlock {
  return { kind: 'tool', name, argsRaw, result, ...extra } as unknown as ToolBlock;
}

/** 假 C 块：缺 id/metrics（render 不读）。 */
function resultBlock(name: string, result: ToolResult, extra: Partial<ResultBlock> = {}): ResultBlock {
  return { kind: 'result', name, result, ...extra } as unknown as ResultBlock;
}

function unexpectedCall(name: string, argsRaw: string): UnexpectedBlock {
  return { kind: 'unexpected', variant: 'call', callId: 'c9', name, argsRaw };
}

const lines = (...parts: string[]) => parts.join('\n');
/** 四反引号代码块；首位的空行用来和前面的调用头隔一个空行。 */
const fence = (lang: string, ...body: string[]) => ['', `\`\`\`\`${lang}`, ...body, '````'].join('\n');
/** plain 与 markdown 各断言一次。 */
function both(block: Block, expectedPlain: string, expectedMarkdown: string, extra: Partial<RenderPrefs> = {}) {
  assert.equal(render(block, prefs(extra)), expectedPlain);
  assert.equal(render(block, prefs({ ...extra, markdown: true })), expectedMarkdown);
}

const envelope = (path: string, content: string, type = 'file') => `<path>${path}</path>\n<type>${type}</type>\n<content>\n${content}\n</content>`;
const HIDDEN = { showToolsResult: { pattern: /^bash$/ } };

// ---------------------------------------------------------------- write

const WRITE_ARGS = JSON.stringify({
  file_path: 'notes.md',
  content: '# 标题\n正文第一行\n正文第二行\n第三行\n第四行\n',
});
const WRITE_RESULT = { text: envelope('notes.md', 'Created file'), isError: false, meta: { path: 'notes.md', diffs: [] } };
const OVERWRITE_ARGS = JSON.stringify({ file_path: 'config.yml', content: 'timeout: 60' });
const OVERWRITE_RESULT = {
  text: envelope('config.yml', 'Updated file'),
  isError: false,
  meta: { path: 'config.yml', diffs: [{ path: 'config.yml', oldText: 'timeout: 30', newText: 'timeout: 60' }] },
};
const WRITE_FAILED = {
  isError: true,
  error: { name: 'FsError', code: 'EACCES' },
  text: "Error: EACCES: permission denied, open 'config.yml'",
};
const WRITE_ERROR_TEXT = ['FsError: EACCES', "Error: EACCES: permission denied, open 'config.yml'"];

test('write §3.1 merged success: a new file lists the content as + lines, then the confirmation', () => {
  both(
    tool('write', WRITE_ARGS, WRITE_RESULT),
    lines('[write] notes.md', '+# 标题', '+正文第一行', '+正文第二行', '...', 'Created file'),
    lines('**write**(`notes.md`)', fence('diff', '+# 标题', '+正文第一行', '+正文第二行', '...'), '', '`Created file`'),
  );
});

test('write §3.1 merged success: overwriting shows meta.diffs (all - lines, then all + lines) instead of the arguments', () => {
  both(
    tool('write', OVERWRITE_ARGS, OVERWRITE_RESULT),
    lines('[write] config.yml', '-timeout: 30', '+timeout: 60', 'Updated file'),
    lines('**write**(`config.yml`)', fence('diff', '-timeout: 30', '+timeout: 60'), '', '`Updated file`'),
  );
  // 多处修改按数组顺序逐项输出；空行（含只有空白的行）跳过、不占额度；oldText 为 null 时没有 - 行。
  const multi = {
    ...OVERWRITE_RESULT,
    meta: {
      diffs: [
        { path: 'config.yml', oldText: 'a\n\nb\n  \n', newText: 'c\n\nd' },
        { path: 'config.yml', oldText: null, newText: 'e' },
      ],
    },
  };
  assert.equal(
    render(tool('write', OVERWRITE_ARGS, multi), prefs({ showToolsResult: { maxResultLines: -1 } })),
    lines('[write] config.yml', '-a', '-b', '+c', '+d', '+e', 'Updated file'),
  );
});

test('write §2 file name: meta.path → envelope path → argument; blank sources are skipped; none leaves the bare tool name', () => {
  const created = { text: envelope('env.md', 'Created file'), isError: false };
  assert.equal(
    render(tool('write', '{"file_path":"arg.md"}', { ...created, meta: { path: 'meta.md', diffs: [] } }), prefs()),
    '[write] meta.md\nCreated file',
  );
  // 信封 <type> 的值不限。
  assert.equal(
    render(tool('write', '{"file_path":"arg.md"}', { text: envelope('env.md', 'Created file', 'blob'), isError: false }), prefs()),
    '[write] env.md\nCreated file',
  );
  // 信封里的路径为空、或宿主正文不是信封：取参数。
  assert.equal(render(tool('write', '{"file_path":"arg.md"}', { text: envelope('  ', 'Created file'), isError: false }), prefs()), '[write] arg.md\nCreated file');
  assert.equal(render(tool('write', '{"file_path":"arg.md"}', { text: 'Created file', isError: false }), prefs()), '[write] arg.md\nCreated file');
  // 各来源都不可用：只有工具名，不退回通用渲染。
  both(
    tool('write', '{"content":"x"}', { text: 'Created file', isError: false }),
    lines('[write]', '+x', 'Created file'),
    lines('**write**', fence('diff', '+x'), '', '`Created file`'),
  );
  // 文件名按 argsLineWidth 截断。
  assert.equal(
    render(tool('write', '{"content":"x"}', { text: 'Created file', isError: false, meta: { path: 'a'.repeat(11) } }), prefs({ argsLineWidth: 10 })),
    lines(`[write] ${'a'.repeat(10)}...`, '+x', 'Created file'),
  );
});

test('write §1 a host body that is not an envelope is the confirmation as a whole', () => {
  // 三段不齐全或顺序不对：整段宿主正文作为确认句，多行在 markdown 下放进 text 块。
  const partial = 'Wrote config.yml\n<type>file</type>\n<content>Updated file</content>';
  both(
    tool('write', '{"file_path":"config.yml"}', { text: partial, isError: false }),
    lines('[write] config.yml', partial),
    lines('**write**(`config.yml`)', fence('text', partial)),
  );
});

test('write §3.2 merged failure: call header, failure marker and error text only — the content is not shown', () => {
  both(
    tool('write', JSON.stringify({ file_path: 'config.yml', content: 'timeout: 60' }), WRITE_FAILED),
    lines('[write] config.yml', '[工具执行失败]', ...WRITE_ERROR_TEXT),
    lines('**write**(`config.yml`)', '', '**工具执行失败**', fence('text', ...WRITE_ERROR_TEXT)),
  );
  // 错误文本占额度（默认 3 行）；有 reason 时第一行追加 ` — reason`。
  const three = { isError: true, error: { name: 'FsError', code: 'EACCES', reason: 'denied' }, text: 'l1\nl2\nl3' };
  assert.equal(render(tool('write', '{"file_path":"c.yml"}', three), prefs()), lines('[write] c.yml', '[工具执行失败]', 'FsError: EACCES — denied', 'l1', 'l2', '...'));
  // 两部分都没有时显示（未知错误）；行数 0 时只剩标记；正则不匹配时只剩调用头。
  // @ts-expect-error 反例：结果缺 text 与 error（渲染端防御为「未知错误」）
  assert.equal(render(tool('write', '{"file_path":"c.yml"}', { isError: true }), prefs()), lines('[write] c.yml', '[工具执行失败]', '（未知错误）'));
  assert.equal(render(tool('write', '{"file_path":"c.yml"}', WRITE_FAILED), prefs({ showToolsResult: { maxResultLines: 0 } })), lines('[write] c.yml', '[工具执行失败]'));
  assert.equal(render(tool('write', '{"file_path":"c.yml"}', WRITE_FAILED), prefs(HIDDEN)), '[write] c.yml');
});

test('write §3.3 not merged: the call bubble carries the callId and the content, the result bubble only the confirmation', () => {
  both(
    tool('write', WRITE_ARGS, undefined, { callId: 'c1' }),
    lines('[write(callId: c1)] notes.md', '+# 标题', '+正文第一行', '+正文第二行', '...'),
    lines('**write(callId: c1)**(`notes.md`)', fence('diff', '+# 标题', '+正文第一行', '+正文第二行', '...')),
  );
  both(
    resultBlock('write', WRITE_RESULT, { callId: 'c1' }),
    lines('[工具结果] write(callId: c1)', 'Created file'),
    lines('**[工具结果]** write(callId: c1)', '', '`Created file`'),
  );
  // 结果气泡失败：把 §3.2 的调用头换成结果头。
  both(
    resultBlock('write', WRITE_FAILED, { callId: 'c1' }),
    lines('[工具结果] write(callId: c1)', '[工具执行失败]', ...WRITE_ERROR_TEXT),
    lines('**[工具结果]** write(callId: c1)', '', '**工具执行失败**', fence('text', ...WRITE_ERROR_TEXT)),
  );
  // 确认句不占额度、不受正则控制；空结果是 (no output)；信封的 <content> 为空时正文为空、不打出整段信封。
  assert.equal(render(resultBlock('write', WRITE_RESULT, { callId: 'c1' }), prefs({ showToolsResult: { maxResultLines: 0 } })), '[工具结果] write(callId: c1)\nCreated file');
  assert.equal(render(resultBlock('write', WRITE_RESULT, { callId: 'c1' }), prefs(HIDDEN)), '[工具结果] write(callId: c1)\nCreated file');
  assert.equal(render(resultBlock('write', { text: '', isError: false }, { callId: 'c1' }), prefs()), '[工具结果] write(callId: c1)\n(no output)');
  assert.equal(render(resultBlock('write', { text: '', isError: false }, { callId: 'c1' }), prefs({ markdown: true })), '**[工具结果]** write(callId: c1)\n\n`(no output)`');
  assert.equal(render(resultBlock('write', { text: envelope('a.md', ''), isError: false }, { callId: 'c1' }), prefs()), '[工具结果] write(callId: c1)');
});

test('write §3.4 incomplete data only drops the matching part', () => {
  // 没并入结果且 content 不是字符串：只有调用头。
  assert.equal(render(tool('write', '{"file_path":"a.md"}', undefined, { callId: 'c1' }), prefs()), '[write(callId: c1)] a.md');
  // 并入成功但 meta.diffs 为空、content 不是字符串：只有调用头和确认句。
  assert.equal(render(tool('write', '{"file_path":"a.md"}', { text: envelope('a.md', 'Created file'), isError: false, meta: { diffs: [] } }), prefs()), '[write] a.md\nCreated file');
  // 并入成功但宿主正文为空：没有确认句。
  assert.equal(render(tool('write', '{"file_path":"a.md"}', { text: '', isError: false }), prefs()), '[write] a.md');
});

test('write §4 budget: the content is regex- and line-controlled, the confirmation is not; widths apply per part', () => {
  const block = tool('write', WRITE_ARGS, WRITE_RESULT);
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: -1 } })),
    lines('[write] notes.md', '+# 标题', '+正文第一行', '+正文第二行', '+第三行', '+第四行', 'Created file'),
  );
  both(
    block,
    lines('[write] notes.md', 'Created file'),
    lines('**write**(`notes.md`)', '', '`Created file`'),
    { showToolsResult: { maxResultLines: 0 } },
  );
  both(
    block,
    lines('[write] notes.md', 'Created file'),
    lines('**write**(`notes.md`)', '', '`Created file`'),
    HIDDEN,
  );
  // 宽度：内容行按 toolResultsLineWidth（前缀计入），文件名按 argsLineWidth，确认句不截断。
  const wide = JSON.stringify({ file_path: 'a'.repeat(11), content: 'x'.repeat(11) });
  assert.equal(
    render(tool('write', wide, { text: 'c'.repeat(12), isError: false }), prefs({ argsLineWidth: 10, toolResultsLineWidth: 10 })),
    lines(`[write] ${'a'.repeat(10)}...`, `+${'x'.repeat(9)}...`, 'c'.repeat(12)),
  );
  // 参数 content 的空行保留并占额度；末尾的换行先去掉（`a\n\n` 只有 `-a` 那样的一行 `+a`）。
  assert.equal(render(tool('write', '{"file_path":"a.md","content":"1\\n\\n2\\n\\n3"}', undefined), prefs()), lines('[write] a.md', '+1', '+', '+2', '...'));
  assert.equal(render(tool('write', '{"file_path":"a.md","content":"a\\n\\n"}', undefined), prefs({ showToolsResult: { maxResultLines: -1 } })), '[write] a.md\n+a');
  // /show-tools 不匹配时整段不显示。
  assert.equal(render(block, prefs({ showTools: { pattern: /^bash$/ } })), '');
});

test('write §3.6 unexpected call: plain shape in both modes, immune to the regexes, limited by the line count', () => {
  const text = lines(`${UNEXPECTED_CALL_TAG} write(callId: c9) notes.md`, '+# 标题', '+正文第一行', '+正文第二行', '...');
  assert.equal(render(unexpectedCall('write', WRITE_ARGS), prefs()), text);
  assert.equal(render(unexpectedCall('write', WRITE_ARGS), prefs({ ...HIDDEN, markdown: true, showTools: { pattern: /^bash$/ } })), text);
  assert.equal(render(unexpectedCall('write', WRITE_ARGS), prefs({ showToolsResult: { maxResultLines: 0 } })), `${UNEXPECTED_CALL_TAG} write(callId: c9) notes.md`);
});

// ---------------------------------------------------------------- edit

const EDIT_ARGS = JSON.stringify({ file_path: 'src/a.ts', old_string: 'const x = 1;', new_string: 'const x = 2;', replace_all: false });
const EDIT_RESULT = {
  text: 'The file src/a.ts has been updated successfully.',
  isError: false,
  meta: { path: 'src/a.ts', diffs: [{ path: 'src/a.ts', oldText: 'const x = 1;', newText: 'const x = 2;' }] },
};
const EDIT_FAILED = { isError: true, error: { name: 'FsError', code: 'EACCES', reason: 'permission denied' }, text: "Error: EACCES: permission denied, open 'src/a.ts'" };
const EDIT_ERROR_TEXT = ['FsError: EACCES — permission denied', "Error: EACCES: permission denied, open 'src/a.ts'"];

test('edit §3.1 merged success: diff lines from meta.diffs, then the success sentence', () => {
  both(
    tool('edit', EDIT_ARGS, EDIT_RESULT),
    lines('[edit] src/a.ts', '-const x = 1;', '+const x = 2;', EDIT_RESULT.text),
    lines('**edit**(`src/a.ts`)', fence('diff', '-const x = 1;', '+const x = 2;'), '', `\`${EDIT_RESULT.text}\``),
  );
  // 全部替换时的成功句同样保留。
  const all = 'The file src/a.ts has been updated. All occurrences were successfully replaced.';
  assert.equal(render(tool('edit', EDIT_ARGS, { ...EDIT_RESULT, text: all }), prefs()), lines('[edit] src/a.ts', '-const x = 1;', '+const x = 2;', all));
  // meta.diffs 里空行（含只有空白的行）跳过、不占额度；多项按数组顺序。
  const skip = { text: 'updated', isError: false, meta: { diffs: [{ path: 'e', oldText: '\n', newText: '\n' }, { path: 'e', oldText: 'a\n\nb', newText: 'c\n\nd' }] } };
  assert.equal(render(tool('edit', '{"file_path":"e"}', skip), prefs({ showToolsResult: { maxResultLines: -1 } })), lines('[edit] e', '-a', '-b', '+c', '+d', 'updated'));
});

test('edit §2 file name: meta.path → argument file_path (an edit result is not an envelope)', () => {
  assert.equal(render(tool('edit', '{"file_path":"arg.ts"}', { ...EDIT_RESULT, meta: { path: 'meta.ts', diffs: [] } }), prefs()), lines('[edit] meta.ts', EDIT_RESULT.text));
  // 宿主正文即使长得像信封也不解析：文件名取参数，整段正文作为成功句。
  const synthetic = envelope('/from-envelope', 'changed');
  both(
    tool('edit', '{"file_path":"/from-args"}', { text: synthetic, isError: false }),
    lines('[edit] /from-args', synthetic),
    lines('**edit**(`/from-args`)', fence('text', synthetic)),
  );
  // 各来源都不可用时只有工具名。
  assert.equal(render(tool('edit', '{"old_string":"a","new_string":"b"}', { text: 'updated', isError: false, meta: { diffs: [{ path: 'e', oldText: 'a', newText: 'b' }] } }), prefs()), lines('[edit]', '-a', '+b', 'updated'));
});

test('edit §3.2 merged failure: call header, failure marker and error text only — the diff is not shown', () => {
  both(
    tool('edit', EDIT_ARGS, EDIT_FAILED),
    lines('[edit] src/a.ts', '[工具执行失败]', ...EDIT_ERROR_TEXT),
    lines('**edit**(`src/a.ts`)', '', '**工具执行失败**', fence('text', ...EDIT_ERROR_TEXT)),
  );
  // 行数 0 时只剩调用头和标记；正则不匹配时只剩调用头。
  assert.equal(render(tool('edit', EDIT_ARGS, EDIT_FAILED), prefs({ showToolsResult: { maxResultLines: 0 } })), lines('[edit] src/a.ts', '[工具执行失败]'));
  assert.equal(render(tool('edit', EDIT_ARGS, EDIT_FAILED), prefs(HIDDEN)), '[edit] src/a.ts');
});

test('edit §3.3 not merged: the call bubble shows - lines of old_string and + lines of new_string, the result bubble only the success sentence', () => {
  both(
    tool('edit', EDIT_ARGS, undefined, { callId: 'c1' }),
    lines('[edit(callId: c1)] src/a.ts', '-const x = 1;', '+const x = 2;'),
    lines('**edit(callId: c1)**(`src/a.ts`)', fence('diff', '-const x = 1;', '+const x = 2;')),
  );
  both(
    resultBlock('edit', EDIT_RESULT, { callId: 'c1', argsRaw: EDIT_ARGS }),
    lines('[工具结果] edit(callId: c1)', EDIT_RESULT.text),
    lines('**[工具结果]** edit(callId: c1)', '', `\`${EDIT_RESULT.text}\``),
  );
  const rejected = { isError: true, error: { name: 'ToolError', code: 'EPERM', reason: 'rejected' } };
  both(
    // @ts-expect-error 反例：结果缺 text（渲染端按失败规则只显示错误文本）
    resultBlock('edit', rejected, { callId: 'c1', argsRaw: EDIT_ARGS }),
    lines('[工具结果] edit(callId: c1)', '[工具执行失败]', 'ToolError: EPERM — rejected'),
    lines('**[工具结果]** edit(callId: c1)', '', '**工具执行失败**', fence('text', 'ToolError: EPERM — rejected')),
  );
  // 结果气泡里的确认句不占额度、不受正则控制；空结果是 (no output)。
  assert.equal(render(resultBlock('edit', EDIT_RESULT, { callId: 'c1' }), prefs({ showToolsResult: { maxResultLines: 0 } })), lines('[工具结果] edit(callId: c1)', EDIT_RESULT.text));
  assert.equal(render(resultBlock('edit', EDIT_RESULT, { callId: 'c1' }), prefs(HIDDEN)), lines('[工具结果] edit(callId: c1)', EDIT_RESULT.text));
  assert.equal(render(resultBlock('edit', { text: '', isError: false }, { callId: 'c1' }), prefs()), '[工具结果] edit(callId: c1)\n(no output)');
});

test('edit §3.4 incomplete data only drops the matching part', () => {
  // old_string / new_string 不是字符串时按空处理：气泡只有调用头。
  assert.equal(render(tool('edit', '{"file_path":"e"}', undefined), prefs()), '[edit] e');
  assert.equal(render(tool('edit', '{"file_path":"e","old_string":1,"new_string":{}}', undefined), prefs()), '[edit] e');
  // meta.diffs 为空或缺失时：只有调用头和成功句。
  assert.equal(render(tool('edit', '{"file_path":"e"}', { text: 'updated', isError: false, meta: { diffs: [] } }), prefs()), '[edit] e\nupdated');
  assert.equal(render(tool('edit', '{"file_path":"e"}', { text: 'updated', isError: false }), prefs()), '[edit] e\nupdated');
  // 并入成功但宿主正文为空：没有成功句。
  assert.equal(render(tool('edit', '{"file_path":"e"}', { text: '', isError: false }), prefs()), '[edit] e');
});

test('edit §4 budget: parameter lines keep blank lines; widths apply per part; the success sentence is unbudgeted', () => {
  // 参数来源的空行保留（显示为只有前缀）并占额度；去掉末尾换行对 old_string、new_string 分别进行。
  const args = JSON.stringify({ file_path: 'e', old_string: 'a\n\n', new_string: 'b\n\nc\n\n' });
  assert.equal(render(tool('edit', args, undefined), prefs({ showToolsResult: { maxResultLines: -1 } })), lines('[edit] e', '-a', '+b', '+', '+c'));
  assert.equal(render(tool('edit', args, undefined), prefs()), lines('[edit] e', '-a', '+b', '+', '...'));
  // 宽度：-/+ 行按 toolResultsLineWidth（前缀计入）；行数 0 或正则不匹配时只剩调用头和成功句。
  const wide = JSON.stringify({ file_path: 'e', old_string: 'x'.repeat(11), new_string: 'y'.repeat(11) });
  assert.equal(render(tool('edit', wide, undefined), prefs({ toolResultsLineWidth: 10 })), lines('[edit] e', `-${'x'.repeat(9)}...`, `+${'y'.repeat(9)}...`));
  const merged = tool('edit', wide, { text: 'updated', isError: false, meta: { diffs: [{ oldText: 'x'.repeat(11), newText: 'y'.repeat(11) }] } });
  assert.equal(render(merged, prefs({ toolResultsLineWidth: 10 })), lines('[edit] e', `-${'x'.repeat(9)}...`, `+${'y'.repeat(9)}...`, 'updated'));
  both(merged, lines('[edit] e', 'updated'), lines('**edit**(`e`)', '', '`updated`'), { showToolsResult: { maxResultLines: 0 } });
  both(merged, lines('[edit] e', 'updated'), lines('**edit**(`e`)', '', '`updated`'), HIDDEN);
  assert.equal(render(merged, prefs({ showTools: { pattern: /^bash$/ } })), '');
});

test('edit §3.6 unexpected call: plain shape in both modes, immune to the regexes, limited by the line count', () => {
  const text = lines(`${UNEXPECTED_CALL_TAG} edit(callId: c9) src/a.ts`, '-const x = 1;', '+const x = 2;');
  assert.equal(render(unexpectedCall('edit', EDIT_ARGS), prefs()), text);
  assert.equal(render(unexpectedCall('edit', EDIT_ARGS), prefs({ ...HIDDEN, markdown: true, showTools: { pattern: /^bash$/ } })), text);
  assert.equal(render(unexpectedCall('edit', EDIT_ARGS), prefs({ showToolsResult: { maxResultLines: 0 } })), `${UNEXPECTED_CALL_TAG} edit(callId: c9) src/a.ts`);
});

test('edit unexpected result: the late failed result is the WARNING label with the callId, then the failure marker and error text', () => {
  const block: UnexpectedBlock = { kind: 'unexpected', variant: 'result', callId: 'c1', name: 'edit', result: EDIT_FAILED };
  const head = `${UNEXPECTED_RESULT_TAG} edit(callId: c1)`;
  // 正文复用结果气泡的失败规则：头 + 标记 + 错误文本（markdown 下头与正文之间空行）。
  assert.equal(render(block, prefs()), lines(head, '[工具执行失败]', ...EDIT_ERROR_TEXT));
  assert.equal(render(block, prefs({ markdown: true })), lines(head, '', '**工具执行失败**', fence('text', ...EDIT_ERROR_TEXT)));
  // 行数为 0：头 + 标记；正则不匹配：错误标记也不显示，只剩头。
  assert.equal(render(block, prefs({ showToolsResult: { maxResultLines: 0 } })), lines(head, '[工具执行失败]'));
  assert.equal(render(block, prefs(HIDDEN)), head);
  assert.equal(render(block, prefs({ ...HIDDEN, markdown: true })), head);
});

test('edit §3.3 failed result bubble under a non-matching /show-tools-result regex: only the [工具结果] line is left', () => {
  const block = resultBlock('edit', EDIT_FAILED, { callId: 'c1', argsRaw: EDIT_ARGS });
  // 结果气泡不因正则整体隐藏（仍发出头这一行），但失败正文（标记 + 错误文本）受正则控制。
  assert.equal(render(block, prefs(HIDDEN)), '[工具结果] edit(callId: c1)');
  assert.equal(render(block, prefs({ ...HIDDEN, markdown: true })), '**[工具结果]** edit(callId: c1)');
  // 对照：正则匹配、行数为 0 时是头 + 标记。
  assert.equal(render(block, prefs({ showToolsResult: { maxResultLines: 0 } })), lines('[工具结果] edit(callId: c1)', '[工具执行失败]'));
});

test('edit §3.5 a call merged into an assistant block is a tool segment separated from the text', () => {
  const args = JSON.stringify({ file_path: 'config.yml', old_string: 'timeout: 30', new_string: 'timeout: 60' });
  const result = { text: 'The file config.yml has been updated successfully.', isError: false, meta: { diffs: [{ path: 'config.yml', oldText: 'timeout: 30', newText: 'timeout: 60' }] } };
  const unit = ['[edit] config.yml', '-timeout: 30', '+timeout: 60', result.text];
  const mdUnit = ['**edit**(`config.yml`)', fence('diff', '-timeout: 30', '+timeout: 60'), '', `\`${result.text}\``];
  assert.equal(
    render({ kind: 'assistant', reasoningText: '先想一下。', thinkingMs: 2500, text: '先改配置。', segments: [{ callId: 'c1', name: 'edit', argsRaw: args, result }] } as unknown as AssistantBlock, prefs({ showToolsResult: { maxResultLines: -1 } })),
    lines('[思考（共1行）] · 2s', '先想一下。', SEP, '先改配置。', SEP, ...unit),
  );
  assert.equal(
    render({ kind: 'assistant', reasoningText: '先想一下。', thinkingMs: 2500, text: '先改配置。', segments: [{ callId: 'c1', name: 'edit', argsRaw: args, result }] } as unknown as AssistantBlock, prefs({ showToolsResult: { maxResultLines: -1 }, markdown: true })),
    lines('_思考（共1行） · 2s_', '> 先想一下。', '', '---', '', '先改配置。', '', '---', '', ...mdUnit),
  );
  // 没并入结果的段带 callId 标注；被 /show-tools 隐藏的段不产生分隔行。
  const pending = { kind: 'assistant', reasoningText: '', text: '我来修改配置。', segments: [{ callId: 'c1', name: 'edit', argsRaw: args }] } as unknown as AssistantBlock;
  assert.equal(render(pending, prefs({ showToolsResult: { maxResultLines: -1 } })), lines('我来修改配置。', SEP, '[edit(callId: c1)] config.yml', '-timeout: 30', '+timeout: 60'));
  assert.equal(render(pending, prefs({ showToolsResult: { maxResultLines: -1 }, markdown: true })), lines('我来修改配置。', '', '---', '', '**edit(callId: c1)**(`config.yml`)', fence('diff', '-timeout: 30', '+timeout: 60')));
  assert.equal(render(pending, prefs({ showToolsResult: { maxResultLines: 0 } })), lines('我来修改配置。', SEP, '[edit(callId: c1)] config.yml'));
  assert.equal(render(pending, prefs({ showTools: { pattern: /^bash$/ } })), '我来修改配置。');
});

// ---------------------------------------------------------------- todo_write

const TODOS = JSON.stringify({
  todos: [
    { content: '写测试', status: 'completed' },
    { content: '实现功能', status: 'in_progress' },
    { content: '更新文档', status: 'pending' },
    { content: '第四项', status: 'pending' },
    { content: '第五项', status: 'pending' },
  ],
});
const TODO_RESULT = { text: 'Updated todo list: 3 pending, 1 in progress, 1 completed.', isError: false };
const TODO_FAILED = { isError: true, error: { name: 'ToolArgsError', code: 'TOOL_ARGS' }, text: 'todos[3].content must be a non-empty string' };
const TODO_ERROR_TEXT = ['ToolArgsError: TOOL_ARGS', 'todos[3].content must be a non-empty string'];
const TODO_LIST = ['✓ 写测试', '● 实现功能', '○ 更新文档', '...'];

test('todo_write §3.1 merged success: the host confirmation becomes the header, the list follows', () => {
  both(
    tool('todo_write', TODOS, TODO_RESULT),
    lines('[todo_write] Updated todo list: 3 pending, 1 in progress, 1 completed.', ...TODO_LIST),
    lines('**todo_write**(Updated todo list: 3 pending, 1 in progress, 1 completed.)', fence('text', ...TODO_LIST)),
  );
  // 正则不匹配 todo_write 时清单不显示，调用头里的确认句仍然显示；行数 0 同理。
  assert.equal(render(tool('todo_write', TODOS, TODO_RESULT), prefs(HIDDEN)), '[todo_write] Updated todo list: 3 pending, 1 in progress, 1 completed.');
  assert.equal(render(tool('todo_write', TODOS, TODO_RESULT), prefs({ showToolsResult: { maxResultLines: 0 } })), '[todo_write] Updated todo list: 3 pending, 1 in progress, 1 completed.');
  // 确认句有多行时只取首行；确认句为空时仍是「N 项」；调用头里的确认句不截断。
  assert.equal(render(tool('todo_write', TODOS, { text: '  Updated todo list: 1 pending.\nsecond line\n', isError: false }), prefs()), lines('[todo_write] Updated todo list: 1 pending.', ...TODO_LIST));
  assert.equal(render(tool('todo_write', TODOS, { text: ' \n', isError: false }), prefs()), lines('[todo_write] 5 项', ...TODO_LIST));
  assert.equal(render(tool('todo_write', TODOS, { text: 'c'.repeat(12), isError: false }), prefs({ argsLineWidth: 10 })), lines(`[todo_write] ${'c'.repeat(12)}`, ...TODO_LIST));
});

test('todo_write §2 list: invalid items are skipped but still counted in「N 项」; content whitespace is collapsed', () => {
  const mixed = JSON.stringify({
    todos: [
      { content: 'a', status: 'pending' },
      { content: 1, status: 'pending' },
      { content: 'b', status: 'unknown' },
      { content: 'c' },
      { status: 'completed' },
      'junk',
      null,
      { content: ' \n ', status: 'completed' },
    ],
  });
  assert.equal(render(tool('todo_write', mixed, undefined), prefs({ showToolsResult: { maxResultLines: -1 } })), lines('[todo_write] 8 项', '○ a'));
  assert.equal(
    render(tool('todo_write', JSON.stringify({ todos: [{ content: 'a\n   b', status: 'in_progress' }, { content: 'c\t d ', status: 'completed' }] }), undefined), prefs({ showToolsResult: { maxResultLines: -1 } })),
    lines('[todo_write] 2 项', '● a b', '✓ c d'),
  );
  // todos 为空或全部被跳过时只有调用头。
  assert.equal(render(tool('todo_write', '{"todos":[]}', undefined), prefs()), '[todo_write] 0 项');
  assert.equal(render(tool('todo_write', '{"todos":[]}', undefined, { callId: 'c1' }), prefs({ markdown: true })), '**todo_write(callId: c1)**(0 项)');
  // 清单行按 toolResultsLineWidth 截断（待办符号计入），不受 argsLineWidth 影响。
  const long = JSON.stringify({ todos: [{ content: 'x'.repeat(11), status: 'pending' }] });
  assert.equal(render(tool('todo_write', long, undefined), prefs({ toolResultsLineWidth: 10 })), `[todo_write] 1 项\n○ ${'x'.repeat(8)}...`);
  assert.equal(render(tool('todo_write', long, undefined), prefs({ argsLineWidth: 10 })), `[todo_write] 1 项\n○ ${'x'.repeat(11)}`);
});

test('todo_write §3.2 merged failure: the header is「N 项」, then the failure marker and error text — the list is not shown', () => {
  both(
    tool('todo_write', TODOS, TODO_FAILED),
    lines('[todo_write] 5 项', '[工具执行失败]', ...TODO_ERROR_TEXT),
    lines('**todo_write**(5 项)', '', '**工具执行失败**', fence('text', ...TODO_ERROR_TEXT)),
  );
  assert.equal(render(tool('todo_write', TODOS, TODO_FAILED), prefs({ showToolsResult: { maxResultLines: 0 } })), lines('[todo_write] 5 项', '[工具执行失败]'));
  assert.equal(render(tool('todo_write', TODOS, TODO_FAILED), prefs(HIDDEN)), '[todo_write] 5 项');
});

test('todo_write §3.3 not merged: the call bubble carries the callId and「N 项」, the result bubble only the confirmation', () => {
  both(
    tool('todo_write', TODOS, undefined, { callId: 'c1' }),
    lines('[todo_write(callId: c1)] 5 项', ...TODO_LIST),
    lines('**todo_write(callId: c1)**(5 项)', fence('text', ...TODO_LIST)),
  );
  both(
    resultBlock('todo_write', TODO_RESULT, { callId: 'c1', argsRaw: TODOS }),
    lines('[工具结果] todo_write(callId: c1)', TODO_RESULT.text),
    lines('**[工具结果]** todo_write(callId: c1)', '', `\`${TODO_RESULT.text}\``),
  );
  both(
    resultBlock('todo_write', TODO_FAILED, { callId: 'c1', argsRaw: TODOS }),
    lines('[工具结果] todo_write(callId: c1)', '[工具执行失败]', ...TODO_ERROR_TEXT),
    lines('**[工具结果]** todo_write(callId: c1)', '', '**工具执行失败**', fence('text', ...TODO_ERROR_TEXT)),
  );
  // 结果气泡里的确认句不占额度、不受正则控制；多行确认句整段显示；空结果是 (no output)。
  assert.equal(render(resultBlock('todo_write', TODO_RESULT, { callId: 'c1', argsRaw: TODOS }), prefs({ showToolsResult: { maxResultLines: 0 } })), lines('[工具结果] todo_write(callId: c1)', TODO_RESULT.text));
  assert.equal(render(resultBlock('todo_write', TODO_RESULT, { callId: 'c1', argsRaw: TODOS }), prefs(HIDDEN)), lines('[工具结果] todo_write(callId: c1)', TODO_RESULT.text));
  assert.equal(
    render(resultBlock('todo_write', { text: 'Updated todo list: 1 pending.\nsecond line', isError: false }, { callId: 'c1', argsRaw: TODOS }), prefs({ markdown: true })),
    lines('**[工具结果]** todo_write(callId: c1)', fence('text', 'Updated todo list: 1 pending.', 'second line')),
  );
  assert.equal(render(resultBlock('todo_write', { text: '', isError: false }, { callId: 'c1', argsRaw: TODOS }), prefs()), '[工具结果] todo_write(callId: c1)\n(no output)');
});

test('todo_write §3.4 a non-array todos sends the call and the result to the generic rendering', () => {
  const args = '{"todos":"x"}';
  const result = { text: 'Updated todo list: 1 pending.\nok', isError: false };
  // 调用：参数 JSON 压成一行（结果没并入时带 callId）。
  assert.equal(render(tool('todo_write', args, undefined), prefs()), '[todo_write] ({"todos":"x"})');
  assert.equal(render(tool('todo_write', args, undefined, { callId: 'c1' }), prefs()), '[todo_write(callId: c1)] ({"todos":"x"})');
  assert.equal(render(tool('todo_write', args, undefined), prefs({ markdown: true })), '**todo_write**(`{"todos":"x"}`)');
  // 并入的结果原样显示，受正则、行数和宽度限制。
  assert.equal(render(tool('todo_write', args, result), prefs()), lines('[todo_write] ({"todos":"x"})', 'Updated todo list: 1 pending.', 'ok'));
  assert.equal(render(tool('todo_write', args, result), prefs({ showToolsResult: { maxResultLines: 1 } })), lines('[todo_write] ({"todos":"x"})', 'Updated todo list: 1 pending.', '...'));
  assert.equal(render(tool('todo_write', args, result), prefs(HIDDEN)), '[todo_write] ({"todos":"x"})');
  assert.equal(
    render(tool('todo_write', args, result), prefs({ markdown: true })),
    lines('**todo_write**(`{"todos":"x"}`)', fence('text', 'Updated todo list: 1 pending.', 'ok')),
  );
  // 结果没并入时的结果气泡：结果头加原样正文，同样受限；只剩结果头时这一行仍然发出。
  const bubble = resultBlock('todo_write', result, { callId: 'c1', argsRaw: args });
  assert.equal(render(bubble, prefs({ showToolsResult: { maxResultLines: 1 } })), lines('[工具结果] todo_write(callId: c1)', 'Updated todo list: 1 pending.', '...'));
  assert.equal(render(bubble, prefs({ showToolsResult: { maxResultLines: 1 }, markdown: true })), lines('**[工具结果]** todo_write(callId: c1)', fence('text', 'Updated todo list: 1 pending.', '...')));
  assert.equal(render(bubble, prefs(HIDDEN)), '[工具结果] todo_write(callId: c1)');
  assert.equal(render(resultBlock('todo_write', { text: '', isError: false }, { callId: 'c1', argsRaw: args }), prefs()), '[工具结果] todo_write(callId: c1)\n(no output)');
  // 失败结果沿用通用规则的错误文本（name: code — reason）。
  assert.equal(render(tool('todo_write', args, TODO_FAILED), prefs()), lines('[todo_write] ({"todos":"x"})', '[工具执行失败]', 'ToolArgsError: TOOL_ARGS'));
});

test('todo_write §3.6 unexpected call: plain shape in both modes, immune to the regexes, limited by the line count', () => {
  const text = lines(`${UNEXPECTED_CALL_TAG} todo_write(callId: c9) 5 项`, ...TODO_LIST);
  assert.equal(render(unexpectedCall('todo_write', TODOS), prefs()), text);
  assert.equal(render(unexpectedCall('todo_write', TODOS), prefs({ ...HIDDEN, markdown: true, showTools: { pattern: /^bash$/ } })), text);
  assert.equal(render(unexpectedCall('todo_write', TODOS), prefs({ showToolsResult: { maxResultLines: 0 } })), `${UNEXPECTED_CALL_TAG} todo_write(callId: c9) 5 项`);
  // 触发退回通用渲染的调用：参数部分按通用渲染处理。
  assert.equal(render(unexpectedCall('todo_write', '{"todos":"x"}'), prefs({ markdown: true })), `${UNEXPECTED_CALL_TAG} todo_write(callId: c9) ({"todos":"x"})`);
});

// ---------------------------------------------------------------- apply_patch

const PATCH = [
  '*** Begin Patch',
  '*** Update File: src/a.ts',
  '@@',
  '-const x = 1;',
  '+const x = 2;',
  '*** Add File: src/b.ts',
  '+export const y = 2;',
  '*** End Patch',
  '',
].join('\n');
const patchArgs = (input: string) => JSON.stringify({ input });
const PATCH_ARGS = patchArgs(PATCH);
const PATCH_OK = { text: 'Success. Updated the following files:\nM src/a.ts\nA src/b.ts', isError: false };
const PATCH_HEADER = '[apply_patch] src/a.ts, src/b.ts';
const PATCH_MD_HEADER = '**apply_patch**(`src/a.ts, src/b.ts`)\n';
const PATCH_ALL = [PATCH_HEADER, 'M src/a.ts', '-const x = 1;', '+const x = 2;', 'A src/b.ts', '+export const y = 2;'];
const PATCH_MD_ALL = [PATCH_MD_HEADER, '`M src/a.ts`', fence('diff', '-const x = 1;', '+const x = 2;'), '', '`A src/b.ts`', fence('diff', '+export const y = 2;')];
const UNLIMITED = { showToolsResult: { maxResultLines: -1 } };
const STOPPED = 'Patch stopped after 1 of 2 operations.\nCompleted:\n- operation 1 (update src/a.ts, patch line 3): ok\nFailed:\n- operation 2 (add src/b.ts, patch line 7): <宿主给的失败原因>';

test('apply_patch §3.1 merged success: header + one segment per file; the Success line is dropped', () => {
  both(tool('apply_patch', PATCH_ARGS, PATCH_OK), lines(...PATCH_ALL), lines(...PATCH_MD_ALL), UNLIMITED);
  // 宿主文件行与 patch 文件头路径相同：直接丢弃（状态字母以 patch 为准）。
  const swapped = { text: 'Success. Updated the following files:\nA src/a.ts\nD src/b.ts', isError: false };
  assert.equal(render(tool('apply_patch', PATCH_ARGS, swapped), prefs(UNLIMITED)), lines(...PATCH_ALL));
  // 宿主结果里 patch 找不到的文件在内容末尾只显示文件行；其它行作为状态句保留在内容后。
  const extra = { text: 'Success. Updated the following files:\nM src/a.ts\nA src/b.ts\nD src/old.ts\nWarning: 1 file skipped', isError: false };
  assert.equal(render(tool('apply_patch', PATCH_ARGS, extra), prefs(UNLIMITED)), lines(...PATCH_ALL, 'D src/old.ts', 'Warning: 1 file skipped'));
  assert.equal(
    render(tool('apply_patch', PATCH_ARGS, extra), prefs({ ...UNLIMITED, markdown: true })),
    lines(...PATCH_MD_ALL, '', '`D src/old.ts`', '', '`Warning: 1 file skipped`'),
  );
  // 多出的文件行属于内容：占额度、受正则控制；状态句不占额度、不受正则控制。
  assert.equal(render(tool('apply_patch', PATCH_ARGS, extra), prefs()), lines(PATCH_HEADER, 'M src/a.ts', '-const x = 1;', '+const x = 2;', '...', 'Warning: 1 file skipped'));
  assert.equal(render(tool('apply_patch', PATCH_ARGS, extra), prefs(HIDDEN)), lines(PATCH_HEADER, 'Warning: 1 file skipped'));
});

test('apply_patch §3.1 stopped midway: the whole host text is the status sentence after the content, in a text block in markdown', () => {
  const stopped = [...PATCH_ALL, STOPPED];
  assert.equal(render(tool('apply_patch', PATCH_ARGS, { text: STOPPED, isError: false }), prefs(UNLIMITED)), lines(...stopped));
  assert.equal(
    render(tool('apply_patch', PATCH_ARGS, { text: STOPPED, isError: false }), prefs({ ...UNLIMITED, markdown: true })),
    lines(...PATCH_MD_ALL, fence('text', ...STOPPED.split('\n'))),
  );
  // 中途停止时整段是状态句：不解析其中的文件行（这里以 A 开头的说明行不会变成文件行）。
  const lookalike = 'Patch stopped after 1 of 2 operations.\nA operation 2 failed';
  assert.equal(render(tool('apply_patch', PATCH_ARGS, { text: lookalike, isError: false }), prefs(UNLIMITED)), lines(...PATCH_ALL, lookalike));
});

test('apply_patch §3.2 merged failure: call header and error text only — no file lines or diff', () => {
  const args = patchArgs('*** Begin Patch\n*** Update File: src/window/display-prefs.ts\n@@\n-x\n+y\n*** End Patch');
  const failed = {
    isError: true,
    error: { name: 'FsError', code: 'FS_PATCH_MISMATCH' },
    text: 'Error: Patch rejected before any change (1 problems):\n- operation 1 (update src/window/display-prefs.ts, patch line 2): cannot patch "src/window/display-prefs.ts": hunk at patch line 8 (oldLines) does not match',
  };
  const body = [
    'FsError: FS_PATCH_MISMATCH',
    'Error: Patch rejected before any change (1 problems):',
    '- operation 1 (update src/window/display-prefs.ts, patch line 2): cannot patch "src/window/display-prefs.ts": hunk at patch line 8 (oldLines) does not match',
  ];
  both(
    tool('apply_patch', args, failed),
    lines('[apply_patch] src/window/display-prefs.ts', '[工具执行失败]', ...body),
    lines('**apply_patch**(`src/window/display-prefs.ts`)', '', '**工具执行失败**', fence('text', ...body)),
  );
  // 过长的行按 toolResultsLineWidth 截断；错误文本占额度；行数 0 只剩标记；正则不匹配只剩调用头。
  assert.equal(
    render(tool('apply_patch', args, failed), prefs({ toolResultsLineWidth: 60 })),
    lines('[apply_patch] src/window/display-prefs.ts', '[工具执行失败]', body[0], body[1], '- operation 1 (update src/window/display-prefs.ts, patch lin...'),
  );
  assert.equal(render(tool('apply_patch', args, failed), prefs({ showToolsResult: { maxResultLines: 0 } })), lines('[apply_patch] src/window/display-prefs.ts', '[工具执行失败]'));
  assert.equal(render(tool('apply_patch', args, failed), prefs(HIDDEN)), '[apply_patch] src/window/display-prefs.ts');
});

test('apply_patch §3.3 not merged: the call bubble carries the callId and the content, the result bubble only file lines and the status sentence', () => {
  both(
    tool('apply_patch', PATCH_ARGS, undefined, { callId: 'c1' }),
    lines('[apply_patch(callId: c1)] src/a.ts, src/b.ts', ...PATCH_ALL.slice(1)),
    lines('**apply_patch(callId: c1)**(`src/a.ts, src/b.ts`)\n', ...PATCH_MD_ALL.slice(1)),
    UNLIMITED,
  );
  both(
    resultBlock('apply_patch', PATCH_OK, { callId: 'c1', argsRaw: PATCH_ARGS }),
    lines('[工具结果] apply_patch(callId: c1)', 'M src/a.ts', 'A src/b.ts'),
    lines('**[工具结果]** apply_patch(callId: c1)', '', '`M src/a.ts`', '', '`A src/b.ts`'),
  );
  // 文件行按 patch 顺序列出，patch 里没有的文件排在后面；其后接状态句。文件行不占额度、不受正则控制、不截断。
  const extra = { text: 'Success. Updated the following files:\nM src/a.ts\nA src/b.ts\nD src/old.ts\nWarning: 1 file skipped', isError: false };
  both(
    resultBlock('apply_patch', extra, { callId: 'c1', argsRaw: PATCH_ARGS }),
    lines('[工具结果] apply_patch(callId: c1)', 'M src/a.ts', 'A src/b.ts', 'D src/old.ts', 'Warning: 1 file skipped'),
    lines('**[工具结果]** apply_patch(callId: c1)', '', '`M src/a.ts`', '', '`A src/b.ts`', '', '`D src/old.ts`', '', '`Warning: 1 file skipped`'),
    { showToolsResult: { maxResultLines: 0, ...HIDDEN.showToolsResult } },
  );
  // 中途停止：先按 patch 顺序列出文件行，后面接状态句（markdown 下多行说明放进一个 text 块）。
  both(
    resultBlock('apply_patch', { text: STOPPED, isError: false }, { callId: 'c1', argsRaw: PATCH_ARGS }),
    lines('[工具结果] apply_patch(callId: c1)', 'M src/a.ts', 'A src/b.ts', STOPPED),
    lines('**[工具结果]** apply_patch(callId: c1)', '', '`M src/a.ts`', '', '`A src/b.ts`', fence('text', ...STOPPED.split('\n'))),
    { showToolsResult: { maxResultLines: 0, ...HIDDEN.showToolsResult } },
  );
  // 结果气泡失败：调用头换成结果头。
  const failed = { isError: true, error: { name: 'FsError', code: 'FS_PATCH_MISMATCH' } };
  both(
    // @ts-expect-error 反例：结果缺 text（结果气泡只剩错误文本）
    resultBlock('apply_patch', failed, { callId: 'c1', argsRaw: PATCH_ARGS }),
    lines('[工具结果] apply_patch(callId: c1)', '[工具执行失败]', 'FsError: FS_PATCH_MISMATCH'),
    lines('**[工具结果]** apply_patch(callId: c1)', '', '**工具执行失败**', fence('text', 'FsError: FS_PATCH_MISMATCH')),
  );
  // 宿主正文为空：只剩文件行；没有文件行也没有正文时只剩结果头。
  assert.equal(render(resultBlock('apply_patch', { text: '', isError: false }, { callId: 'c1', argsRaw: PATCH_ARGS }), prefs()), lines('[工具结果] apply_patch(callId: c1)', 'M src/a.ts', 'A src/b.ts'));
});

test('apply_patch §3.4 a patch without any file header sends the call and the result to the generic rendering', () => {
  const args = patchArgs('*** Begin Patch\n*** End Patch');
  const result = { text: 'Nothing to do\nline 2\nline 3\nline 4', isError: false };
  const generic = '{"input":"*** Begin Patch\\n*** End Patch"}';
  assert.equal(render(tool('apply_patch', args, undefined), prefs()), `[apply_patch] (${generic})`);
  assert.equal(render(tool('apply_patch', args, undefined, { callId: 'c1' }), prefs()), `[apply_patch(callId: c1)] (${generic})`);
  assert.equal(render(tool('apply_patch', '{"input":5}', undefined), prefs({ markdown: true })), '**apply_patch**(`{"input":5}`)');
  // 结果原样显示：受正则、行数和宽度限制，markdown 下放在 text 代码块。
  assert.equal(render(tool('apply_patch', args, result), prefs()), lines(`[apply_patch] (${generic})`, 'Nothing to do', 'line 2', 'line 3', '...'));
  assert.equal(render(tool('apply_patch', args, result), prefs(HIDDEN)), `[apply_patch] (${generic})`);
  assert.equal(render(tool('apply_patch', args, result), prefs({ ...UNLIMITED, markdown: true })), lines('**apply_patch**(`' + generic + '`)', fence('text', 'Nothing to do', 'line 2', 'line 3', 'line 4')));
  // 结果没并入时的结果气泡同样受限（截断的 `...` 在代码块内）。
  const bubble = resultBlock('apply_patch', result, { callId: 'c1', argsRaw: args });
  assert.equal(render(bubble, prefs()), lines('[工具结果] apply_patch(callId: c1)', 'Nothing to do', 'line 2', 'line 3', '...'));
  assert.equal(render(bubble, prefs({ markdown: true })), lines('**[工具结果]** apply_patch(callId: c1)', fence('text', 'Nothing to do', 'line 2', 'line 3', '...')));
  assert.equal(render(bubble, prefs(HIDDEN)), '[工具结果] apply_patch(callId: c1)');
  // 失败结果沿用通用规则的错误文本。
  assert.equal(render(tool('apply_patch', args, { isError: true, error: { name: 'E', code: 'X' }, text: 'boom' }), prefs()), lines(`[apply_patch] (${generic})`, '[工具执行失败]', 'E: X'));
});

test('apply_patch §4 budget: file lines and diff lines share the line budget first come first served', () => {
  const block = tool('apply_patch', PATCH_ARGS, PATCH_OK);
  // 5 行（或 -1）全部显示。
  assert.equal(render(block, prefs({ showToolsResult: { maxResultLines: 5 } })), lines(...PATCH_ALL));
  // 3 行：第一个文件完整，第二个文件被截掉，末尾加 `...`。
  assert.equal(render(block, prefs()), lines(PATCH_HEADER, 'M src/a.ts', '-const x = 1;', '+const x = 2;', '...'));
  // 1 行：只显示第一个文件行。
  assert.equal(render(block, prefs({ showToolsResult: { maxResultLines: 1 } })), lines(PATCH_HEADER, 'M src/a.ts', '...'));
  // 0 行、正则不匹配：只有调用头。
  assert.equal(render(block, prefs({ showToolsResult: { maxResultLines: 0 } })), PATCH_HEADER);
  assert.equal(render(block, prefs(HIDDEN)), PATCH_HEADER);
  assert.equal(render(block, prefs({ showTools: { pattern: /^bash$/ } })), '');
  // 宽度：文件行和 diff 行按 toolResultsLineWidth（状态字母、前缀、行首空格都计入）。
  const long = patchArgs(`*** Update File: ${'a'.repeat(20)}.ts\n@@\n context\n-${'x'.repeat(20)}`);
  assert.equal(render(tool('apply_patch', long, undefined), prefs({ toolResultsLineWidth: 10, ...UNLIMITED })), lines(`[apply_patch] ${'a'.repeat(20)}.ts`, `M ${'a'.repeat(8)}...`, ' context', `-${'x'.repeat(9)}...`));
});

test('apply_patch §4 truncation in markdown: `...` inside the block, alone at a segment boundary, never an empty block', () => {
  const block = tool('apply_patch', PATCH_ARGS, PATCH_OK);
  const md = (maxResultLines: number) => render(block, prefs({ markdown: true, showToolsResult: { maxResultLines } }));
  // 截在第一个文件内部：`...` 是该代码块的最后一行。
  assert.equal(md(2), lines(PATCH_MD_HEADER, '`M src/a.ts`', fence('diff', '-const x = 1;', '...')));
  // 恰好截在整个文件之后：`...` 单独成行（普通文本行）。
  assert.equal(md(3), lines(PATCH_MD_HEADER, '`M src/a.ts`', fence('diff', '-const x = 1;', '+const x = 2;'), '', '...'));
  // 恰好截在文件行之后、该文件的 diff 行一行都没进额度：文件行、空行、`...`，不生成空块。
  assert.equal(md(1), lines(PATCH_MD_HEADER, '`M src/a.ts`', '', '...'));
  // 紧跟的文件本身没有 diff 行（删除的文件）：文件行进了额度就显示，否则不显示；不生成只含 `...` 的块。
  const withDelete = patchArgs('*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** Delete File: b.ts\n*** Delete File: c.ts\n*** End Patch');
  const del = (maxResultLines: number) => render(tool('apply_patch', withDelete, undefined), prefs({ markdown: true, showToolsResult: { maxResultLines } }));
  assert.equal(del(-1), lines('**apply_patch**(`a.ts, b.ts, c.ts`)\n', '`M a.ts`', fence('diff', '-x', '+y'), '', '`D b.ts`', '', '`D c.ts`'));
  // 4 行 = 文件行 + 2 行 diff + D b.ts；c.ts 被截掉：`...` 单独成行。
  assert.equal(del(4), lines('**apply_patch**(`a.ts, b.ts, c.ts`)\n', '`M a.ts`', fence('diff', '-x', '+y'), '', '`D b.ts`', '', '...'));
  // 3 行 = 第一个文件结束：`...` 单独成行，不为 b.ts 生成空块。
  assert.equal(del(3), lines('**apply_patch**(`a.ts, b.ts, c.ts`)\n', '`M a.ts`', fence('diff', '-x', '+y'), '', '...'));
  // plain 下对应的形状。
  assert.equal(render(tool('apply_patch', withDelete, undefined), prefs({ showToolsResult: { maxResultLines: 4 } })), lines('[apply_patch] a.ts, b.ts, c.ts', 'M a.ts', '-x', '+y', 'D b.ts', '...'));
});

test('apply_patch §2 `*** Move to:` is not shown and the file line keeps the original path; the host line for the new path is an extra file line', () => {
  const args = patchArgs('*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-x\n+y\n*** End Patch\n');
  const moved = { text: 'Success. Updated the following files:\nM src/b.ts', isError: false };
  // 并入：多出的文件行属于内容，在末尾只显示文件行。
  assert.equal(render(tool('apply_patch', args, moved), prefs(UNLIMITED)), lines('[apply_patch] src/a.ts', 'M src/a.ts', '-x', '+y', 'M src/b.ts'));
  assert.equal(render(tool('apply_patch', args, moved), prefs({ ...UNLIMITED, markdown: true })), lines('**apply_patch**(`src/a.ts`)\n', '`M src/a.ts`', fence('diff', '-x', '+y'), '', '`M src/b.ts`'));
  // 没并入结果：内容只来自 patch（Move to 行不显示，也没有多出的文件行）。
  assert.equal(render(tool('apply_patch', args, undefined), prefs(UNLIMITED)), lines('[apply_patch] src/a.ts', 'M src/a.ts', '-x', '+y'));
  // 结果气泡：文件行 = patch 顺序 + 多出的排后。
  assert.equal(render(resultBlock('apply_patch', moved, { callId: 'c1', argsRaw: args }), prefs()), lines('[工具结果] apply_patch(callId: c1)', 'M src/a.ts', 'M src/b.ts'));
});

test('apply_patch §2 content: status letters come from the file headers; `***`/`@@` lines are dropped; blank lines and leading spaces stay', () => {
  const input = [
    '*** Begin Patch',
    '*** Add File: new.ts',
    '+a',
    '',
    '+b',
    '*** Update File: mid.ts',
    '@@ class A {',
    '   context',
    '-old',
    '+new',
    '',
    '*** Delete File: gone.ts',
    '-last',
    '*** End Patch',
    '',
  ].join('\n');
  const expected = ['[apply_patch] new.ts, mid.ts, gone.ts', 'A new.ts', '+a', '', '+b', 'M mid.ts', '   context', '-old', '+new', '', 'D gone.ts', '-last'];
  assert.equal(render(tool('apply_patch', patchArgs(input), undefined), prefs(UNLIMITED)), lines(...expected));
  assert.equal(
    render(tool('apply_patch', patchArgs(input), undefined), prefs({ ...UNLIMITED, markdown: true })),
    lines(
      '**apply_patch**(`new.ts, mid.ts, gone.ts`)\n',
      '`A new.ts`', fence('diff', '+a', '', '+b'),
      '', '`M mid.ts`', fence('diff', '   context', '-old', '+new'),
      '', '`D gone.ts`', fence('diff', '-last'),
    ),
  );
  // 文件末尾的空行占额度，但代码块不保留块尾空行（上面 mid.ts 的最后一行是空行）。
  // 空行占额度；文件头之前、`*** End Patch` 之后的行不显示。
  assert.equal(render(tool('apply_patch', patchArgs('+orphan\n*** Add File: new.ts\n+a\n\n+b\n*** End Patch\n+after'), undefined), prefs({ showToolsResult: { maxResultLines: 3 } })), lines('[apply_patch] new.ts', 'A new.ts', '+a', '', '...'));
  // 没有文件头的行（路径为空的文件头也是 `***` 行）不算文件：退回通用渲染。
  assert.ok(render(tool('apply_patch', patchArgs('*** Update File: \n+x'), undefined), prefs()).startsWith('[apply_patch] ({"input":'));
});

test('apply_patch §2 header: up to three paths in one inline-code field, each truncated by argsLineWidth; more shows the file count', () => {
  const path = `src/${'a'.repeat(20)}.ts`;
  const three = patchArgs(`*** Add File: ${path}\n*** Add File: ${path}\n*** Add File: b.ts\n`);
  const shown = `src/${'a'.repeat(6)}...`;
  assert.equal(render(tool('apply_patch', three, undefined), prefs({ argsLineWidth: 10 })), lines(`[apply_patch] ${shown}, ${shown}, b.ts`, `A ${path}`, `A ${path}`, 'A b.ts'));
  assert.equal(
    render(tool('apply_patch', three, undefined), prefs({ argsLineWidth: 10, markdown: true, ...UNLIMITED })),
    lines(`**apply_patch**(\`${shown}, ${shown}, b.ts\`)\n`, `\`A ${path}\``, '', `\`A ${path}\``, '', '`A b.ts`'),
  );
  // 超过 3 个：`N 个文件`，普通文本、不截断；内容仍按文件逐段显示。
  const four = patchArgs('*** Add File: a.ts\n*** Delete File: b.ts\n*** Update File: c.ts\n*** Update File: d.ts\n@@\n+x\n*** End Patch');
  assert.equal(render(tool('apply_patch', four, undefined), prefs(UNLIMITED)), lines('[apply_patch] 4 个文件', 'A a.ts', 'D b.ts', 'M c.ts', 'M d.ts', '+x'));
  assert.equal(render(tool('apply_patch', four, undefined), prefs({ ...UNLIMITED, markdown: true })), lines('**apply_patch**(4 个文件)\n', '`A a.ts`', '', '`D b.ts`', '', '`M c.ts`', '', '`M d.ts`', fence('diff', '+x')));
  // CRLF 输入按 LF 处理。
  assert.equal(render(tool('apply_patch', patchArgs(PATCH.replace(/\n/gu, '\r\n')), undefined), prefs(UNLIMITED)), lines(...PATCH_ALL));
});

test('apply_patch §3.6 unexpected call: plain shape in both modes, immune to the regexes, limited by the line count', () => {
  const text = lines(`${UNEXPECTED_CALL_TAG} apply_patch(callId: c9) src/a.ts, src/b.ts`, 'M src/a.ts', '-const x = 1;', '+const x = 2;', '...');
  assert.equal(render(unexpectedCall('apply_patch', PATCH_ARGS), prefs()), text);
  assert.equal(render(unexpectedCall('apply_patch', PATCH_ARGS), prefs({ ...HIDDEN, markdown: true, showTools: { pattern: /^bash$/ } })), text);
  assert.equal(render(unexpectedCall('apply_patch', PATCH_ARGS), prefs({ showToolsResult: { maxResultLines: 0 } })), `${UNEXPECTED_CALL_TAG} apply_patch(callId: c9) src/a.ts, src/b.ts`);
  assert.equal(
    render(unexpectedCall('apply_patch', PATCH_ARGS), prefs({ ...UNLIMITED, markdown: true })),
    lines(`${UNEXPECTED_CALL_TAG} apply_patch(callId: c9) src/a.ts, src/b.ts`, ...PATCH_ALL.slice(1)),
  );
  // 触发退回通用渲染的调用：参数部分按通用渲染处理。
  assert.equal(render(unexpectedCall('apply_patch', '{"input":5}'), prefs({ markdown: true })), `${UNEXPECTED_CALL_TAG} apply_patch(callId: c9) ({"input":5})`);
});
