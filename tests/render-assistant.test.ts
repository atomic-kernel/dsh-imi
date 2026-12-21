import test from 'node:test';
import assert from 'node:assert/strict';

import { renderText as render } from './render-helpers.js';
import type { AssistantBlock, AssistantSegment, AttemptBlock, ToolBlock, ToolResult, TurnEndBlock } from '../src/output/blocks.js';
import type { RenderPrefs } from '../src/output/render.js';

// 块字面量只带 render 读取的字段（E/回合结束提示缺 id/metrics，A 由 assistant() 工厂构造），
// 按 `as unknown as XBlock` 收窄；id/metrics/timer/done 由 machine 填充、render 不读。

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
  showThinking,
  showCompactSummary,
  showSubagentResult,
  argsLineWidth,
  toolResultsLineWidth,
  textResultsLineWidth,
  separator,
  markdown,
}: Partial<RenderPrefs> = {}): RenderPrefs {
  return {
    showTools: { ...DEFAULT_PREFS.showTools, ...showTools },
    showToolsResult: { ...DEFAULT_PREFS.showToolsResult, ...showToolsResult },
    showThinking: { ...DEFAULT_PREFS.showThinking, ...showThinking },
    showCompactSummary: { ...DEFAULT_PREFS.showCompactSummary, ...showCompactSummary },
    showSubagentResult: showSubagentResult ?? DEFAULT_PREFS.showSubagentResult,
    argsLineWidth: argsLineWidth ?? DEFAULT_PREFS.argsLineWidth,
    toolResultsLineWidth: toolResultsLineWidth ?? DEFAULT_PREFS.toolResultsLineWidth,
    textResultsLineWidth: textResultsLineWidth ?? DEFAULT_PREFS.textResultsLineWidth,
    separator: separator ?? DEFAULT_PREFS.separator,
    markdown: markdown ?? DEFAULT_PREFS.markdown,
  };
}

/** 假 A 块：缺 id/turn/step/metrics/timer/done（render 不读）。 */
function assistant(overrides: Partial<AssistantBlock> = {}): AssistantBlock {
  return {
    kind: 'assistant',
    reasoningText: '',
    thinkingMs: undefined,
    text: '',
    segments: [],
    ...overrides,
  } as unknown as AssistantBlock;
}

function bashSegment({ command, result, argsRaw }: { command?: string; result?: ToolResult; argsRaw?: string } = {}): AssistantSegment {
  return {
    callId: 'call-bash',
    name: 'bash',
    argsRaw: argsRaw ?? JSON.stringify({ command: command ?? 'echo hi' }),
    result,
  };
}

test('A1 text only', () => {
  assert.equal(render(assistant({ text: 'hello' }), prefs()), 'hello');
});

test('A2 plain thinking and body use the configured separator', () => {
  assert.equal(
    render(assistant({ reasoningText: 'think', text: 'hello', thinkingMs: 12300 }), prefs()),
    `[思考（共1行）] · 12s\nthink\n${SEP}\nhello`,
  );
});

test('A3 duration below 1s is omitted', () => {
  assert.equal(
    render(assistant({ reasoningText: 'think', text: 'hello', thinkingMs: 999 }), prefs()),
    `[思考（共1行）]\nthink\n${SEP}\nhello`,
  );
});

test('A4 undefined duration is omitted', () => {
  assert.equal(
    render(assistant({ reasoningText: 'think', text: 'hello' }), prefs()),
    `[思考（共1行）]\nthink\n${SEP}\nhello`,
  );
});

test('A5 show-thinking off hides only the thinking section', () => {
  assert.equal(
    render(
      assistant({ reasoningText: 'think', text: 'hello', thinkingMs: 12300 }),
      prefs({ showThinking: { enabled: false } }),
    ),
    'hello',
  );
});

test('A6 thinking-only assistant is empty when thinking is off', () => {
  assert.equal(
    render(assistant({ reasoningText: 'think' }), prefs({ showThinking: { enabled: false } })),
    '',
  );
});

test('A7 thinking lines are limited and the header reports the omission', () => {
  assert.equal(
    render(
      assistant({ reasoningText: 'a\nb', thinkingMs: 5000, text: 't' }),
      prefs({ showThinking: { maxLines: 1 } }),
    ),
    `[思考（共2行，仅显示前1行）] · 5s\na\n${SEP}\nt`,
  );
});

test('A8 zero thinking lines keeps only the header', () => {
  assert.equal(
    render(
      assistant({ reasoningText: 'a\nb\nc', thinkingMs: 5000, text: 't' }),
      prefs({ showThinking: { maxLines: 0 } }),
    ),
    `[思考（共3行，仅显示前0行）] · 5s\n${SEP}\nt`,
  );
});

test('A9 absorbed bash segment follows the body', () => {
  const block = assistant({
    text: 'ok',
    segments: [bashSegment({ result: { text: 'hi', isError: false } })],
  });
  assert.equal(render(block, prefs()), `ok\n${SEP}\n[bash] (echo hi)\nhi`);
});

test('A10 filtered result leaves only the call header', () => {
  const block = assistant({
    text: 'ok',
    segments: [bashSegment({ result: { text: 'hi', isError: false } })],
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { pattern: /^read$/ } })),
    `ok\n${SEP}\n[bash] (echo hi)`,
  );
});

test('A11 filtered call removes the whole segment', () => {
  const block = assistant({
    text: 'ok',
    segments: [bashSegment({ result: { text: 'hi', isError: false } })],
  });
  assert.equal(render(block, prefs({ showTools: { pattern: /^read$/ } })), 'ok');
});

test('A12 assistant can contain only a tool segment', () => {
  const block = assistant({
    segments: [bashSegment({ result: { text: 'hi', isError: false } })],
  });
  assert.equal(render(block, prefs()), '[bash] (echo hi)\nhi');
});

test('A13 multiple absorbed tool segments keep call order', () => {
  const block = assistant({
    segments: [
      bashSegment({ command: 'a', result: { text: 'a-out', isError: false } }),
      bashSegment({ command: 'b', result: { text: 'b-out', isError: false } }),
    ],
  });
  assert.equal(
    render(block, prefs()),
    `[bash] (a)\na-out\n${SEP}\n[bash] (b)\nb-out`,
  );
});

test('A14 generic tool segment', () => {
  const block = assistant({
    segments: [{
      callId: 'call-generic',
      name: 'mytool',
      argsRaw: '{"x":1}',
      result: { text: 'ok', isError: false },
    }],
  });
  assert.equal(render(block, prefs()), '[mytool] ({"x":1})\nok');
});

test('A15 generic error uses the normal call header plus the error marker', () => {
  const block = assistant({
    segments: [{
      callId: 'call-generic',
      name: 'mytool',
      argsRaw: '{"x":1}',
      result: {
        text: 'ignored',
        isError: true,
        error: { name: 'ToolError', code: 'EACCES', reason: 'denied' },
      },
    }],
  });
  assert.equal(
    render(block, prefs()),
    '[mytool] ({"x":1})\n[工具执行失败]\nToolError: EACCES — denied',
  );
});

test('A16 specialized error in A uses the same marker', () => {
  const block = assistant({
    segments: [bashSegment({
      result: {
        text: 'ignored',
        isError: true,
        error: { name: 'ToolError', code: 'EACCES', reason: 'denied' },
      },
    })],
  });
  assert.equal(
    render(block, prefs()),
    '[bash] (echo hi)\n[工具执行失败]\nToolError: EACCES — denied',
  );
});

test('A17 fully filtered A is empty', () => {
  const block = assistant({
    segments: [bashSegment({ result: { text: 'hi', isError: false } })],
  });
  assert.equal(render(block, prefs({ showTools: { pattern: /^read$/ } })), '');
});

test('A18 whitespace-only body is empty', () => {
  assert.equal(render(assistant({ text: '\n  \n' }), prefs()), '');
});

test('A19 zero thinking lines with only thinking keeps the duration header', () => {
  assert.equal(
    render(
      assistant({ reasoningText: 'r', thinkingMs: 1200 }),
    prefs({ showThinking: { maxLines: 0 } }),
  ),
    '[思考（共1行，仅显示前0行）] · 1s',
);
});

test('A20 assistant body is not escaped in markdown', () => {
  const body = '# title\n\n```js\nx\n```';
  assert.equal(render(assistant({ text: body }), prefs({ markdown: true })), body);
});

test('A21 text lines are width-truncated and the marker is not budgeted', () => {
  const long = 'x'.repeat(12);
  assert.equal(
    render(assistant({ text: long }), prefs({ textResultsLineWidth: 10 })),
    `${'x'.repeat(10)}...`,
  );
});

test('A22 markdown thinking blockquote and width exclude the > prefix', () => {
  const block = assistant({ reasoningText: 'x'.repeat(12), thinkingMs: 2000, text: 'body' });
  assert.equal(
    render(block, prefs({ markdown: true, showThinking: { maxWidth: 10 } })),
    `_思考（共1行） · 2s_\n> ${'x'.repeat(10)}...\n\n---\n\nbody`,
  );
});

test('A23 markdown thinking keeps empty lines as bare >', () => {
  assert.equal(
    render(assistant({ reasoningText: 'a\n\nb' }), prefs({ markdown: true })),
    '_思考（共3行）_\n> a\n>\n> b',
  );
});

test('A24 markdown A sections use thematic breaks', () => {
  const block = assistant({
    reasoningText: 'think',
    thinkingMs: 3000,
    text: 'body',
    segments: [bashSegment({ result: { text: 'hi', isError: false } })],
  });
  assert.equal(
    render(block, prefs({ markdown: true })),
    [
      '_思考（共1行） · 3s_',
      '> think',
      '',
      '---',
      '',
      'body',
      '',
      '---',
      '',
      '**bash**(`echo hi`)',
      '',
      '````text',
      'hi',
      '````',
    ].join('\n'),
  );
});

test('A25b the line limit is reported in the header while the width marker stays', () => {
  const block = assistant({ reasoningText: 'abcdef\nsecond', thinkingMs: 5000, text: 't' });
  assert.equal(
    render(block, prefs({ showThinking: { maxLines: 1, maxWidth: 1 } })),
    `[思考（共2行，仅显示前1行）] · 5s\na...\n${SEP}\nt`,
  );
  assert.equal(
    render(block, prefs({ showThinking: { maxLines: 1, maxWidth: 2 } })),
    `[思考（共2行，仅显示前1行）] · 5s\nab...\n${SEP}\nt`,
  );
});

test('A27 thinking width defaults to 80 per plain line and ignores textResultsLineWidth', () => {
  const block = assistant({ reasoningText: `${'x'.repeat(81)}\n${'y'.repeat(80)}`, text: 't' });
  // 缺省宽度 80：超出的行截断加 ...，恰好 80 的行原样。
  assert.equal(render(block, prefs()), `[思考（共2行）]\n${'x'.repeat(80)}...\n${'y'.repeat(80)}\n${SEP}\nt`);
  // textResultsLineWidth 只管正文，不再作用于思考。
  assert.equal(render(block, prefs({ textResultsLineWidth: 5 })), `[思考（共2行）]\n${'x'.repeat(80)}...\n${'y'.repeat(80)}\n${SEP}\nt`);
});

test('A28 thinking width applies per line and the header reports the line limit', () => {
  const block = assistant({ reasoningText: 'abcdefgh\nijklmnop\nqrstuvwx', text: 't' });
  assert.equal(
    render(block, prefs({ showThinking: { maxLines: 2, maxWidth: 4 } })),
    `[思考（共3行，仅显示前2行）]\nabcd...\nijkl...\n${SEP}\nt`,
  );
});

test('A29 missing thinking width defaults to 80', () => {
  const block = assistant({ reasoningText: 'x'.repeat(81), text: 't' });
  const expected = `[思考（共1行）]\n${'x'.repeat(80)}...\n${SEP}\nt`;
  assert.equal(render(block, prefs({ showThinking: { maxWidth: undefined } })), expected);
});

test('A30 zero thinking lines keeps only the header whatever the width', () => {
  const block = assistant({ reasoningText: 'x'.repeat(70), thinkingMs: 5000, text: 't' });
  assert.equal(render(block, prefs({ showThinking: { maxLines: 0, maxWidth: 10 } })), `[思考（共1行，仅显示前0行）] · 5s\n${SEP}\nt`);
});

test('A31 markdown thinking is width-truncated before the > prefix is added', () => {
  const block = assistant({ reasoningText: 'abcdef\nghijkl', text: 'body' });
  assert.equal(
    render(block, prefs({ markdown: true, showThinking: { maxWidth: 3 } })),
    '_思考（共2行）_\n> abc...\n> ghi...\n\n---\n\nbody',
  );
});

test('A33 thinking line count drops blank edge lines and keeps inner blank lines', () => {
  // 首尾空白行不算行也不显示；中间空行计入行数。
  assert.equal(
    render(assistant({ reasoningText: '\n\na\n\nb\n  \n\n', text: 't' }), prefs()),
    `[思考（共3行）]\na\n\nb\n${SEP}\nt`,
  );
  // CRLF 与末尾换行同口径。
  assert.equal(
    render(assistant({ reasoningText: 'a\r\n\r\nb\r\n', text: 't' }), prefs()),
    `[思考（共3行）]\na\n\nb\n${SEP}\nt`,
  );
});

test('A34 whitespace-only thinking has no thinking section', () => {
  assert.equal(render(assistant({ reasoningText: '\n  \n\t\n', text: 't' }), prefs()), 't');
  assert.equal(
    render({ kind: 'attempt', reasoningText: '\n \n', text: '' } as unknown as AttemptBlock, prefs()),
    '[WARNING: 非完整块] assistant/attempt',
  );
});

test('A35 thinking header omits the note when the limit cuts nothing', () => {
  assert.equal(
    render(assistant({ reasoningText: 'a\nb', text: 't' }), prefs({ showThinking: { maxLines: 2 } })),
    `[思考（共2行）]\na\nb\n${SEP}\nt`,
  );
  assert.equal(
    render(assistant({ reasoningText: 'a\nb\nc', text: 't' }), prefs({ showThinking: { maxLines: -1 } })),
    `[思考（共3行）]\na\nb\nc\n${SEP}\nt`,
  );
});

test('A36 inner blank lines use the line budget', () => {
  assert.equal(
    render(assistant({ reasoningText: 'a\n\nb\nc', text: 't' }), prefs({ showThinking: { maxLines: 3 } })),
    `[思考（共4行，仅显示前3行）]\na\n\nb\n${SEP}\nt`,
  );
});

test('A37 markdown thinking header reports the omission', () => {
  const limited = prefs({ markdown: true, showThinking: { maxLines: 1 } });
  assert.equal(
    render(assistant({ reasoningText: 'a\nb', text: 'body' }), limited),
    '_思考（共2行，仅显示前1行）_\n> a\n\n---\n\nbody',
  );
  assert.equal(
    render(assistant({ reasoningText: 'a\nb', thinkingMs: 5000, text: 'body' }), limited),
    '_思考（共2行，仅显示前1行） · 5s_\n> a\n\n---\n\nbody',
  );
});

test('A38 markdown thinking header reports zero shown lines and no content follows', () => {
  const hidden = prefs({ markdown: true, showThinking: { maxLines: 0 } });
  assert.equal(
    render(assistant({ reasoningText: 'a\nb', text: 'body' }), hidden),
    '_思考（共2行，仅显示前0行）_\n\n---\n\nbody',
  );
  assert.equal(render(assistant({ reasoningText: 'a\nb\nc' }), hidden), '_思考（共3行，仅显示前0行）_');
});

test('A32 body text is still capped by textResultsLineWidth', () => {
  const block = assistant({ reasoningText: 'r'.repeat(12), text: 'x'.repeat(12) });
  assert.equal(
    render(block, prefs({ textResultsLineWidth: 10 })),
    `[思考（共1行）]\n${'r'.repeat(12)}\n${SEP}\n${'x'.repeat(10)}...`,
  );
});

test('A26b leading/trailing whitespace-only lines are trimmed', () => {
  assert.equal(render(assistant({ text: '\n  \nhello\n ' }), prefs()), 'hello');
});

test('A25 empty separator behaves like a blank line', () => {
  const block = assistant({ reasoningText: 'r', text: 't' });
  assert.equal(render(block, prefs({ separator: '' })), '[思考（共1行）]\nr\n\nt');
});

test('empty block and unknown kind render to empty string', () => {
  // @ts-expect-error 反例：空块（render 对 null 返回空串）
  assert.equal(render(null, prefs()), '');
  // @ts-expect-error 反例：未知 kind
  assert.equal(render({ kind: 'unknown' }, prefs()), '');
});

test('turn-end notice renders its fixed text verbatim', () => {
  assert.equal(render({ kind: 'turn-end', text: '[INFO: 回合已中断]' } as unknown as TurnEndBlock, prefs()), '[INFO: 回合已中断]');
});

const EH = '[WARNING: 非完整块] assistant/attempt';

test('E1 attempt renders the header first, then the assistant rendering', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: 'r', text: 't' } as unknown as AttemptBlock, prefs()),
    `${EH}\n[思考（共1行）]\nr\n${SEP}\nt`,
  );
});

test('E2 attempt with only thinking', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: 'r', text: '' } as unknown as AttemptBlock, prefs()),
    `${EH}\n[思考（共1行）]\nr`,
  );
});

test('E3 attempt with only thinking is header-only when thinking is off', () => {
  assert.equal(
    render(
      { kind: 'attempt', reasoningText: 'r', text: '' } as unknown as AttemptBlock,
      prefs({ showThinking: { enabled: false } }),
    ),
    EH,
  );
});

test('E4 attempt with only body', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: '', text: 't' } as unknown as AttemptBlock, prefs()),
    `${EH}\nt`,
  );
});

test('E5 attempt thinking lines are limited and the header reports the omission', () => {
  assert.equal(
    render(
      { kind: 'attempt', reasoningText: 'r1\nr2', text: 't' } as unknown as AttemptBlock,
      prefs({ showThinking: { maxLines: 1 } }),
    ),
    `${EH}\n[思考（共2行，仅显示前1行）]\nr1\n${SEP}\nt`,
  );
});

test('E6 whitespace-only attempt body still emits the header', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: '', text: '  \n ' } as unknown as AttemptBlock, prefs()),
    EH,
  );
});

test('E7 already joined multi-block attempt text is preserved', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: 'r\n(block2)', text: '' } as unknown as AttemptBlock, prefs()),
    `${EH}\n[思考（共2行）]\nr\n(block2)`,
  );
});

test('E8 zero thinking lines with only thinking keeps the thinking header', () => {
  assert.equal(
    render(
      { kind: 'attempt', reasoningText: 'r', text: '' } as unknown as AttemptBlock,
      prefs({ showThinking: { maxLines: 0 } }),
    ),
    `${EH}\n[思考（共1行，仅显示前0行）]`,
  );
});

test('E9 markdown attempt separates the header with a blank line', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: '', text: 't' } as unknown as AttemptBlock, prefs({ markdown: true })),
    `${EH}\n\nt`,
  );
});

test('E10 empty attempt is never empty', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: '', text: '' } as unknown as AttemptBlock, prefs()),
    EH,
  );
});

test('E11 markdown attempt reports a limited thinking section', () => {
  const limited = prefs({ markdown: true, showThinking: { maxLines: 1 } });
  assert.equal(
    render({ kind: 'attempt', reasoningText: 'r1\nr2\nr3', text: '' } as unknown as AttemptBlock, limited),
    `${EH}\n\n_思考（共3行，仅显示前1行）_\n> r1`,
  );
  assert.equal(
    render({ kind: 'attempt', reasoningText: 'r1\nr2\nr3', text: 't' } as unknown as AttemptBlock, limited),
    `${EH}\n\n_思考（共3行，仅显示前1行）_\n> r1\n\n---\n\nt`,
  );
});

test('questionnaire tool is never rendered as a normal card', () => {
  const block = {
    kind: 'tool',
    name: 'ask_user_question',
    argsRaw: '{}',
    result: { text: 'answer', isError: false },
  } as unknown as ToolBlock;
  assert.equal(render(block, prefs()), '');
});

test('questionnaire segment inside A is skipped', () => {
  const block = assistant({
    text: 'ok',
    segments: [{
      callId: 'question',
      name: 'ask_user_question',
      argsRaw: '{}',
      result: { text: 'answer', isError: false },
    }],
  });
  assert.equal(render(block, prefs()), 'ok');
});
