// 内容型输入工具（阶段二B）：subagent / send_message / create_goal / update_goal 的视图模块
// （src/output/tools/{subagent,send_message,create_goal,update_goal}.ts，设计 docs/impl/tool-renderers.md §4.2–§4.5）。
// 示例逐条取自 docs/requirements/tools/<name>.md（按默认额度 3 行），断言 plain 与 markdown：
// 并入成功 / 并入失败 / 没并入结果两条气泡 / 退回通用渲染 / 非预期调用；goal 工具另覆盖 {"goal":null} 与 JSON 形状不符。

import test from 'node:test';
import assert from 'node:assert/strict';

import { renderText as render } from './render-helpers.js';
import type { AssistantBlock, Block, ResultBlock, ToolBlock, ToolResult, UnexpectedBlock } from '../src/output/blocks.js';
import type { RenderPrefs } from '../src/output/render.js';
import { createMachineHarness } from './helpers/acceptance-machine.js';
import { stepEnd, stepStart, toolCall, toolResult, turnStart } from './helpers/acceptance-events.js';
import { assertFooter, assertNoFooter, bodyOf } from './helpers/acceptance-asserts.js';
import { SECTION_SEPARATOR, UNEXPECTED_CALL_TAG, UNEXPECTED_RESULT_TAG } from './helpers/golden-texts.js';

// 块字面量/工厂只带 render 读取的字段（B/C/A 缺 id/metrics/timer/done，由 machine 填充、render 不读），
// 按 `as unknown as XBlock` 收窄；非预期工具事件块（unexpected）本就无 id/metrics，直接满足 UnexpectedBlock。

const SEP = SECTION_SEPARATOR;
/** `/show-tools-result` 正则不匹配任何工具。 */
const NEVER = { pattern: /^never$/ };

const DEFAULT_PREFS = {
  showTools: { pattern: /.*/, maxArgLines: 1 },
  showToolsResult: { pattern: /.*/, maxResultLines: 3 },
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
  showTools, showToolsResult, showThinking, argsLineWidth, toolResultsLineWidth, markdown,
}: Partial<RenderPrefs> = {}): RenderPrefs {
  return {
    ...DEFAULT_PREFS,
    showTools: { ...DEFAULT_PREFS.showTools, ...showTools },
    showToolsResult: { ...DEFAULT_PREFS.showToolsResult, ...showToolsResult },
    showThinking: { ...DEFAULT_PREFS.showThinking, ...showThinking },
    argsLineWidth: argsLineWidth ?? DEFAULT_PREFS.argsLineWidth,
    toolResultsLineWidth: toolResultsLineWidth ?? DEFAULT_PREFS.toolResultsLineWidth,
    markdown: markdown ?? DEFAULT_PREFS.markdown,
  };
}

const hidden = prefs({ showToolsResult: NEVER });

// ---- 块构造

/** 并入了结果的调用（成功或失败）；result 为 undefined 时是没有结果的调用块。 */
const call = (name: string, argsRaw: string, result: ToolResult | undefined): ToolBlock =>
  ({ kind: 'tool', name, argsRaw, result } as unknown as ToolBlock);
/** 没并入结果时先发出的调用气泡（带 callId）。 */
const callOnly = (name: string, argsRaw: string): ToolBlock =>
  ({ kind: 'tool', callId: 'c1', name, argsRaw } as unknown as ToolBlock);
/** 没并入结果时之后发出的结果气泡（C）；argsRaw 来自调用登记记录。 */
const resultOnly = (name: string, result: ToolResult, argsRaw?: string): ResultBlock => (
  { kind: 'result', callId: 'c1', name, result, ...(argsRaw === undefined ? {} : { argsRaw }) } as unknown as ResultBlock
);
const unexpectedCall = (name: string, argsRaw: string): UnexpectedBlock => ({ kind: 'unexpected', variant: 'call', callId: 'c1', name, argsRaw });
const unexpectedResult = (name: string, result: ToolResult): UnexpectedBlock => ({ kind: 'unexpected', variant: 'result', callId: 'c1', name, result });
const ok = (text: string): ToolResult => ({ text, isError: false });

/** dsh-imi 生成的代码块（至少 4 个反引号）。 */
const fence = (body: string, lang = 'text') => `\`\`\`\`${lang}\n${body}\n\`\`\`\``;
/** 同一块分别按 plain 与 markdown 渲染并断言全文。 */
function both(p: RenderPrefs, block: Block, plain: string, markdown: string) {
  assert.equal(render(block, p), plain);
  assert.equal(render(block, { ...p, markdown: true }), markdown);
}
/** 按宽度截断一行（`...` 不计入宽度）。 */
const capped = (line: string, width: number) => (line.length <= width ? line : `${line.slice(0, width)}...`);

// ---------------------------------------------------------------- subagent（requirements/tools/subagent.md）

const PROMPT = '请阅读 dsh-tui 源码\n找出待办面板的渲染逻辑\n写成 500 字总结\n如遇阻塞先汇报';
const SUBAGENT = JSON.stringify({ name: 'researcher', description: '调研 dsh-tui 的待办面板', prompt: PROMPT });
const SUBAGENT_NO_NAME = JSON.stringify({ description: '调研 dsh-tui 的待办面板', prompt: PROMPT });
const STARTED = ok('started subagent researcher');
const STARTED_AUTO = ok('started subagent agent-1');
/** prompt 共 4 行，默认额度只显示前 3 行。 */
const PROMPT_HEAD = '请阅读 dsh-tui 源码\n找出待办面板的渲染逻辑\n写成 500 字总结\n...';
const SUBAGENT_HEADER = '[subagent] researcher · 调研 dsh-tui 的待办面板';
const SUBAGENT_HEADER_MD = '**subagent**(`researcher` · 调研 dsh-tui 的待办面板)';
const SUBAGENT_FAILED = {
  text: 'cannot spawn subagent', isError: true, error: { name: 'SubagentError', code: 'ESPAWN', reason: 'spawn failed' },
};
const SUBAGENT_ERROR = '[工具执行失败]\nSubagentError: ESPAWN — spawn failed\ncannot spawn subagent';
const SUBAGENT_ERROR_MD = `**工具执行失败**\n\n${fence('SubagentError: ESPAWN — spawn failed\ncannot spawn subagent')}`;

test('subagent 3.1: merged success = header + prompt lines; the confirmation is omitted only when the header has that very name', () => {
  both(prefs(), call('subagent', SUBAGENT, STARTED),
    `${SUBAGENT_HEADER}\n${PROMPT_HEAD}`,
    `${SUBAGENT_HEADER_MD}\n\n${fence(PROMPT_HEAD)}`);
  // name 省略：调用头只有 description，确认句带来实际的名字，保留在内容后面。
  both(prefs(), call('subagent', SUBAGENT_NO_NAME, STARTED_AUTO),
    `[subagent] 调研 dsh-tui 的待办面板\n${PROMPT_HEAD}\nstarted subagent agent-1`,
    `**subagent**(调研 dsh-tui 的待办面板)\n\n${fence(PROMPT_HEAD)}\n\n\`started subagent agent-1\``);
  // 调用头有名字但宿主文本与模板不逐字相等（这里是宿主改了名）：整句保留。
  both(prefs(), call('subagent', SUBAGENT, ok('started subagent researcher-2')),
    `${SUBAGENT_HEADER}\n${PROMPT_HEAD}\nstarted subagent researcher-2`,
    `${SUBAGENT_HEADER_MD}\n\n${fence(PROMPT_HEAD)}\n\n\`started subagent researcher-2\``);
  // 比对时宿主文本去掉首尾空白。
  assert.equal(render(call('subagent', SUBAGENT, ok('  started subagent researcher \n')), prefs()), `${SUBAGENT_HEADER}\n${PROMPT_HEAD}`);
  // 宿主文本是多行时只比对首行：首行与模板相等就只省略首行，其余行作为状态句保留在内容后面。
  both(prefs(), call('subagent', SUBAGENT, ok('started subagent researcher\nextra line')),
    `${SUBAGENT_HEADER}\n${PROMPT_HEAD}\nextra line`,
    `${SUBAGENT_HEADER_MD}\n\n${fence(PROMPT_HEAD)}\n\n\`extra line\``);
  // 首行之后的其余行只有空白：没有状态句。首行不匹配模板时整段（含首行）保留。
  assert.equal(render(call('subagent', SUBAGENT, ok('started subagent researcher\n  \n')), prefs()), `${SUBAGENT_HEADER}\n${PROMPT_HEAD}`);
  assert.equal(render(call('subagent', SUBAGENT, ok('started subagent researcher-2\nextra line')), prefs()), `${SUBAGENT_HEADER}\n${PROMPT_HEAD}\nstarted subagent researcher-2\nextra line`);
});

test('subagent 3.2: merged failure = header + failure marker + error text; the prompt is not shown', () => {
  both(prefs(), call('subagent', SUBAGENT, SUBAGENT_FAILED),
    `${SUBAGENT_HEADER}\n${SUBAGENT_ERROR}`,
    `${SUBAGENT_HEADER_MD}\n\n${SUBAGENT_ERROR_MD}`);
  // 正则不匹配：内容、错误文本、标记都不显示，只剩调用头；行数为 0：只剩标记。
  assert.equal(render(call('subagent', SUBAGENT, SUBAGENT_FAILED), hidden), SUBAGENT_HEADER);
  assert.equal(render(call('subagent', SUBAGENT, SUBAGENT_FAILED), prefs({ showToolsResult: { maxResultLines: 0 } })), `${SUBAGENT_HEADER}\n[工具执行失败]`);
});

test('subagent 3.3: not merged = call bubble with callId + prompt, then a result bubble holding only the confirmation', () => {
  both(prefs(), callOnly('subagent', SUBAGENT),
    `[subagent(callId: c1)] researcher · 调研 dsh-tui 的待办面板\n${PROMPT_HEAD}`,
    `**subagent(callId: c1)**(\`researcher\` · 调研 dsh-tui 的待办面板)\n\n${fence(PROMPT_HEAD)}`);
  // 结果气泡不重复内容，确认句一律保留。
  both(prefs(), resultOnly('subagent', STARTED),
    '[工具结果] subagent(callId: c1)\nstarted subagent researcher',
    '**[工具结果]** subagent(callId: c1)\n\n`started subagent researcher`');
  // 失败的结果气泡：把 3.2 的调用头换成 [工具结果] subagent(callId: c1)，其余相同。
  both(prefs(), resultOnly('subagent', SUBAGENT_FAILED, SUBAGENT),
    `[工具结果] subagent(callId: c1)\n${SUBAGENT_ERROR}`,
    `**[工具结果]** subagent(callId: c1)\n\n${SUBAGENT_ERROR_MD}`);
  assert.equal(render(resultOnly('subagent', STARTED_AUTO), prefs()), '[工具结果] subagent(callId: c1)\nstarted subagent agent-1');
});

test('subagent 3.4: there is no generic fallback — missing or malformed fields only drop their own part', () => {
  // name 不是字符串：只有 description；description 不是字符串：只有 name；prompt 不是字符串或为空：只有调用头。
  both(prefs(), call('subagent', JSON.stringify({ name: 7, description: '调研', prompt: 'p' }), STARTED_AUTO),
    '[subagent] 调研\np\nstarted subagent agent-1',
    `**subagent**(调研)\n\n${fence('p')}\n\n\`started subagent agent-1\``);
  both(prefs(), call('subagent', JSON.stringify({ name: ' researcher ', description: 42, prompt: 'p' }), STARTED),
    '[subagent] researcher\np',
    `**subagent**(\`researcher\`)\n\n${fence('p')}`);
  both(prefs(), call('subagent', JSON.stringify({ name: 'researcher', description: '调研', prompt: ' \n' }), STARTED),
    '[subagent] researcher · 调研', '**subagent**(`researcher` · 调研)');
  // 参数不是 JSON 对象：仍只有工具名，不退回通用参数形式。
  assert.equal(render(call('subagent', '{oops', undefined), prefs()), '[subagent]');
  // prompt 的空行保留并占额度；末尾换行不算行。
  assert.equal(render(call('subagent', JSON.stringify({ prompt: 'a\n\nb\nc\n' }), undefined), prefs()), '[subagent]\na\n\nb\n...');
});

test('subagent 3.5: a call merged into an assistant block is a tool segment separated from the text', () => {
  const block = {
    kind: 'assistant', reasoningText: '', text: '先派一个子 agent 去调研。',
    segments: [{ callId: 'c1', name: 'subagent', argsRaw: SUBAGENT, result: STARTED }],
  } as unknown as AssistantBlock;
  // 文档示例在工具段之前还画了一个不带内容行的思考头（示例省略了它与正文之间的分隔行），这里只断言工具段。
  assert.equal(render(block, prefs()), `先派一个子 agent 去调研。\n${SEP}\n${SUBAGENT_HEADER}\n${PROMPT_HEAD}`);
  assert.equal(render(block, prefs({ markdown: true })), `先派一个子 agent 去调研。\n\n---\n\n${SUBAGENT_HEADER_MD}\n\n${fence(PROMPT_HEAD)}`);
});

test('subagent 3.6: an unexpected call keeps the plain shape regardless of /show-* regexes; line count and widths still apply', () => {
  const block = unexpectedCall('subagent', SUBAGENT);
  const expected = `${UNEXPECTED_CALL_TAG} subagent(callId: c1) researcher · 调研 dsh-tui 的待办面板\n${PROMPT_HEAD}`;
  assert.equal(render(block, prefs()), expected);
  // 不受 /show-tools、/show-tools-result 正则影响；markdown 下完全按 plain。
  assert.equal(render(block, prefs({ showTools: NEVER, showToolsResult: NEVER, markdown: true })), expected);
  // 行数为 0：不显示内容。
  assert.equal(render(block, prefs({ showToolsResult: { maxResultLines: 0 } })),
    `${UNEXPECTED_CALL_TAG} subagent(callId: c1) researcher · 调研 dsh-tui 的待办面板`);
  // 非预期未结束工具调用：只发一行，不显示内容。
  assert.equal(render({ kind: 'tool', callId: 'c1', name: 'subagent', argsRaw: SUBAGENT, unfinished: true } as unknown as ToolBlock, prefs({ markdown: true })),
    '[WARNING：非预期未结束工具调用] subagent(callId: c1)');
});

test('subagent 4: budget — the regex hides the prompt but keeps the retained confirmation; line count and widths apply', () => {
  assert.equal(render(call('subagent', SUBAGENT, STARTED), hidden), SUBAGENT_HEADER);
  assert.equal(render(call('subagent', SUBAGENT_NO_NAME, STARTED_AUTO), hidden), '[subagent] 调研 dsh-tui 的待办面板\nstarted subagent agent-1');
  assert.equal(render(callOnly('subagent', SUBAGENT), hidden), '[subagent(callId: c1)] researcher · 调研 dsh-tui 的待办面板');
  // 结果气泡只剩 [工具结果] 一行也仍然发出；确认句不受正则控制。
  assert.equal(render(resultOnly('subagent', STARTED), hidden), '[工具结果] subagent(callId: c1)\nstarted subagent researcher');
  // 行数 0：只剩调用头和保留的确认句；-1：全部 4 行。
  assert.equal(render(call('subagent', SUBAGENT_NO_NAME, STARTED_AUTO), prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[subagent] 调研 dsh-tui 的待办面板\nstarted subagent agent-1');
  assert.equal(render(call('subagent', SUBAGENT, STARTED), prefs({ showToolsResult: { maxResultLines: -1 } })), `${SUBAGENT_HEADER}\n${PROMPT}`);
  // 宽度：prompt 每行按 toolResultsLineWidth 截断；name 与 description 分别按 argsLineWidth 截断。
  const narrowLines = PROMPT.split('\n').slice(0, 3).map((line) => capped(line, 10)).join('\n');
  assert.equal(render(call('subagent', SUBAGENT, STARTED), prefs({ toolResultsLineWidth: 10 })), `${SUBAGENT_HEADER}\n${narrowLines}\n...`);
  assert.equal(render(call('subagent', SUBAGENT, STARTED), prefs({ argsLineWidth: 10 })),
    `[subagent] ${capped('researcher', 10)} · ${capped('调研 dsh-tui 的待办面板', 10)}\n${PROMPT_HEAD}`);
});

test('subagent: a slow result is sent as two bubbles — the call with its callId, then the result bubble', async () => {
  const h = createMachineHarness({ agentStatus: 'running', prefs: prefs() });
  h.emit(turnStart(1, 1000));
  h.emit(stepStart(1, 1, 1000));
  h.emit(toolCall({ callId: 'c1', name: 'subagent', args: SUBAGENT, time: 1100 }));
  await h.advance(500); // 工具窗口到期：先发调用气泡
  assert.equal(h.texts().length, 1);
  assert.equal(bodyOf(h.texts()[0]), `[subagent(callId: c1)] researcher · 调研 dsh-tui 的待办面板\n${PROMPT_HEAD}`);
  assertFooter(h.texts()[0], { status: 'running' });

  h.emit(toolResult({ callId: 'c1', text: 'started subagent researcher', time: 2000 }));
  await h.settle();
  assert.equal(h.texts().length, 2); // 第一条气泡不撤回
  assert.equal(bodyOf(h.texts()[1]), '[工具结果] subagent(callId: c1)\nstarted subagent researcher');
  assertFooter(h.texts()[1], { status: 'running' });
});

// ---------------------------------------------------------------- send_message（requirements/tools/send_message.md）

const MESSAGE_ARGS = JSON.stringify({ agent: 'researcher', message: '请继续，重点看折叠逻辑\n明天中午前给我结论' });
const MESSAGE_LINES = '请继续，重点看折叠逻辑\n明天中午前给我结论';
const DELIVERED = ok('message delivered to agent researcher');

test('send_message 3.1: merged success = header + message lines; the confirmation is omitted when it equals the template', () => {
  both(prefs(), call('send_message', MESSAGE_ARGS, DELIVERED),
    `[send_message] researcher\n${MESSAGE_LINES}`,
    `**send_message**(\`researcher\`)\n\n${fence(MESSAGE_LINES)}`);
  // 宿主文本与模板不逐字相等：整句保留在内容后面。
  both(prefs(), call('send_message', MESSAGE_ARGS, ok('message delivered to agent researcher (queued)')),
    `[send_message] researcher\n${MESSAGE_LINES}\nmessage delivered to agent researcher (queued)`,
    `**send_message**(\`researcher\`)\n\n${fence(MESSAGE_LINES)}\n\n\`message delivered to agent researcher (queued)\``);
  // agent 去掉首尾空白后为空：调用头只有工具名，不退回通用渲染；确认句无从比对，保留。
  both(prefs(), call('send_message', JSON.stringify({ agent: '  ', message: 'm' }), ok('message delivered to agent x')),
    '[send_message]\nm\nmessage delivered to agent x',
    `**send_message**\n\n${fence('m')}\n\n\`message delivered to agent x\``);
  // message 不是字符串或为空：只有调用头。
  assert.equal(render(call('send_message', JSON.stringify({ agent: 'researcher', message: '\n' }), DELIVERED), prefs()), '[send_message] researcher');
});

const MESSAGE_FAILED = { text: 'agent not reachable', isError: true, error: { name: 'MsgError', code: 'ENOAGENT', reason: 'unknown agent' } };
const MESSAGE_ERROR = '[工具执行失败]\nMsgError: ENOAGENT — unknown agent\nagent not reachable';
const MESSAGE_ERROR_MD = `**工具执行失败**\n\n${fence('MsgError: ENOAGENT — unknown agent\nagent not reachable')}`;

test('send_message 3.2: merged failure = header + failure marker + error text; the message is not shown', () => {
  both(prefs(), call('send_message', MESSAGE_ARGS, MESSAGE_FAILED),
    `[send_message] researcher\n${MESSAGE_ERROR}`,
    `**send_message**(\`researcher\`)\n\n${MESSAGE_ERROR_MD}`);
  assert.equal(render(call('send_message', MESSAGE_ARGS, MESSAGE_FAILED), hidden), '[send_message] researcher');
  assert.equal(render(call('send_message', MESSAGE_ARGS, MESSAGE_FAILED), prefs({ showToolsResult: { maxResultLines: 0 } })), '[send_message] researcher\n[工具执行失败]');
});

test('send_message 3.3: not merged = call bubble with callId + message, then a result bubble holding only the confirmation', () => {
  both(prefs(), callOnly('send_message', MESSAGE_ARGS),
    `[send_message(callId: c1)] researcher\n${MESSAGE_LINES}`,
    `**send_message(callId: c1)**(\`researcher\`)\n\n${fence(MESSAGE_LINES)}`);
  // 结果气泡不重复内容，确认句一律保留（C 块带有调用登记的 argsRaw）。
  both(prefs(), resultOnly('send_message', DELIVERED, MESSAGE_ARGS),
    '[工具结果] send_message(callId: c1)\nmessage delivered to agent researcher',
    '**[工具结果]** send_message(callId: c1)\n\n`message delivered to agent researcher`');
  both(prefs(), resultOnly('send_message', MESSAGE_FAILED, MESSAGE_ARGS),
    `[工具结果] send_message(callId: c1)\n${MESSAGE_ERROR}`,
    `**[工具结果]** send_message(callId: c1)\n\n${MESSAGE_ERROR_MD}`);
});

test('send_message 3.4: a non-string agent sends both the call and the result to the generic rendering', () => {
  const args = JSON.stringify({ agent: null, message: '请继续，重点看折叠逻辑' });
  const generic = '[send_message] ({"agent":null,"message":"请继续，重点看折叠逻辑"})';
  // 调用头是通用参数形式，message 不再按行显示；成功结果原样显示，受正则、行数、宽度限制。
  both(prefs(), call('send_message', args, ok('delivered')),
    `${generic}\ndelivered`,
    `**send_message**(\`{"agent":null,"message":"请继续，重点看折叠逻辑"}\`)\n\n${fence('delivered')}`);
  assert.equal(render(call('send_message', args, ok('delivered')), hidden), generic);
  assert.equal(render(call('send_message', args, ok('l1\nl2\nl3\nl4')), prefs()), `${generic}\nl1\nl2\nl3\n...`);
  assert.equal(render(call('send_message', args, ok('x'.repeat(12))), prefs({ toolResultsLineWidth: 10 })), `${generic}\n${'x'.repeat(10)}...`);
  // 没并入结果：第一条气泡是通用参数形式，结果气泡是原样正文（同样受正则、行数、宽度限制）。
  assert.equal(render(callOnly('send_message', args), prefs()), '[send_message(callId: c1)] ({"agent":null,"message":"请继续，重点看折叠逻辑"})');
  both(prefs(), resultOnly('send_message', ok('delivered'), args),
    '[工具结果] send_message(callId: c1)\ndelivered',
    `**[工具结果]** send_message(callId: c1)\n\n${fence('delivered')}`);
  assert.equal(render(resultOnly('send_message', ok('delivered'), args), hidden), '[工具结果] send_message(callId: c1)');
  assert.equal(render(resultOnly('send_message', ok('l1\nl2\nl3\nl4'), args), prefs({ markdown: true })),
    `**[工具结果]** send_message(callId: c1)\n\n${fence('l1\nl2\nl3\n...')}`);
  assert.equal(render(resultOnly('send_message', ok('x'.repeat(12)), args), prefs({ toolResultsLineWidth: 10 })),
    `[工具结果] send_message(callId: c1)\n${'x'.repeat(10)}...`);
  // 失败仍显示 [工具执行失败] 和错误文本（通用规则：name: code — reason）。
  assert.equal(render(call('send_message', args, MESSAGE_FAILED), prefs()),
    `${generic}\n[工具执行失败]\nMsgError: ENOAGENT — unknown agent`);
  assert.equal(render(resultOnly('send_message', MESSAGE_FAILED, args), prefs()),
    '[工具结果] send_message(callId: c1)\n[工具执行失败]\nMsgError: ENOAGENT — unknown agent');
  // 空结果：并入时只有调用头，结果气泡 (no output)。
  assert.equal(render(call('send_message', args, ok('')), prefs()), generic);
  assert.equal(render(resultOnly('send_message', ok(''), args), prefs()), '[工具结果] send_message(callId: c1)\n(no output)');
});

test('send_message 3.5: a call merged into an assistant block is a tool segment separated from the text', () => {
  const block = {
    kind: 'assistant', reasoningText: '', text: '让 researcher 继续看折叠逻辑。',
    segments: [{ callId: 'c1', name: 'send_message', argsRaw: MESSAGE_ARGS, result: DELIVERED }],
  } as unknown as AssistantBlock;
  assert.equal(render(block, prefs()), `让 researcher 继续看折叠逻辑。\n${SEP}\n[send_message] researcher\n${MESSAGE_LINES}`);
  assert.equal(render(block, prefs({ markdown: true })),
    `让 researcher 继续看折叠逻辑。\n\n---\n\n**send_message**(\`researcher\`)\n\n${fence(MESSAGE_LINES)}`);
});

test('send_message 3.6: unexpected call keeps the plain shape; the generic fallback keeps its parameter form', () => {
  const expected = `${UNEXPECTED_CALL_TAG} send_message(callId: c1) researcher\n${MESSAGE_LINES}`;
  assert.equal(render(unexpectedCall('send_message', MESSAGE_ARGS), prefs()), expected);
  assert.equal(render(unexpectedCall('send_message', MESSAGE_ARGS), prefs({ showTools: NEVER, showToolsResult: NEVER, markdown: true })), expected);
  assert.equal(render(unexpectedCall('send_message', MESSAGE_ARGS), prefs({ showToolsResult: { maxResultLines: 0 } })),
    `${UNEXPECTED_CALL_TAG} send_message(callId: c1) researcher`);
  assert.equal(render(unexpectedCall('send_message', '{"agent":null,"message":"请继续"}'), prefs({ markdown: true })),
    `${UNEXPECTED_CALL_TAG} send_message(callId: c1) ({"agent":null,"message":"请继续"})`);
});

test('send_message 4: budget — the regex hides the message but keeps the retained confirmation; widths apply to each part', () => {
  assert.equal(render(call('send_message', MESSAGE_ARGS, DELIVERED), hidden), '[send_message] researcher');
  assert.equal(render(call('send_message', MESSAGE_ARGS, ok('message delivered to agent researcher (queued)')), hidden),
    '[send_message] researcher\nmessage delivered to agent researcher (queued)');
  assert.equal(render(resultOnly('send_message', DELIVERED, MESSAGE_ARGS), hidden), '[工具结果] send_message(callId: c1)\nmessage delivered to agent researcher');
  assert.equal(render(callOnly('send_message', MESSAGE_ARGS), prefs({ showToolsResult: { maxResultLines: 1 } })), '[send_message(callId: c1)] researcher\n请继续，重点看折叠逻辑\n...');
  const agent = 'a'.repeat(12);
  assert.equal(render(call('send_message', JSON.stringify({ agent, message: 'm' }), ok(`message delivered to agent ${agent}`)), prefs({ argsLineWidth: 10 })),
    `[send_message] ${'a'.repeat(10)}...\nm`);
});

// ---------------------------------------------------------------- create_goal（requirements/tools/create_goal.md）

const GOAL_ARGS = JSON.stringify({ objective: '完成三份文档的校对并提交', max_goal_rounds: 5 });
const OBJECTIVE = '完成三份文档的校对并提交';
/** 结果 JSON 的其它字段都不显示。 */
const goalText = (objective = OBJECTIVE) => JSON.stringify({
  goal: { id: 'g-1', revision: 1, objective, phase: 'active', roundsStarted: 0, maxGoalRounds: 5, blockedReason: null },
  activation: { kind: 'auto' },
});

test('create_goal 3.1: merged success = bare header + the objective from the result; arguments are not shown', () => {
  both(prefs(), call('create_goal', GOAL_ARGS, ok(goalText())),
    `[create_goal]\n${OBJECTIVE}`,
    `**create_goal**\n\n${fence(OBJECTIVE)}`);
  // objective 里有换行时按多行显示并占额度。
  both(prefs(), call('create_goal', GOAL_ARGS, ok(goalText('第一行\n第二行\n第三行\n第四行'))),
    '[create_goal]\n第一行\n第二行\n第三行\n...',
    `**create_goal**\n\n${fence('第一行\n第二行\n第三行\n...')}`);
});

const GOAL_FAILED = { text: 'goal "<目标 id>" already exists with phase "active"', isError: true, error: { name: 'GoalError', code: 'GOAL_ALREADY_EXISTS' } };
const GOAL_ERROR = '[工具执行失败]\nGoalError: GOAL_ALREADY_EXISTS\ngoal "<目标 id>" already exists with phase "active"';
const GOAL_ERROR_MD = `**工具执行失败**\n\n${fence('GoalError: GOAL_ALREADY_EXISTS\ngoal "<目标 id>" already exists with phase "active"')}`;

test('create_goal 3.2: merged failure = header + failure marker + error text; no content', () => {
  both(prefs(), call('create_goal', GOAL_ARGS, GOAL_FAILED),
    `[create_goal]\n${GOAL_ERROR}`,
    `**create_goal**\n\n${GOAL_ERROR_MD}`);
  assert.equal(render(call('create_goal', GOAL_ARGS, GOAL_FAILED), hidden), '[create_goal]');
  assert.equal(render(call('create_goal', GOAL_ARGS, GOAL_FAILED), prefs({ showToolsResult: { maxResultLines: 0 } })), '[create_goal]\n[工具执行失败]');
});

test('create_goal 3.3: not merged = a header-only call bubble, then a result bubble where the content appears', () => {
  both(prefs(), callOnly('create_goal', GOAL_ARGS), '[create_goal(callId: c1)]', '**create_goal(callId: c1)**');
  both(prefs(), resultOnly('create_goal', ok(goalText())),
    `[工具结果] create_goal(callId: c1)\n${OBJECTIVE}`,
    `**[工具结果]** create_goal(callId: c1)\n\n${fence(OBJECTIVE)}`);
  // 结果气泡里的内容同样按行数裁剪。
  assert.equal(render(resultOnly('create_goal', ok(goalText('第一行\n第二行\n第三行\n第四行'))), prefs()),
    '[工具结果] create_goal(callId: c1)\n第一行\n第二行\n第三行\n...');
  // 失败的结果气泡：把 3.2 的调用头换成 [工具结果] create_goal(callId: c1)，其余相同。
  both(prefs(), resultOnly('create_goal', GOAL_FAILED),
    `[工具结果] create_goal(callId: c1)\n${GOAL_ERROR}`,
    `**[工具结果]** create_goal(callId: c1)\n\n${GOAL_ERROR_MD}`);
});

/** JSON 解析失败或形状不符的结果文本（`goal` 不是对象，或 `objective`、`phase` 不是字符串）。 */
const BAD_GOAL_TEXTS = ['not json', '{"goal":null}', '{"goal":"x"}', '{"goal":{"objective":1,"phase":"active"}}', '{"goal":{"objective":"o"}}', '[]', 'null'];

test('create_goal 3.4: an unparseable or misshapen result sends only the result to the generic rendering', () => {
  for (const text of BAD_GOAL_TEXTS) {
    // 并入：调用头不变，结果原样显示宿主正文。
    both(prefs(), call('create_goal', GOAL_ARGS, ok(text)), `[create_goal]\n${text}`, `**create_goal**\n\n${fence(text)}`);
    // 没并入：结果气泡是原样正文。
    both(prefs(), resultOnly('create_goal', ok(text)), `[工具结果] create_goal(callId: c1)\n${text}`, `**[工具结果]** create_goal(callId: c1)\n\n${fence(text)}`);
  }
  // 退回通用渲染的正文受 /show-tools-result 的正则、行数、宽度限制（并入与结果气泡两条路径）。
  const pretty = '{\n  "goal": null\n}';
  assert.equal(render(call('create_goal', GOAL_ARGS, ok(pretty)), hidden), '[create_goal]');
  assert.equal(render(resultOnly('create_goal', ok(pretty)), hidden), '[工具结果] create_goal(callId: c1)');
  assert.equal(render(call('create_goal', GOAL_ARGS, ok('l1\nl2\nl3\nl4')), prefs()), '[create_goal]\nl1\nl2\nl3\n...');
  assert.equal(render(resultOnly('create_goal', ok('l1\nl2\nl3\nl4')), prefs({ markdown: true })),
    `**[工具结果]** create_goal(callId: c1)\n\n${fence('l1\nl2\nl3\n...')}`);
  assert.equal(render(call('create_goal', GOAL_ARGS, ok('x'.repeat(12))), prefs({ toolResultsLineWidth: 10 })), `[create_goal]\n${'x'.repeat(10)}...`);
  assert.equal(render(resultOnly('create_goal', ok('x'.repeat(12))), prefs({ toolResultsLineWidth: 10 })), `[工具结果] create_goal(callId: c1)\n${'x'.repeat(10)}...`);
  // 空结果：并入时只有调用头，结果气泡 (no output)。
  assert.equal(render(call('create_goal', GOAL_ARGS, ok('')), prefs()), '[create_goal]');
  assert.equal(render(resultOnly('create_goal', ok('')), prefs()), '[工具结果] create_goal(callId: c1)\n(no output)');
});

test('create_goal 3.5: a call merged into an assistant block is a tool segment separated from the text', () => {
  const block = {
    kind: 'assistant', reasoningText: '', text: '先建一个目标。',
    segments: [{ callId: 'c1', name: 'create_goal', argsRaw: GOAL_ARGS, result: ok(goalText()) }],
  } as unknown as AssistantBlock;
  assert.equal(render(block, prefs()), `先建一个目标。\n${SEP}\n[create_goal]\n${OBJECTIVE}`);
  // 没并入结果时只有带 callId 的调用头，没有内容。
  assert.equal(render({ ...block, segments: [{ callId: 'c1', name: 'create_goal', argsRaw: GOAL_ARGS }] }, prefs()),
    `先建一个目标。\n${SEP}\n[create_goal(callId: c1)]`);
});

test('create_goal 3.6: an unexpected call is a single WARNING line; the late result shows the content', () => {
  const expected = `${UNEXPECTED_CALL_TAG} create_goal(callId: c1)`;
  assert.equal(render(unexpectedCall('create_goal', GOAL_ARGS), prefs()), expected);
  assert.equal(render(unexpectedCall('create_goal', GOAL_ARGS), prefs({ showTools: NEVER, showToolsResult: NEVER, markdown: true })), expected);
  assert.equal(render({ kind: 'tool', callId: 'c1', name: 'create_goal', argsRaw: GOAL_ARGS, unfinished: true } as unknown as ToolBlock, prefs()), '[WARNING：非预期未结束工具调用] create_goal(callId: c1)');
  assert.equal(render(unexpectedResult('create_goal', ok(goalText())), prefs()), `${UNEXPECTED_RESULT_TAG} create_goal(callId: c1)\n${OBJECTIVE}`);
});

test('create_goal 4: budget — the regex and the line count control the objective; the header has no short field', () => {
  assert.equal(render(call('create_goal', GOAL_ARGS, ok(goalText())), hidden), '[create_goal]');
  assert.equal(render(resultOnly('create_goal', ok(goalText())), hidden), '[工具结果] create_goal(callId: c1)');
  assert.equal(render(call('create_goal', GOAL_ARGS, ok(goalText())), prefs({ showToolsResult: { maxResultLines: 0 } })), '[create_goal]');
  assert.equal(render(call('create_goal', GOAL_ARGS, ok(goalText('x'.repeat(12)))), prefs({ argsLineWidth: 10, toolResultsLineWidth: 10 })),
    `[create_goal]\n${'x'.repeat(10)}...`);
});

// ---------------------------------------------------------------- update_goal（requirements/tools/update_goal.md）

/** 参数 objective、goal_id、revision 都不进入渲染。 */
const UPDATE_ARGS = JSON.stringify({ goal_id: 'g-1', revision: 3, action: 'pause', objective: '不该显示' });
const pausedText = (objective = OBJECTIVE) => JSON.stringify({
  goal: { id: 'g-1', revision: 4, objective, phase: 'paused', roundsStarted: 2, maxGoalRounds: 8, blockedReason: null },
  activation: null,
});

test('update_goal 3.1: merged success = header with the action + `<phase> · <objective>` from the result', () => {
  both(prefs(), call('update_goal', UPDATE_ARGS, ok(pausedText())),
    `[update_goal] pause\npaused · ${OBJECTIVE}`,
    `**update_goal**(\`pause\`)\n\n${fence(`paused · ${OBJECTIVE}`)}`);
  // objective 里有换行时按多行显示，`<phase> · ` 只加在第一行前面。
  both(prefs(), call('update_goal', JSON.stringify({ action: 'resume' }), ok(pausedText('第一行\n第二行\n第三行\n第四行').replace('"paused"', '"active"'))),
    '[update_goal] resume\nactive · 第一行\n第二行\n第三行\n...',
    `**update_goal**(\`resume\`)\n\n${fence('active · 第一行\n第二行\n第三行\n...')}`);
  // action 不是字符串或为空：只有工具名。
  both(prefs(), call('update_goal', JSON.stringify({ goal_id: 'g-1' }), ok(pausedText())),
    `[update_goal]\npaused · ${OBJECTIVE}`,
    `**update_goal**\n\n${fence(`paused · ${OBJECTIVE}`)}`);
});

const GOAL_MISSING = '[错误] goal 不存在。';

test('update_goal 3.1b: {"goal":null} = header + the status sentence, no content (merged and result bubble)', () => {
  const args = JSON.stringify({ action: 'resume', goal_id: 'g-9' });
  both(prefs(), call('update_goal', args, ok('{"goal":null}')),
    `[update_goal] resume\n${GOAL_MISSING}`,
    `**update_goal**(\`resume\`)\n\n\`${GOAL_MISSING}\``);
  both(prefs(), resultOnly('update_goal', ok('{"goal":null}')),
    `[工具结果] update_goal(callId: c1)\n${GOAL_MISSING}`,
    `**[工具结果]** update_goal(callId: c1)\n\n\`${GOAL_MISSING}\``);
  // 状态句不占额度、不受正则控制、不截断。
  const none = prefs({ showToolsResult: { maxResultLines: 0, pattern: NEVER.pattern }, toolResultsLineWidth: 2 });
  assert.equal(render(call('update_goal', args, ok('{"goal":null}')), none), `[update_goal] resume\n${GOAL_MISSING}`);
  assert.equal(render(resultOnly('update_goal', ok('{"goal":null}')), none), `[工具结果] update_goal(callId: c1)\n${GOAL_MISSING}`);
});

const UPDATE_FAILED = { text: 'revision mismatch', isError: true, error: { name: 'GoalError', code: 'REVISION_CONFLICT', reason: 'stale revision' } };
const UPDATE_ERROR = '[工具执行失败]\nGoalError: REVISION_CONFLICT — stale revision\nrevision mismatch';
const UPDATE_ERROR_MD = `**工具执行失败**\n\n${fence('GoalError: REVISION_CONFLICT — stale revision\nrevision mismatch')}`;

test('update_goal 3.2: merged failure = header + failure marker + error text; no content', () => {
  both(prefs(), call('update_goal', UPDATE_ARGS, UPDATE_FAILED),
    `[update_goal] pause\n${UPDATE_ERROR}`,
    `**update_goal**(\`pause\`)\n\n${UPDATE_ERROR_MD}`);
  assert.equal(render(call('update_goal', UPDATE_ARGS, UPDATE_FAILED), hidden), '[update_goal] pause');
  assert.equal(render(call('update_goal', UPDATE_ARGS, UPDATE_FAILED), prefs({ showToolsResult: { maxResultLines: 0 } })), '[update_goal] pause\n[工具执行失败]');
});

test('update_goal 3.3: not merged = a call bubble with only the header, then a result bubble where the content appears', () => {
  both(prefs(), callOnly('update_goal', UPDATE_ARGS), '[update_goal(callId: c1)] pause', '**update_goal(callId: c1)**(`pause`)');
  both(prefs(), resultOnly('update_goal', ok(pausedText())),
    `[工具结果] update_goal(callId: c1)\npaused · ${OBJECTIVE}`,
    `**[工具结果]** update_goal(callId: c1)\n\n${fence(`paused · ${OBJECTIVE}`)}`);
  // 失败的结果气泡：把 3.2 的调用头换成 [工具结果] update_goal(callId: c1)，其余相同。
  both(prefs(), resultOnly('update_goal', UPDATE_FAILED, UPDATE_ARGS),
    `[工具结果] update_goal(callId: c1)\n${UPDATE_ERROR}`,
    `**[工具结果]** update_goal(callId: c1)\n\n${UPDATE_ERROR_MD}`);
});

test('update_goal 3.4: an unparseable or misshapen result sends only the result to the generic rendering', () => {
  for (const text of BAD_GOAL_TEXTS.filter((value) => value !== '{"goal":null}')) {
    both(prefs(), call('update_goal', UPDATE_ARGS, ok(text)), `[update_goal] pause\n${text}`, `**update_goal**(\`pause\`)\n\n${fence(text)}`);
    both(prefs(), resultOnly('update_goal', ok(text), UPDATE_ARGS), `[工具结果] update_goal(callId: c1)\n${text}`, `**[工具结果]** update_goal(callId: c1)\n\n${fence(text)}`);
  }
  // 退回通用渲染的正文受 /show-tools-result 的正则、行数、宽度限制。
  assert.equal(render(call('update_goal', UPDATE_ARGS, ok('{"goal":"x"}')), hidden), '[update_goal] pause');
  assert.equal(render(resultOnly('update_goal', ok('{"goal":"x"}'), UPDATE_ARGS), hidden), '[工具结果] update_goal(callId: c1)');
  assert.equal(render(call('update_goal', UPDATE_ARGS, ok('l1\nl2\nl3\nl4')), prefs()), '[update_goal] pause\nl1\nl2\nl3\n...');
  assert.equal(render(resultOnly('update_goal', ok('x'.repeat(12)), UPDATE_ARGS), prefs({ toolResultsLineWidth: 10 })), `[工具结果] update_goal(callId: c1)\n${'x'.repeat(10)}...`);
});

test('update_goal 3.5: a call merged into an assistant block is a tool segment separated from the text', () => {
  const block = {
    kind: 'assistant', reasoningText: '', text: '先把目标暂停。',
    segments: [{ callId: 'c1', name: 'update_goal', argsRaw: UPDATE_ARGS, result: ok(pausedText()) }],
  } as unknown as AssistantBlock;
  assert.equal(render(block, prefs()), `先把目标暂停。\n${SEP}\n[update_goal] pause\npaused · ${OBJECTIVE}`);
  assert.equal(render(block, prefs({ markdown: true })), `先把目标暂停。\n\n---\n\n**update_goal**(\`pause\`)\n\n${fence(`paused · ${OBJECTIVE}`)}`);
  // 结果为 {"goal":null}：只有调用头 + 状态句。
  assert.equal(render({ ...block, segments: [{ callId: 'c1', name: 'update_goal', argsRaw: UPDATE_ARGS, result: ok('{"goal":null}') }] }, prefs()),
    `先把目标暂停。\n${SEP}\n[update_goal] pause\n${GOAL_MISSING}`);
});

test('update_goal 3.6: an unexpected call is one WARNING line carrying the action; the late result shows the content or status', () => {
  const expected = `${UNEXPECTED_CALL_TAG} update_goal(callId: c1) pause`;
  assert.equal(render(unexpectedCall('update_goal', UPDATE_ARGS), prefs()), expected);
  assert.equal(render(unexpectedCall('update_goal', UPDATE_ARGS), prefs({ showTools: NEVER, showToolsResult: NEVER, markdown: true })), expected);
  // argsLineWidth 对这一行里的 action 同样生效。
  assert.equal(render(unexpectedCall('update_goal', JSON.stringify({ action: 'a'.repeat(12) })), prefs({ argsLineWidth: 10 })),
    `${UNEXPECTED_CALL_TAG} update_goal(callId: c1) ${'a'.repeat(10)}...`);
  assert.equal(render(unexpectedResult('update_goal', ok(pausedText())), prefs()), `${UNEXPECTED_RESULT_TAG} update_goal(callId: c1)\npaused · ${OBJECTIVE}`);
  assert.equal(render(unexpectedResult('update_goal', ok('{"goal":null}')), prefs()), `${UNEXPECTED_RESULT_TAG} update_goal(callId: c1)\n${GOAL_MISSING}`);
});

test('update_goal 4: budget — the regex and the line count control the content; the first line counts with its prefix', () => {
  assert.equal(render(call('update_goal', UPDATE_ARGS, ok(pausedText())), hidden), '[update_goal] pause');
  assert.equal(render(resultOnly('update_goal', ok(pausedText())), hidden), '[工具结果] update_goal(callId: c1)');
  assert.equal(render(call('update_goal', UPDATE_ARGS, ok(pausedText())), prefs({ showToolsResult: { maxResultLines: 0 } })), '[update_goal] pause');
  // 宽度：内容第一行连同 `<phase> · ` 前缀一起计算；action 按 argsLineWidth 截断。
  assert.equal(render(call('update_goal', UPDATE_ARGS, ok(pausedText('x'.repeat(12)))), prefs({ toolResultsLineWidth: 12 })),
    `[update_goal] pause\n${`paused · ${'x'.repeat(12)}`.slice(0, 12)}...`);
  assert.equal(render(call('update_goal', JSON.stringify({ action: 'p'.repeat(12) }), ok(pausedText())), prefs({ argsLineWidth: 10 })),
    `[update_goal] ${'p'.repeat(10)}...\npaused · ${OBJECTIVE}`);
});

// ---------------------------------------------------------------- 机器级：没并入结果 / 非预期调用

test('machine: a result arriving after the call window yields a header-only call bubble, then the content in the result bubble', async () => {
  const h = createMachineHarness({ agentStatus: 'running', prefs: prefs() });
  h.emit(turnStart(1, 1000));
  h.emit(stepStart(1, 1, 1000));
  h.emit(toolCall({ callId: 'c1', name: 'create_goal', args: GOAL_ARGS, time: 1100 }));
  await h.advance(500);
  assert.equal(h.texts().length, 1);
  assert.equal(bodyOf(h.texts()[0]), '[create_goal(callId: c1)]');
  assertFooter(h.texts()[0], { status: 'running' });

  h.emit(toolResult({ callId: 'c1', text: goalText(), time: 2000 }));
  await h.settle();
  assert.equal(h.texts().length, 2);
  assert.equal(bodyOf(h.texts()[1]), `[工具结果] create_goal(callId: c1)\n${OBJECTIVE}`);
  assertFooter(h.texts()[1], { status: 'running' });
});

test('machine: an unexpected send_message call is announced in plain shape and its late result does not become a result bubble', async () => {
  const h = createMachineHarness({ agentStatus: 'running', prefs: prefs({ markdown: true }) });
  h.emit(turnStart(1, 1000));
  h.emit(stepStart(1, 1, 1000));
  h.emit(stepEnd(1, 1, 1000));
  await h.settle();
  h.emit(toolCall({ callId: 'c2', name: 'send_message', args: MESSAGE_ARGS, time: 1100 }));
  await h.settle();
  assert.deepEqual(h.texts(), [`${UNEXPECTED_CALL_TAG} send_message(callId: c2) researcher\n${MESSAGE_LINES}`]);
  assertNoFooter(h.texts()[0]);

  h.emit(toolResult({ callId: 'c2', text: 'message delivered to agent researcher', time: 1200 }));
  await h.settle();
  assert.deepEqual(h.texts(), [
    `${UNEXPECTED_CALL_TAG} send_message(callId: c2) researcher\n${MESSAGE_LINES}`,
    // 非预期工具结果沿用现有形状：markdown 下头与正文之间是空行，标签不加粗。
    `${UNEXPECTED_RESULT_TAG} send_message(callId: c2)\n\n\`message delivered to agent researcher\``,
  ]);
  assertNoFooter(h.texts()[1]);
});
