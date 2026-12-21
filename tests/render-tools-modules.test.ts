// 工具渲染模块化（docs/impl/tool-renderers.md）：分发表、legacy 原样搬迁的 golden、调用登记的
// argsRaw 透传、未结束工具调用的两条补充、非预期调用不受正则影响、内容型工具适配器。
// 分发表登记 17 个模块：8 个 legacy（pwsh 与 bash 共用命令类模块）+ 8 个内容型工具（write / edit /
// apply_patch / todo_write 由阶段二A 用视图重写；subagent / send_message / create_goal / update_goal 由阶段二B 新增）。

import test from 'node:test';
import assert from 'node:assert/strict';

import { renderText as render } from './render-helpers.js';
import { TOOL_MODULES, CONTENT_TOOLS } from '../dist/src/output/tools/index.js';
import { defineContentTool } from '../dist/src/output/tools/content.js';
import type { ResultBlock, ToolBlock, ToolResult, UnexpectedBlock } from '../src/output/blocks.js';
import type { RenderPrefs } from '../src/output/render.js';
import { createMachineHarness, type MachineHarness } from './helpers/acceptance-machine.js';
import {
  assistantMessage, stepEnd, stepStart, toolCall, toolResult, turnStart,
} from './helpers/acceptance-events.js';
import { assertBodyContains, assertFooter, assertNoFooter, assertSendTexts, bodyOf } from './helpers/acceptance-asserts.js';
import {
  SECTION_SEPARATOR, UNEXPECTED_CALL_TAG, UNEXPECTED_RESULT_TAG, UNFINISHED_CALL_TAG,
} from './helpers/golden-texts.js';

// 块字面量/工厂只带 render 读取的字段（B/C 缺 id/metrics/timer/done，由 machine 填充、render 不读），
// 按 `as unknown as XBlock` 收窄；非预期工具事件块（unexpected）本就无 id/metrics，直接满足 UnexpectedBlock。

const SEP = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎';

const DEFAULT_PREFS = {
  showTools: { pattern: /.*/, maxArgLines: 1 },
  showToolsResult: { pattern: /.*/, maxResultLines: 20 },
  showThinking: { enabled: true, maxLines: 20 },
  showCompactSummary: { maxLines: 3 },
  showSubagentResult: true,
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

/** 假 B 块：缺 id/metrics/timer/done（render 不读）；result 省略 = 没并入结果的调用。 */
function tool(name: string, argsRaw: string, result?: ToolResult): ToolBlock {
  return { kind: 'tool', name, argsRaw, result } as unknown as ToolBlock;
}

/** 假 C 块：缺 id/metrics（render 不读）；extra 补 callId/argsRaw。 */
function resultBlock(name: string, result: ToolResult, extra: Partial<ResultBlock> = {}): ResultBlock {
  return { kind: 'result', name, result, ...extra } as unknown as ResultBlock;
}

// ---------------------------------------------------------------- 分发表

test('dispatch table: 17 modules registered, 8 content tools listed, every module has call/section', () => {
  assert.deepEqual(Object.keys(TOOL_MODULES).sort(), [
    'apply_patch', 'bash', 'create_goal', 'edit', 'glob', 'grep', 'job_kill', 'job_list', 'job_output',
    'present', 'pwsh', 'read', 'send_message', 'subagent', 'todo_write', 'update_goal', 'write',
  ]);
  assert.deepEqual([...CONTENT_TOOLS].sort(), [
    'apply_patch', 'create_goal', 'edit', 'send_message', 'subagent', 'todo_write', 'update_goal', 'write',
  ]);
  for (const [name, module] of Object.entries(TOOL_MODULES)) {
    assert.equal(typeof module.call, 'function', `${name}.call`);
    assert.equal(typeof module.section, 'function', `${name}.section`);
  }
  // 未登记的工具走通用渲染。
  assert.equal(render(tool('foo', '{"x":1}', undefined), prefs()), '[foo] ({"x":1})');
  // 工具名是原型上的键（constructor / toString / __proto__）时同样按未登记处理，不会命中原型上的函数。
  assert.equal(render(tool('constructor', '{"x":1}', undefined), prefs()), '[constructor] ({"x":1})');
  assert.equal(render(tool('toString', '{"x":1}', { text: 'out', isError: false }), prefs()), '[toString] ({"x":1})\nout');
  assert.equal(render(tool('__proto__', '{"x":1}', { text: 'out', isError: false }), prefs()), '[__proto__] ({"x":1})\nout');
  assert.equal(render(resultBlock('valueOf', { text: 'out', isError: false }, { callId: 'c1' }), prefs()), '[工具结果] valueOf(callId: c1)\nout');
});

// ---------------------------------------------------------------- legacy 原样搬迁后的 golden（与搬迁前一致）

const READ_ENVELOPE = '<path>/a.txt</path>\n<type>file</type>\n<content>\n1: hi\n</content>';
const WRITE_ENVELOPE = '<path>/w.txt</path>\n<type>file</type>\n<content>\nUpdated file\n</content>';

test('legacy golden: bash call/result shapes are unchanged', () => {
  assert.equal(render(tool('bash', '{"command":"echo a\\necho b"}', { text: 'a\nb', isError: false }), prefs()), '[bash] (echo a\n...)\na\nb');
  assert.equal(render(tool('bash', '{"command":""}', undefined), prefs()), '[bash] ()');
  assert.equal(render(tool('bash', '{oops', { text: 'ok', isError: false }), prefs()), '[bash] ({oops)\nok');
  assert.equal(
    render(tool('bash', '{"command":"c"}', { text: 's1\ns2\ns3\n[stderr]\ne1\ne2\ne3', isError: false }), prefs({ showToolsResult: { maxResultLines: 3 } })),
    '[bash] (c)\ns1\ns2\n...\n[stderr]\ne1\ne2\n...',
  );
  assert.equal(
    render(tool('bash', '{"command":"c"}', { text: 'out\n[stderr]\nerr\n[exit code: 1]', isError: false }), prefs({ markdown: true })),
    '**bash**(`c`)\n\n````text\nout\n[stderr]\nerr\n````\n\n`[exit code: 1]`',
  );
});

test('golden: pwsh shares the bash shapes under its own name (DSH renders both with the same markers)', () => {
  // 调用头只显示 command；description 等其它参数不进调用头。
  assert.equal(render(tool('pwsh', '{"description":"List files","command":"Get-ChildItem"}', { text: 'a.txt\nb.txt', isError: false }), prefs()), '[pwsh] (Get-ChildItem)\na.txt\nb.txt');
  assert.equal(render(tool('pwsh', '{"description":"d","command":""}', undefined), prefs()), '[pwsh] ()');
  // 实测的宿主文本形状：stdout / [stderr] / stderr / [exit code: N]；exit 0 不发标记。
  assert.equal(
    render(tool('pwsh', '{"description":"d","command":"$x"}', { text: 'out-1\nout-2\n[stderr]\nerr-1\nerr-2\n[exit code: 3]', isError: false }), prefs()),
    '[pwsh] ($x)\nout-1\nout-2\n[stderr]\nerr-1\nerr-2\n[exit code: 3]',
  );
  assert.equal(
    render(tool('pwsh', '{"description":"d","command":"exit 1"}', { text: '(no output)\n[exit code: 1]', isError: false }), prefs()),
    '[pwsh] (exit 1)\n(no output)\n[exit code: 1]',
  );
  // 两路配额与 bash 同规则：B=3 → 每路 ceil(3/2)=2。
  assert.equal(
    render(tool('pwsh', '{"description":"d","command":"c"}', { text: 's1\ns2\ns3\n[stderr]\ne1\ne2\ne3', isError: false }), prefs({ showToolsResult: { maxResultLines: 3 } })),
    '[pwsh] (c)\ns1\ns2\n...\n[stderr]\ne1\ne2\n...',
  );
  // markdown：多行命令（行数不限）的 fence 语言是 powershell；状态行在 fence 外加反引号。
  assert.equal(
    render(tool('pwsh', '{"description":"d","command":"Write-Output a\\nWrite-Output b"}', { text: 'a\nb\n[exit code: 1]', isError: false }), prefs({ markdown: true, showTools: { maxArgLines: -1 } })),
    '**pwsh**\n\n````powershell\nWrite-Output a\nWrite-Output b\n````\n\n````text\na\nb\n````\n\n`[exit code: 1]`',
  );
});

test('legacy golden: read path sources and envelope content are unchanged', () => {
  assert.equal(render(tool('read', '{"file_path":"b.txt"}', { text: READ_ENVELOPE, isError: false, meta: { path: '/a.txt' } }), prefs()), '[read] /a.txt\n1: hi');
  assert.equal(render(tool('read', '{"file_path":"b.txt"}', { text: READ_ENVELOPE, isError: false }), prefs()), '[read] /a.txt\n1: hi');
  assert.equal(render(tool('read', '{}', { text: 'raw text', isError: false }), prefs()), '[read] ({})\nraw text');
  assert.equal(render(tool('read', '{"file_path":"/a"}', { text: '', isError: false }), prefs({ markdown: true })), '**read**(`/a`)\n\n````text\n(no output)\n````');
});

test('content golden: write/edit merged success = header + diff lines + confirmation; a write C holds only the confirmation', () => {
  assert.equal(render(tool('write', '{"file_path":"/w"}', { text: WRITE_ENVELOPE, isError: false, meta: { path: '/w', diffs: [{ path: '/w', oldText: 'old', newText: 'new' }] } }), prefs()), '[write] /w\n-old\n+new\nUpdated file');
  assert.equal(
    render(tool('edit', '{"file_path":"/e"}', { text: 'updated', isError: false, meta: { diffs: [{ path: '/e', oldText: 'a\nb', newText: 'c' }] } }), prefs({ showToolsResult: { maxResultLines: 2 } })),
    '[edit] /e\n-a\n-b\n...\nupdated',
  );
  assert.equal(
    render(resultBlock('write', { text: WRITE_ENVELOPE, isError: false, meta: { diffs: [{ path: '/w', oldText: 'old', newText: 'new' }] } }), prefs({ markdown: true })),
    '**[工具结果]** write\n\n`Updated file`',
  );
});

test('legacy golden: glob/grep/present/job modules render exactly as before', () => {
  assert.equal(render(tool('glob', '{"pattern":"**/*.ts","path":"src"}', { text: 'x', isError: false, meta: { shape: 'paths', paths: ['src/a.ts', 'src/b.ts'], truncated: false, total: 2 } }), prefs()), '[glob] **/*.ts in src\nsrc/a.ts\nsrc/b.ts');
  assert.equal(render(tool('glob', '{"pattern":"**/*.ts"}', { text: 'No files found', isError: false }), prefs()), '[glob] **/*.ts\nNo files found');
  assert.equal(
    render(tool('grep', '{"pattern":"TODO","path":"src","include":"*.ts"}', { text: 'x', isError: false, meta: { shape: 'matches', files: [{ path: 'src/a.ts', matches: [{ lineNumber: 12, line: 'TODO x' }] }], truncated: false, total: 1 } }), prefs()),
    '[grep] TODO in src (*.ts)\nsrc/a.ts\n12: TODO x',
  );
  assert.equal(
    render(tool('present', '{"files":[{"path":"a.pdf","description":"报告"}]}', { text: 'Presented /tmp/a.pdf', isError: false }), prefs({ markdown: true })),
    '**present**(1 个文件)\n\n````text\n/tmp/a.pdf — 报告\n````',
  );
  assert.equal(render(tool('job_output', '{"job_id":"job-1","wait":true}', { text: 'line1\nline2\nline3\n[status: completed]', isError: false }), prefs({ showToolsResult: { maxResultLines: 2 } })), '[job_output] job-1 (wait)\nline1\nline2\n...\n[status: completed]');
  assert.equal(render(tool('job_kill', '{"job_id":"job-1"}', { text: 'job job-1 had already finished [status: completed]', isError: false }), prefs()), '[job_kill] job-1\njob job-1 had already finished [status: completed]');
  assert.equal(render(tool('job_list', '{}', { text: '(no background jobs)', isError: false }), prefs()), '[job_list]\n(no background jobs)');
  assert.equal(render(resultBlock('present', { text: 'Presented /tmp/a.pdf', isError: false }, { callId: 'c-9' }), prefs()), '[工具结果] present(callId: c-9)\n/tmp/a.pdf');
});

// ---------------------------------------------------------------- 内容型管道（确认句不受正则控制；非预期调用的内容行）

test('content pipeline: the confirmation ignores the result regex; a C left with no body is still emitted as its header', () => {
  // 内容型工具不因 /show-tools-result 正则不匹配而整体隐藏；write / todo_write 的确认句不受正则控制，照常保留。
  const p = prefs({ showToolsResult: { pattern: /^never$/ } });
  assert.equal(render(resultBlock('write', { text: 'Created file', isError: false }, { callId: 'c-1' }), p), '[工具结果] write(callId: c-1)\nCreated file');
  assert.equal(render(resultBlock('todo_write', { text: 'Updated todo list: 1 pending.', isError: false }, { callId: 'c-1', argsRaw: '{"todos":[]}' }), p), '[工具结果] todo_write(callId: c-1)\nUpdated todo list: 1 pending.');
  // 退回通用渲染的正文受正则控制：结果气泡只剩头也发出。
  assert.equal(render(resultBlock('todo_write', { text: 'Updated todo list: 1 pending.', isError: false }, { callId: 'c-1', argsRaw: '{"todos":"x"}' }), p), '[工具结果] todo_write(callId: c-1)');
  // 其它工具的 C 规则不变：正则不匹配时整体隐藏。
  assert.equal(render(resultBlock('bash', { text: 'out', isError: false }), p), '');
  // subagent 的确认句不受正则控制：结果气泡只剩头也发出，确认句照常保留。
  assert.equal(render(resultBlock('subagent', { text: 'started subagent a', isError: false }), p), '[工具结果] subagent\nstarted subagent a');
});

test('unexpected call: the content body ignores the /show-tools-result regex but keeps its line count', () => {
  const patch = JSON.stringify({ input: '*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: src/c.ts\n+created' });
  const unexpected: UnexpectedBlock = { kind: 'unexpected', variant: 'call', callId: 'c-7', name: 'apply_patch', argsRaw: patch };
  assert.equal(
    render(unexpected, prefs({ showToolsResult: { pattern: /^never$/, maxResultLines: 3 } })),
    '[WARNING：非预期工具调用] apply_patch(callId: c-7) src/a.ts, src/c.ts\nM src/a.ts\n-x\n+y\n...',
  );
  assert.equal(
    render(unexpected, prefs({ showToolsResult: { pattern: /^never$/, maxResultLines: 2 } })),
    '[WARNING：非预期工具调用] apply_patch(callId: c-7) src/a.ts, src/c.ts\nM src/a.ts\n-x\n...',
  );
  // 行数为 0 时不显示内容；markdown 下按 plain。
  assert.equal(render(unexpected, prefs({ showToolsResult: { maxResultLines: 0 } })), `${UNEXPECTED_CALL_TAG} apply_patch(callId: c-7) src/a.ts, src/c.ts`);
  assert.equal(render(unexpected, prefs({ showToolsResult: { maxResultLines: -1 }, markdown: true })), `${UNEXPECTED_CALL_TAG} apply_patch(callId: c-7) src/a.ts, src/c.ts\nM src/a.ts\n-x\n+y\nA src/c.ts\n+created`);
});

// ---------------------------------------------------------------- 调用登记带参数（三个登记点 → 结果气泡）

const PRESENT_ARGS = JSON.stringify({ files: [{ path: 'a.pdf', description: '报告' }] });
const PRESENTED = 'Presented /tmp/a.pdf';
/** patch 里 src/b.ts 在前、src/a.ts 在后。 */
const PATCH_ORDER_ARGS = JSON.stringify({
  input: '*** Begin Patch\n*** Add File: src/b.ts\n+two\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch',
});
/** 宿主结果的文件行顺序与 patch 相反。 */
const PATCH_ORDERED = 'Success. Updated the following files:\nM src/a.ts\nA src/b.ts';

function prepareTurn(h: MachineHarness, { turn = 1, step = 1, time = 1000 }: { turn?: number; step?: number; time?: number } = {}) {
  h.emit(turnStart(turn, time));
  h.emit(stepStart(turn, step, time));
}

test('argsRaw reaches C from an absorbed assistant segment and from a standalone B (a content tool: apply_patch file lines follow the patch order)', async () => {
  // A 段：调用段并入 A，结果之后到达时按 C 输出。
  const h = createMachineHarness({ agentStatus: 'running' });
  prepareTurn(h);
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'hi', time: 1000 }));
  h.emit(toolCall({ callId: 'c1', name: 'apply_patch', args: PATCH_ORDER_ARGS, time: 1100 }));
  await h.advance(500); // A 定稿：调用段没有结果，标 callId
  assertBodyContains(h.texts()[0], ['hi', SECTION_SEPARATOR, '[apply_patch(callId: c1)] src/b.ts, src/a.ts']);
  assert.equal(h.texts().length, 1);

  h.emit(toolResult({ callId: 'c1', text: PATCH_ORDERED, time: 2000 }));
  await h.settle();
  assert.equal(h.texts().length, 2);
  // 内容型工具的结果气泡用登记的 argsRaw：文件行按 patch 顺序（src/b.ts 在前），不是宿主结果的顺序。
  assert.equal(bodyOf(h.texts()[1]), '[工具结果] apply_patch(callId: c1)\nA src/b.ts\nM src/a.ts');
  assertFooter(h.texts()[1], { status: 'running' });

  // 独立 B：窗口到期先发调用头，结果到达后按 C 输出。
  const standalone = createMachineHarness({ agentStatus: 'running' });
  prepareTurn(standalone);
  standalone.emit(toolCall({ callId: 'c1', name: 'apply_patch', args: PATCH_ORDER_ARGS, time: 1100 }));
  await standalone.advance(500);
  assert.equal(standalone.texts().length, 1);
  assertBodyContains(standalone.texts()[0], ['[apply_patch(callId: c1)] src/b.ts, src/a.ts']);
  standalone.emit(toolResult({ callId: 'c1', text: PATCH_ORDERED, time: 2000 }));
  await standalone.settle();
  assert.equal(bodyOf(standalone.texts()[1]), '[工具结果] apply_patch(callId: c1)\nA src/b.ts\nM src/a.ts');
});

test('an unexpected call registers argsRaw too: the late result of a content tool uses it', async () => {
  const late = createMachineHarness({ agentStatus: 'running' });
  prepareTurn(late);
  late.emit(stepEnd(1, 1, 1000));
  await late.settle();
  late.emit(toolCall({ callId: 'c2', name: 'apply_patch', args: PATCH_ORDER_ARGS, time: 1100 }));
  late.emit(toolResult({ callId: 'c2', text: PATCH_ORDERED, time: 1200 }));
  await late.settle();
  assertSendTexts(late.texts(), [
    `${UNEXPECTED_CALL_TAG} apply_patch(callId: c2) src/b.ts, src/a.ts\nA src/b.ts\n+two\nM src/a.ts\n-x\n+y`,
    `${UNEXPECTED_RESULT_TAG} apply_patch(callId: c2)\nA src/b.ts\nM src/a.ts`,
  ]);
});

test('other tools keep their C rule: the registered argsRaw never reaches the present result bubble', async () => {
  // 独立 B：窗口到期先发调用头，结果到达后按 C 输出。
  const h = createMachineHarness({ agentStatus: 'running' });
  prepareTurn(h);
  h.emit(toolCall({ callId: 'c1', name: 'present', args: PRESENT_ARGS, time: 1100 }));
  await h.advance(500);
  assert.equal(h.texts().length, 1);
  assertBodyContains(h.texts()[0], ['[present(callId: c1)] 1 个文件']);
  h.emit(toolResult({ callId: 'c1', text: PRESENTED, time: 2000 }));
  await h.settle();
  // 结果气泡只有结果：只显示结果里的路径，不带声明里的 description（present.md §3.3）。
  assert.equal(bodyOf(h.texts()[1]), '[工具结果] present(callId: c1)\n/tmp/a.pdf');

  // 非预期结果同理：只显示结果里的路径。
  const late = createMachineHarness({ agentStatus: 'running' });
  prepareTurn(late);
  late.emit(stepEnd(1, 1, 1000));
  await late.settle();
  late.emit(toolCall({ callId: 'c2', name: 'present', args: PRESENT_ARGS, time: 1100 }));
  late.emit(toolResult({ callId: 'c2', text: PRESENTED, time: 1200 }));
  await late.settle();
  assertSendTexts(late.texts(), [
    `${UNEXPECTED_CALL_TAG} present(callId: c2) 1 个文件`,
    `${UNEXPECTED_RESULT_TAG} present(callId: c2)\n/tmp/a.pdf`,
  ]);

  // 空结果：不列出声明里的路径，显示 (no output)；声明的文件多于结果里的路径时也不补齐。
  const registered = { callId: 'c1', argsRaw: PRESENT_ARGS };
  assert.equal(render(resultBlock('present', { text: '', isError: false }, registered), prefs()), '[工具结果] present(callId: c1)\n(no output)');
  const twoFiles = { callId: 'c1', argsRaw: JSON.stringify({ files: [{ path: 'a.pdf', description: '报告' }, { path: 'b.xlsx' }] }) };
  assert.equal(render(resultBlock('present', { text: PRESENTED, isError: false }, twoFiles), prefs()), '[工具结果] present(callId: c1)\n/tmp/a.pdf');
});

// ---------------------------------------------------------------- 未结束工具调用的两条补充

test('unfinished call ①: a call block already sent gets one realtime warning at step/end, with no footer', async () => {
  const h = createMachineHarness({ agentStatus: 'running', toolSettleDelayMs: 0 });
  prepareTurn(h);
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"sleep 9"}', time: 1000 }));
  await h.settle();
  assert.equal(h.texts().length, 1); // 调用头已随 B 发出
  assertBodyContains(h.texts()[0], ['[bash(callId: c1)] (sleep 9)']);

  h.emit(stepEnd(1, 1, 1500));
  await h.settle();
  assert.equal(h.texts().length, 2);
  assert.equal(h.texts()[1], `${UNFINISHED_CALL_TAG} bash(callId: c1)`);
  assertNoFooter(h.texts()[1]);

  // 只提示一次：之后的 step/end 不再重复。
  h.emit(stepStart(1, 2, 1600));
  h.emit(stepEnd(1, 2, 1700));
  await h.settle();
  assert.equal(h.texts().length, 2);
  // 登记记录保留：迟到的结果仍带工具名。
  h.emit(toolResult({ turn: 1, step: 1, callId: 'c1', text: 'late', time: 1800 }));
  await h.settle();
  assert.equal(h.texts()[2], `${UNEXPECTED_RESULT_TAG} bash(callId: c1)\nlate`);
});

test('unfinished call ①: a resultless segment of an already sent A gets the realtime warning too', async () => {
  const h = createMachineHarness({ agentStatus: 'running' });
  prepareTurn(h);
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'hi', time: 1000 }));
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"sleep 9"}', time: 1100 }));
  await h.advance(500); // A 定稿发出，调用段没有结果
  assert.equal(h.texts().length, 1);
  assertBodyContains(h.texts()[0], ['[bash(callId: c1)] (sleep 9)']);

  h.emit(stepEnd(1, 1, 2000));
  await h.settle();
  assert.equal(h.texts().length, 2);
  assert.equal(h.texts()[1], `${UNFINISHED_CALL_TAG} bash(callId: c1)`);
});

test('unfinished call ②: a call segment merged into an unsent A is replaced by the warning line', async () => {
  const h = createMachineHarness({ agentStatus: 'running' });
  prepareTurn(h);
  h.emit(assistantMessage({ turn: 1, step: 1, text: 'hi', time: 1000 }));
  h.emit(toolCall({ callId: 'c1', name: 'bash', args: '{"command":"sleep 9"}', time: 1100 }));
  h.emit(stepEnd(1, 1, 1200));
  assert.equal(h.texts().length, 0); // A 仍在窗口里，不另起实时警告
  await h.advance(500);
  assert.equal(h.texts().length, 1);
  assertBodyContains(h.texts()[0], ['hi', SECTION_SEPARATOR, `${UNFINISHED_CALL_TAG} bash(callId: c1)`]);
  assert.equal(h.texts()[0].includes('[bash(callId: c1)]'), false);
  assert.equal(h.texts()[0].includes('sleep 9'), false);
  assertFooter(h.texts()[0], { status: 'running' });
});

// ---------------------------------------------------------------- 内容型工具适配器（假工具）

/** 假内容型工具：name（code）、desc（truncate）用 ` · ` 连接；内容为 args.lines；并入成功时 resultText = `done <name>`。 */
const fake = defineContentTool('fake', {
  view(argsRaw, result) {
    const args = JSON.parse(argsRaw || '{}');
    if (args.broken) return undefined;
    return {
      header: { fields: [{ text: args.name ?? '', code: true }, { text: args.desc ?? '', truncate: true }], sep: ' · ' },
      content: args.lines === undefined ? undefined : [{ lines: args.lines, lang: 'text' }],
      resultText: result === undefined ? undefined : `done ${args.name ?? ''}`,
    };
  },
});

const ok = (text = 'ok'): ToolResult => ({ text, isError: false });
const failed = { text: 'boom', isError: true, error: { name: 'E', code: 'X' } };

test('adapter header: fields honor code/truncate/sep; no field leaves the bare tool name', () => {
  const args = JSON.stringify({ name: 'w', desc: 'd' });
  assert.equal(fake.call(args, undefined, prefs()), '[fake] w · d');
  assert.equal(fake.call(args, undefined, prefs({ markdown: true })), '**fake**(`w` · d)');
  assert.equal(fake.call(JSON.stringify({ name: 'w', desc: 'x'.repeat(12) }), undefined, prefs({ argsLineWidth: 10 })), `[fake] w · ${'x'.repeat(10)}...`);
  // 没有 truncate 的字段不截断。
  assert.equal(fake.call(JSON.stringify({ name: 'n'.repeat(12) }), undefined, prefs({ argsLineWidth: 10 })), `[fake] ${'n'.repeat(12)}`);
  assert.equal(fake.call('{}', undefined, prefs()), '[fake]');
  assert.equal(fake.call('{}', undefined, prefs({ markdown: true })), '**fake**');
  assert.equal(fake.call(JSON.stringify({ desc: 'only' }), undefined, prefs({ markdown: true })), '**fake**(only)');
  // 视图未命中：调用退回通用渲染。
  assert.equal(fake.call('{"broken":true}', undefined, prefs()), undefined);
});

test('adapter call bubble: content is budgeted, width-capped, regex-controlled and fenced in markdown', () => {
  const args = JSON.stringify({ name: 'w', lines: ['a', 'b', 'c', 'd'] });
  const three = prefs({ showToolsResult: { maxResultLines: 3 } });
  assert.equal(fake.call(args, undefined, three), '[fake] w\na\nb\nc\n...');
  assert.equal(fake.call(args, undefined, prefs({ showToolsResult: { maxResultLines: 3 }, markdown: true })), '**fake**(`w`)\n\n````text\na\nb\nc\n...\n````');
  assert.equal(fake.call(args, undefined, prefs({ showToolsResult: { maxResultLines: 0 } })), '[fake] w');
  assert.equal(fake.call(args, undefined, prefs({ showToolsResult: { pattern: /^never$/ } })), '[fake] w');
  const wide = JSON.stringify({ name: 'w', lines: ['y'.repeat(11)] });
  assert.equal(fake.call(wide, undefined, prefs({ toolResultsLineWidth: 10 })), `[fake] w\n${'y'.repeat(10)}...`);
  // 空行保留并占额度。
  assert.equal(fake.call(JSON.stringify({ name: 'w', lines: ['a', '', 'b', 'c'] }), undefined, three), '[fake] w\na\n\nb\n...');
});

const patchy = defineContentTool('patchy', {
  view(argsRaw) {
    const segments = JSON.parse(argsRaw || '[]');
    return { header: { fields: [] }, content: segments };
  },
});
const PATCH_ARGS = JSON.stringify([
  { title: 'M a.ts', lines: ['-x', '+y'], lang: 'diff' },
  { title: 'A b.ts', lines: ['+z'], lang: 'diff' },
]);
const withLimit = (maxResultLines: number, extra: Partial<RenderPrefs> = {}) => prefs({ showToolsResult: { maxResultLines }, ...extra });

test('adapter multi-segment content: first come first served across segments; titles occupy the budget', () => {
  assert.equal(patchy.call(PATCH_ARGS, undefined, withLimit(-1)), '[patchy]\nM a.ts\n-x\n+y\nA b.ts\n+z');
  assert.equal(patchy.call(PATCH_ARGS, undefined, withLimit(5)), '[patchy]\nM a.ts\n-x\n+y\nA b.ts\n+z');
  assert.equal(patchy.call(PATCH_ARGS, undefined, withLimit(3)), '[patchy]\nM a.ts\n-x\n+y\n...');
  assert.equal(patchy.call(PATCH_ARGS, undefined, withLimit(2)), '[patchy]\nM a.ts\n-x\n...');
  assert.equal(patchy.call(PATCH_ARGS, undefined, withLimit(1)), '[patchy]\nM a.ts\n...');
  assert.equal(patchy.call(PATCH_ARGS, undefined, withLimit(0)), '[patchy]');
  assert.equal(
    patchy.call(PATCH_ARGS, undefined, withLimit(-1, { markdown: true })),
    '**patchy**\n\n`M a.ts`\n\n````diff\n-x\n+y\n````\n\n`A b.ts`\n\n````diff\n+z\n````',
  );
});

test('adapter multi-segment content in markdown: the ellipsis sits inside the block or alone at a segment boundary; no empty block', () => {
  const md = (maxResultLines: number) => patchy.call(PATCH_ARGS, undefined, withLimit(maxResultLines, { markdown: true }));
  // 截在第一个文件之后：`...` 单独成行（普通文本行）。
  assert.equal(md(3), '**patchy**\n\n`M a.ts`\n\n````diff\n-x\n+y\n````\n\n...');
  // 截在第一个文件内部：`...` 是该代码块的最后一行。
  assert.equal(md(2), '**patchy**\n\n`M a.ts`\n\n````diff\n-x\n...\n````');
  // 只进了文件行：只有文件行 + `...`，不生成空块或只含 `...` 的块。
  assert.equal(md(1), '**patchy**\n\n`M a.ts`\n\n...');
  // 本身没有 diff 行的段只输出文件行。
  const titleOnly = JSON.stringify([
    { title: 'D c.ts', lines: [], lang: 'diff' },
    { title: 'A b.ts', lines: ['+z'], lang: 'diff' },
  ]);
  assert.equal(patchy.call(titleOnly, undefined, withLimit(-1)), '[patchy]\nD c.ts\nA b.ts\n+z');
  assert.equal(patchy.call(titleOnly, undefined, withLimit(-1, { markdown: true })), '**patchy**\n\n`D c.ts`\n\n`A b.ts`\n\n````diff\n+z\n````');
  assert.equal(patchy.call(titleOnly, undefined, withLimit(1, { markdown: true })), '**patchy**\n\n`D c.ts`\n\n...');
});

test('adapter merged success: call = header + content, section = resultText (single line inline code, multi-line text block)', () => {
  const args = JSON.stringify({ name: 'w', lines: ['a'] });
  // 并入成功：视图收到结果；调用头 + 内容。
  assert.equal(fake.call(args, ok(), withLimit(-1)), '[fake] w\na');
  assert.equal(fake.call(args, ok(), withLimit(-1, { markdown: true })), '**fake**(`w`)\n\n````text\na\n````');
  // section(standalone=false) 只给结果文本，不重复内容。
  assert.equal(fake.section(ok(), prefs(), false, args), 'done w');
  assert.equal(fake.section(ok(), prefs({ markdown: true }), false, args), '`done w`');
  assert.equal(fake.section(ok(), withLimit(0), false, args), 'done w'); // 不占额度

  const multi = defineContentTool('multi', { view: () => ({ header: { fields: [] }, resultText: 'line1\nline2\n' }) });
  assert.equal(multi.section(ok(), prefs(), false, ''), 'line1\nline2');
  assert.equal(multi.section(ok(), prefs({ markdown: true }), false, ''), '````text\nline1\nline2\n````');
  assert.equal(multi.call('', ok(), prefs()), '[multi]');

  // 并入失败：只取调用头，视图不会看到失败结果。
  let seen: ToolResult | string | undefined = 'unset';
  const spy = defineContentTool('spy', { view: (_argsRaw, result) => { seen = result; return { header: { fields: [] } }; } });
  assert.equal(spy.call('{"broken":1}', failed, prefs()), '[spy]');
  assert.equal(seen, undefined);
});

test('adapter result-side fallback: resultText returning undefined sends the result to the generic rendering; the view path falls back with the view', () => {
  const goal = defineContentTool('goal', {
    view: () => ({ header: { fields: [] } }),
    resultText: (result) => (JSON.parse(result.text).goal === null ? undefined : ''),
  });
  assert.equal(goal.section({ text: '{"goal":null}', isError: false }, prefs(), false, ''), undefined);
  assert.equal(goal.section(ok('{"goal":1}'), prefs(), false, ''), '');
  // 定义了 resultText 方法时以方法为准。
  const both = defineContentTool('both', {
    view: () => ({ header: { fields: [] }, resultText: 'from view' }),
    resultText: () => 'from method',
  });
  assert.equal(both.section(ok(), prefs(), false, ''), 'from method');
  // 未定义方法：取视图的 resultText；视图未命中（调用已退回通用）时结果同样退回通用；没有 resultText 时不追加。
  assert.equal(fake.section(ok(), prefs(), false, '{"broken":true}'), undefined);
  const none = defineContentTool('none', { view: () => ({ header: { fields: [] } }) });
  assert.equal(none.section(ok(), prefs(), false, ''), '');
});

test('adapter result bubble: default = host text as status; custom = fileLines + content + status', () => {
  // 缺省气泡：宿主正文作为状态句（单行行内代码、多行 text 块），空时 (no output)。
  assert.equal(fake.section(ok('Created file\n'), prefs(), true, undefined), 'Created file');
  assert.equal(fake.section(ok('Created file'), prefs({ markdown: true }), true, undefined), '`Created file`');
  assert.equal(fake.section(ok('Stopped.\nFailed: x'), prefs({ markdown: true }), true, undefined), '````text\nStopped.\nFailed: x\n````');
  assert.equal(fake.section(ok(''), prefs(), true, undefined), '(no output)');
  assert.equal(fake.section(ok('  \n'), prefs({ markdown: true }), true, undefined), '`(no output)`');

  const bubbleArgs = JSON.stringify({ bubble: true });
  const custom = defineContentTool('custom', {
    view: () => ({ header: { fields: [] } }),
    bubble: (result, argsRaw) => (JSON.parse(argsRaw || '{}').bubble === true
      ? { fileLines: ['M a.ts', 'A b.ts'], content: [{ lines: ['o1', 'o2'], lang: 'text' }], status: 'Stopped after 1 of 2.' }
      : undefined),
  });
  const expected = {
    plain: 'M a.ts\nA b.ts\no1\no2\nStopped after 1 of 2.',
    markdown: '`M a.ts`\n\n`A b.ts`\n\n````text\no1\no2\n````\n\n`Stopped after 1 of 2.`',
  };
  assert.equal(custom.section(ok(), prefs(), true, bubbleArgs), expected.plain);
  assert.equal(custom.section(ok(), prefs({ markdown: true }), true, bubbleArgs), expected.markdown);
  // 内容受正则与行数控制；文件行和状态句不受控制、不占额度。
  const hidden = prefs({ showToolsResult: { pattern: /^never$/ } });
  assert.equal(custom.section(ok(), hidden, true, bubbleArgs), 'M a.ts\nA b.ts\nStopped after 1 of 2.');
  assert.equal(custom.section(ok(), withLimit(0), true, bubbleArgs), 'M a.ts\nA b.ts\nStopped after 1 of 2.');
  assert.equal(custom.section(ok(), withLimit(1), true, bubbleArgs), 'M a.ts\nA b.ts\no1\n...\nStopped after 1 of 2.');
  // bubble 返回 undefined → 缺省气泡；各部分皆空 → 空正文（结果气泡只剩头也发出）。
  assert.equal(custom.section(ok('host'), prefs(), true, '{}'), 'host');
  const empty = defineContentTool('empty', { view: () => undefined, bubble: () => ({}) });
  assert.equal(empty.section(ok('ignored'), prefs(), true, ''), '');
});
