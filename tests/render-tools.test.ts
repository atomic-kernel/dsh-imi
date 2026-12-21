import test from 'node:test';
import assert from 'node:assert/strict';

import { renderText as render } from './render-helpers.js';
import type { AssistantBlock, AsyncBlock, ResultBlock, ToolBlock, ToolResult, UnexpectedBlock } from '../src/output/blocks.js';
import type { RenderPrefs } from '../src/output/render.js';

// 块字面量/工厂只带 render 读取的字段（B/C/E/N 缺 id/metrics/timer/done，由 machine 填充、render 不读），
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
  textResultsLineWidth,
  separator,
  markdown,
}: Partial<RenderPrefs> = {}): RenderPrefs {
  return {
    ...DEFAULT_PREFS,
    showTools: { ...DEFAULT_PREFS.showTools, ...showTools },
    showToolsResult: { ...DEFAULT_PREFS.showToolsResult, ...showToolsResult },
    argsLineWidth: argsLineWidth ?? DEFAULT_PREFS.argsLineWidth,
    toolResultsLineWidth: toolResultsLineWidth ?? DEFAULT_PREFS.toolResultsLineWidth,
    textResultsLineWidth: textResultsLineWidth ?? DEFAULT_PREFS.textResultsLineWidth,
    separator: separator ?? DEFAULT_PREFS.separator,
    markdown: markdown ?? DEFAULT_PREFS.markdown,
  };
}

/** 假 B 块：缺 id/metrics/timer/done（render 不读）；result 省略 = 没并入结果的调用。 */
function tool(name: string, argsRaw: string, result?: ToolResult): ToolBlock {
  return { kind: 'tool', name, argsRaw, result } as unknown as ToolBlock;
}

/** 假 C 块：缺 id/metrics（render 不读）。 */
function resultBlock(name: string, result: ToolResult): ResultBlock {
  return { kind: 'result', name, result } as unknown as ResultBlock;
}

const READ_ENVELOPE = '<path>/a.txt</path>\n<type>file</type>\n<content>\n1: hi\n</content>';
const WRITE_ENVELOPE = '<path>/w.txt</path>\n<type>file</type>\n<content>\nUpdated file\n</content>';
const EDIT_ENVELOPE = '<path>/e.txt</path>\n<type>file</type>\n<content>\nchanged\n</content>';

test('B1 bash multiline command is line-limited', () => {
  const block = tool('bash', '{"command":"echo a\\necho b"}', { text: 'a\nb', isError: false });
  assert.equal(render(block, prefs()), '[bash] (echo a\n...)\na\nb');
});

test('B2 zero command lines hides parameters without parentheses', () => {
  const block = tool('bash', '{"command":"echo a\\necho b"}', { text: 'a\nb', isError: false });
  assert.equal(render(block, prefs({ showTools: { maxArgLines: 0 } })), '[bash]\na\nb');
});

test('B3 unlimited command lines', () => {
  const block = tool('bash', '{"command":"echo a\\necho b"}', { text: 'a\nb', isError: false });
  assert.equal(
    render(block, prefs({ showTools: { maxArgLines: -1 } })),
    '[bash] (echo a\necho b)\na\nb',
  );
});

test('B4 invalid bash args fall back to collapsed raw args', () => {
  const block = tool('bash', '{oops', { text: 'ok', isError: false });
  assert.equal(render(block, prefs()), '[bash] ({oops)\nok');
});

test('B5 explicit empty bash command shows empty parentheses', () => {
  const block = tool('bash', '{"command":""}', undefined);
  assert.equal(render(block, prefs()), '[bash] ()');
});

test('B5b maxArgLines < -1 is defensively treated as unlimited', () => {
  const block = tool('bash', '{"command":"l1\\nl2\\nl3"}', undefined);
  assert.equal(
    render(block, prefs({ showTools: { maxArgLines: -2 } })),
    '[bash] (l1\nl2\nl3)',
  );
});

test('B5c bash command CRLF is normalized to LF', () => {
  const block = tool('bash', '{"command":"a\\r\\nb"}', undefined);
  assert.equal(
    render(block, prefs({ showTools: { maxArgLines: -1 } })),
    '[bash] (a\nb)',
  );
});

test('B6 empty bash result shows the no-output placeholder', () => {
  const block = tool('bash', '{"command":"echo hi"}', { text: '  \n', isError: false });
  assert.equal(render(block, prefs()), '[bash] (echo hi)\n(no output)');
});

test('B7 read file path prefers result meta path', () => {
  const block = tool('read', '{"file_path":"b.txt"}', {
    text: READ_ENVELOPE,
    isError: false,
    meta: { path: '/a.txt' },
  });
  assert.equal(render(block, prefs()), '[read] /a.txt\n1: hi');
});

test('B8 read file path falls back to the envelope path', () => {
  const block = tool('read', '{"file_path":"b.txt"}', { text: READ_ENVELOPE, isError: false });
  assert.equal(render(block, prefs()), '[read] /a.txt\n1: hi');
});

test('B9 read file path falls back to args when no result path exists', () => {
  const block = tool('read', '{"file_path":"b.txt"}', { text: 'raw text', isError: false });
  assert.equal(render(block, prefs()), '[read] b.txt\nraw text');
});

test('B10 read without any path falls back to generic args display', () => {
  const block = tool('read', '{}', { text: 'raw text', isError: false });
  assert.equal(render(block, prefs()), '[read] ({})\nraw text');
});

test('B10b a non-envelope body does not supply the file path', () => {
  const block = tool('read', '{"file_path":"/real"}', {
    text: 'before <path>/fake</path> after',
    isError: false,
  });
  assert.equal(render(block, prefs()), '[read] /real\nbefore <path>/fake</path> after');
});

test('B11 empty read result uses the no-output placeholder', () => {
  const block = tool('read', '{"file_path":"/a.txt"}', { text: '', isError: false });
  assert.equal(render(block, prefs()), '[read] /a.txt\n(no output)');
});

test('B12 write strips the host envelope', () => {
  const block = tool('write', '{"file_path":"/w.txt"}', {
    text: WRITE_ENVELOPE,
    isError: false,
    meta: { path: '/w.txt' },
  });
  assert.equal(render(block, prefs()), '[write] /w.txt\nUpdated file');
});

test('B13 empty write result has no confirmation', () => {
  const block = tool('write', '{"file_path":"/w.txt"}', { text: '', isError: false });
  assert.equal(render(block, prefs()), '[write] /w.txt');
});

test('B14 edit result is plain text', () => {
  const block = tool('edit', '{"file_path":"/a"}', {
    text: 'The file /a has been updated successfully.',
    isError: false,
  });
  assert.equal(
    render(block, prefs()),
    '[edit] /a\nThe file /a has been updated successfully.',
  );
});

test('B14b edit does not parse a synthetic host envelope', () => {
  const block = tool('edit', '{"file_path":"/e.txt"}', {
    text: EDIT_ENVELOPE,
    isError: false,
  });
  // edit 的结果不是信封（edit.md §1）：文件名取参数，整段宿主正文作为成功句。
  assert.equal(render(block, prefs()), `[edit] /e.txt\n${EDIT_ENVELOPE}`);
});

test('B15 empty edit result has no success sentence', () => {
  const block = tool('edit', '{"file_path":"/e.txt"}', { text: '', isError: false });
  assert.equal(render(block, prefs()), '[edit] /e.txt');
});

test('B16 file path is truncated by argsLineWidth', () => {
  const path = `/${'a'.repeat(20)}`;
  const block = tool('read', JSON.stringify({ file_path: path }), { text: 'x', isError: false });
  assert.equal(
    render(block, prefs({ argsLineWidth: 10 })),
    `[read] ${'/' + 'a'.repeat(9)}...\nx`,
  );
});

test('B16b bash command line truncation boundary is max-1/max/max+1', () => {
  const p = prefs({ argsLineWidth: 10 });
  const line9 = 'a'.repeat(9);
  const line10 = 'a'.repeat(10);
  const line11 = 'a'.repeat(11);
  assert.equal(render(tool('bash', JSON.stringify({ command: line9 }), undefined), p), `[bash] (${line9})`);
  assert.equal(render(tool('bash', JSON.stringify({ command: line10 }), undefined), p), `[bash] (${line10})`);
  assert.equal(render(tool('bash', JSON.stringify({ command: line11 }), undefined), p), `[bash] (${line10}...)`);
});

test('B16c generic args truncation boundary is max-1/max/max+1', () => {
  const p = prefs({ argsLineWidth: 10 });
  const arg9 = 'a'.repeat(9);
  const arg10 = 'a'.repeat(10);
  const arg11 = 'a'.repeat(11);
  assert.equal(render(tool('foo', arg9, undefined), p), `[foo] (${arg9})`);
  assert.equal(render(tool('foo', arg10, undefined), p), `[foo] (${arg10})`);
  assert.equal(render(tool('foo', arg11, undefined), p), `[foo] (${arg10}...)`);
});

test('B17 generic args are whitespace-collapsed', () => {
  const block = tool('foo', '{ "a": 1,\n "b": 2 }', { text: 'out', isError: false });
  assert.equal(render(block, prefs()), '[foo] ({"a": 1, "b": 2})\nout');
});

test('B18 empty generic args use parentheses', () => {
  assert.equal(render(tool('foo', '', undefined), prefs()), '[foo] ()');
  assert.equal(render(tool('foo', '""', undefined), prefs()), '[foo] ()');
  assert.equal(render(tool('foo', '""', undefined), prefs({ markdown: true })), '**foo**()');
});

test('B19 empty object is not an empty argument', () => {
  assert.equal(render(tool('foo', '{}', undefined), prefs()), '[foo] ({})');
  assert.equal(render(tool('foo', '{}', undefined), prefs({ markdown: true })), '**foo**(`{}`)');
});

test('B20 generic error uses the normal header plus the error marker', () => {
  const block = tool('foo', '{"x":1}', {
    text: 'ignored',
    isError: true,
    error: { name: 'ToolError', code: 'EACCES', reason: 'denied' },
  });
  assert.equal(
    render(block, prefs()),
    '[foo] ({"x":1})\n[工具执行失败]\nToolError: EACCES — denied',
  );
});

test('B20b error reason is optional', () => {
  const block = tool('foo', '{"x":1}', {
    text: '',
    isError: true,
    error: { name: 'ToolError', code: 'EACCES' },
  });
  assert.equal(render(block, prefs()), '[foo] ({"x":1})\n[工具执行失败]\nToolError: EACCES');
});

test('B21 missing error fields fall back to result text', () => {
  const block = tool('foo', '{"x":1}', { text: 'boom', isError: true, error: { name: 'X' } });
  assert.equal(render(block, prefs()), '[foo] ({"x":1})\n[工具执行失败]\nboom');
});

test('B22 empty error result uses the unknown-error placeholder', () => {
  const block = tool('foo', '{"x":1}', { text: '', isError: true });
  assert.equal(render(block, prefs()), '[foo] ({"x":1})\n[工具执行失败]\n（未知错误）');
});

test('B23 generic success with empty output shows only the header', () => {
  const block = tool('foo', '{"x":1}', { text: '  \n', isError: false });
  assert.equal(render(block, prefs()), '[foo] ({"x":1})');
});

test('B24 filtered call is empty', () => {
  const block = tool('bash', '{"command":"echo hi"}', { text: 'hi', isError: false });
  assert.equal(render(block, prefs({ showTools: { pattern: /^read$/ } })), '');
});

test('B25 filtered result leaves only the call header', () => {
  const block = tool('bash', '{"command":"echo hi"}', { text: 'hi', isError: false });
  assert.equal(
    render(block, prefs({ showToolsResult: { pattern: /^read$/ } })),
    '[bash] (echo hi)',
  );
});

test('B25b filtered result hides the error marker too', () => {
  const block = tool('foo', '{"x":1}', {
    text: 'ignored',
    isError: true,
    error: { name: 'ToolError', code: 'EACCES' },
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { pattern: /^read$/ } })),
    '[foo] ({"x":1})',
  );
});

test('B25c specialized error with filtered result shows only its call header', () => {
  const block = tool('bash', '{"command":"echo hi"}', {
    text: 'ignored',
    isError: true,
    error: { name: 'ToolError', code: 'EACCES' },
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { pattern: /^read$/ } })),
    '[bash] (echo hi)',
  );
});

test('B26 result line truncation keeps first N lines and appends ellipsis', () => {
  const block = tool('bash', '{"command":"echo hi"}', {
    text: 'l1\nl2\nl3',
    isError: false,
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 2 } })),
    '[bash] (echo hi)\nl1\nl2\n...',
  );
});

test('B27 long result lines are capped at toolResultsLineWidth', () => {
  const long = 'x'.repeat(1200);
  const block = tool('bash', '{"command":"echo hi"}', { text: long, isError: false });
  assert.equal(render(block, prefs()), `[bash] (echo hi)\n${'x'.repeat(500)}...`);
  assert.equal(
    render(block, prefs({ toolResultsLineWidth: 10 })),
    `[bash] (echo hi)\n${'x'.repeat(10)}...`,
  );
});

test('B28 zero result lines leaves only the header', () => {
  const block = tool('bash', '{"command":"echo hi"}', { text: 'hi', isError: false });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[bash] (echo hi)',
  );
});

test('B29 bash status lines stay outside the budget and exit 0 is hidden', () => {
  const p = prefs({ showToolsResult: { maxResultLines: 2 } });
  assert.equal(
    render(tool('bash', '{"command":"c"}', { text: 'a\nb\nc\n[exit code: 1]', isError: false }), p),
    '[bash] (c)\na\nb\n...\n[exit code: 1]',
  );
  assert.equal(
    render(tool('bash', '{"command":"c"}', { text: 'a\n[exit code: 0]', isError: false }), p),
    '[bash] (c)\na',
  );
});

test('B30 bash stdout/stderr split uses the last [stderr] line', () => {
  const result = { text: 'out\n[stderr]\nerr\n[exit code: 1]', isError: false };
  assert.equal(
    render(tool('bash', '{"command":"c"}', result), prefs()),
    '[bash] (c)\nout\n[stderr]\nerr\n[exit code: 1]',
  );
});

test('B31 bash stderr-only output keeps the marker first', () => {
  const result = { text: '[stderr]\nerr', isError: false };
  assert.equal(render(tool('bash', '{"command":"c"}', result), prefs()), '[bash] (c)\n[stderr]\nerr');
});

test('B32 bash empty stderr drops the marker', () => {
  const result = { text: 'out\n[stderr]\n', isError: false };
  assert.equal(render(tool('bash', '{"command":"c"}', result), prefs()), '[bash] (c)\nout');
});

test('B33 bash odd budget follows the documented ceil/borrow semantics', () => {
  const text = 's1\ns2\ns3\n[stderr]\ne1\ne2\ne3';
  const expected = '[bash] (c)\ns1\ns2\n...\n[stderr]\ne1\ne2\n...';
  assert.equal(
    render(tool('bash', '{"command":"c"}', { text, isError: false }), prefs({ showToolsResult: { maxResultLines: 3 } })),
    expected,
  );
});

test('B34 bash unused quota is borrowed by the other stream', () => {
  const stderr = Array.from({ length: 30 }, (_, i) => `e${i + 1}`).join('\n');
  const text = `only-stdout\n[stderr]\n${stderr}`;
  const lines = render(
    tool('bash', '{"command":"c"}', { text, isError: false }),
    prefs({ showToolsResult: { maxResultLines: 20 } }),
  ).split('\n');
  // header, stdout, [stderr], 19 stderr lines, ellipsis
  assert.equal(lines[0], '[bash] (c)');
  assert.equal(lines[1], 'only-stdout');
  assert.equal(lines[2], '[stderr]');
  assert.equal(lines.at(-1), '...');
  assert.equal(lines.length, 1 + 1 + 1 + 19 + 1);
});

test('B35 bash unlimited result keeps all lines but still truncates width', () => {
  const long = 'x'.repeat(20);
  const result = { text: `${long}\ne1`, isError: false };
  assert.equal(
    render(
      tool('bash', '{"command":"c"}', result),
      prefs({ showToolsResult: { maxResultLines: -1 }, toolResultsLineWidth: 10 }),
    ),
    `[bash] (c)\n${'x'.repeat(10)}...\ne1`,
  );
});

test('B36 bash zero results keep status only and never show (no output)', () => {
  const p = prefs({ showToolsResult: { maxResultLines: 0 } });
  assert.equal(
    render(tool('bash', '{"command":"c"}', { text: 'out\n[exit code: 1]', isError: false }), p),
    '[bash] (c)\n[exit code: 1]',
  );
  assert.equal(
    render(tool('bash', '{"command":"c"}', { text: '', isError: false }), p),
    '[bash] (c)',
  );
});

test('B37 bash errors do not split stderr or strip status lines', () => {
  const result = {
    text: 'out\n[stderr]\nerr\n[exit code: 1]',
    isError: true,
  };
  assert.equal(
    render(tool('bash', '{"command":"c"}', result), prefs()),
    '[bash] (c)\n[工具执行失败]\nout\n[stderr]\nerr\n[exit code: 1]',
  );
});

test('B38 write/edit diff lines use -/+ before the confirmation; oldText null only adds +', () => {
  const write = tool('write', '{"file_path":"/w"}', {
    text: WRITE_ENVELOPE,
    isError: false,
    meta: { path: '/w', diffs: [{ path: '/w', oldText: 'old', newText: 'new' }] },
  });
  assert.equal(render(write, prefs()), '[write] /w\n-old\n+new\nUpdated file');

  const edit = tool('edit', '{"file_path":"/e"}', {
    text: 'The file /e has been updated successfully.',
    isError: false,
    meta: { diffs: [{ path: '/e', oldText: null, newText: 'a\nb' }] },
  });
  assert.equal(
    render(edit, prefs()),
    '[edit] /e\n+a\n+b\nThe file /e has been updated successfully.',
  );
});

test('B39 write create with empty diffs shows the host text only', () => {
  const block = tool('write', '{"file_path":"/w"}', {
    text: '<path>/w</path>\n<type>file</type>\n<content>\nCreated file\n</content>',
    isError: false,
    meta: { path: '/w', diffs: [] },
  });
  assert.equal(render(block, prefs()), '[write] /w\nCreated file');
});

test('B40 diff budget limits diff lines only; the success sentence stays', () => {
  const block = tool('edit', '{"file_path":"/e"}', {
    text: 'updated',
    isError: false,
    meta: { diffs: [{ path: '/e', oldText: 'a\nb', newText: 'c' }] },
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 2 } })),
    '[edit] /e\n-a\n-b\n...\nupdated',
  );
});

test('B41 zero result lines keeps the write/edit host text', () => {
  const block = tool('write', '{"file_path":"/w"}', {
    text: 'Created file',
    isError: false,
    meta: { diffs: [{ path: '/w', oldText: null, newText: 'x' }] },
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[write] /w\nCreated file',
  );
});

test('B42 multiple diffs are concatenated in order', () => {
  const block = tool('edit', '{"file_path":"/e"}', {
    text: 'updated',
    isError: false,
    meta: {
      diffs: [
        { path: '/e', oldText: 'a', newText: 'b' },
        { path: '/e', oldText: null, newText: 'c' },
      ],
    },
  });
  assert.equal(render(block, prefs()), '[edit] /e\n-a\n+b\n+c\nupdated');
});

test('B43 markdown call/result/rules', () => {
  const p = prefs({ markdown: true });
  assert.equal(
    render(tool('bash', '{"command":"echo hi"}', { text: 'hi', isError: false }), p),
    '**bash**(`echo hi`)\n\n````text\nhi\n````',
  );
  // 行数为 1 且命令多行：markdown 只显示第一行（inline code），不追加 `...`。
  assert.equal(
    render(tool('bash', '{"command":"echo a\\necho b"}', undefined), p),
    '**bash**(`echo a`)',
  );
  // 行数大于等于 2 或不限制时保持 fence 形式；第一行超宽时行尾的 `...` 保留。
  assert.equal(
    render(tool('bash', '{"command":"l1\\nl2\\nl3"}', undefined), prefs({ markdown: true, showTools: { maxArgLines: 2 } })),
    '**bash**\n\n````bash\nl1\nl2\n...\n````',
  );
  assert.equal(
    render(tool('bash', '{"command":"echo a\\necho b"}', undefined), prefs({ markdown: true, showTools: { maxArgLines: -1 } })),
    '**bash**\n\n````bash\necho a\necho b\n````',
  );
  assert.equal(
    render(tool('bash', `{"command":"${'x'.repeat(151)}"}`, undefined), p),
    `**bash**(\`${'x'.repeat(150)}...\`)`,
  );
  assert.equal(
    render(tool('bash', '{"command":"echo a"}', undefined), prefs({ markdown: true, showTools: { maxArgLines: 0 } })),
    '**bash**',
  );
  assert.equal(render(tool('bash', '{"command":""}', undefined), p), '**bash**()');
  assert.equal(render(tool('foo', '', undefined), p), '**foo**()');
  assert.equal(render(tool('foo', '{"x":1}', undefined), p), '**foo**(`{"x":1}`)');
});

test('B44 markdown bash status lines sit outside the fence', () => {
  const result = { text: 'out\n[stderr]\nerr\n[exit code: 1]', isError: false };
  assert.equal(
    render(tool('bash', '{"command":"c"}', result), prefs({ markdown: true })),
    '**bash**(`c`)\n\n````text\nout\n[stderr]\nerr\n````\n\n`[exit code: 1]`',
  );
});

test('B45 markdown zero results keep a blank line before status', () => {
  assert.equal(
    render(
      tool('bash', '{"command":"c"}', { text: 'out\n[exit code: 1]', isError: false }),
      prefs({ markdown: true, showToolsResult: { maxResultLines: 0 } }),
    ),
    '**bash**(`c`)\n\n`[exit code: 1]`',
  );
  assert.equal(
    render(
      tool('bash', '{"command":"c"}', { text: 'out', isError: false }),
      prefs({ markdown: true, showToolsResult: { maxResultLines: 0 } }),
    ),
    '**bash**(`c`)',
  );
});

test('B46 markdown read/write/edit/error fences', () => {
  const p = prefs({ markdown: true });
  const read = tool('read', '{"file_path":"/a.txt"}', { text: READ_ENVELOPE, isError: false });
  assert.equal(
    render(read, p),
    '**read**(`/a.txt`)\n\n````text\n1: hi\n````',
  );

  const write = tool('write', '{"file_path":"/w"}', {
    text: WRITE_ENVELOPE,
    isError: false,
    meta: { path: '/w', diffs: [{ path: '/w', oldText: 'old', newText: 'new' }] },
  });
  assert.equal(
    render(write, p),
    '**write**(`/w`)\n\n````diff\n-old\n+new\n````\n\n`Updated file`',
  );

  const error = tool('foo', '{"x":1}', { text: 'boom', isError: true });
  assert.equal(
    render(error, p),
    '**foo**(`{"x":1}`)\n\n**工具执行失败**\n\n````text\nboom\n````',
  );
});

test('B47 markdown empty output lives inside the text fence', () => {
  assert.equal(
    render(tool('read', '{"file_path":"/a"}', { text: '', isError: false }), prefs({ markdown: true })),
    '**read**(`/a`)\n\n````text\n(no output)\n````',
  );
});

test('B48 markdown diff budget keeps the ellipsis inside the diff fence', () => {
  const block = tool('edit', '{"file_path":"/e"}', {
    text: 'updated',
    isError: false,
    meta: { diffs: [{ path: '/e', oldText: 'a\nb', newText: 'c' }] },
  });
  assert.equal(
    render(block, prefs({ markdown: true, showToolsResult: { maxResultLines: 2 } })),
    '**edit**(`/e`)\n\n````diff\n-a\n-b\n...\n````\n\n`updated`',
  );
});

test('B49 read zero result lines leaves only the header', () => {
  const block = tool('read', '{"file_path":"/a.txt"}', { text: READ_ENVELOPE, isError: false });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[read] /a.txt',
  );
});

test('B50 error zero result lines keeps the header and marker only', () => {
  const block = tool('foo', '{"x":1}', {
    text: 'boom',
    isError: true,
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[foo] ({"x":1})\n[工具执行失败]',
  );
});

test('B51 mid-body truncation notice stays in the stream and consumes budget', () => {
  const result = {
    text: 'out\n[output truncated; full output: /tmp/x]\n[stderr]\nerr\n[exit code: 1]',
    isError: false,
  };
  assert.equal(
    render(tool('bash', '{"command":"c"}', result), prefs()),
    '[bash] (c)\nout\n[output truncated; full output: /tmp/x]\n[stderr]\nerr\n[exit code: 1]',
  );
});

test('B52 no bash command takes precedence over maxArgLines=0', () => {
  const block = tool('bash', '{"command":""}', undefined);
  assert.equal(render(block, prefs({ showTools: { maxArgLines: 0 } })), '[bash] ()');
  assert.equal(
    render(block, prefs({ showTools: { maxArgLines: 0 }, markdown: true })),
    '**bash**()',
  );
});

test('B53 diff empty lines are skipped, including whitespace-only texts', () => {
  const block = tool('edit', '{"file_path":"/e"}', {
    text: 'updated',
    isError: false,
    meta: {
      diffs: [
        { path: '/e', oldText: '\n', newText: '\n' },
        { path: '/e', oldText: 'a\n\nb', newText: 'c\n\nd' },
      ],
    },
  });
  assert.equal(render(block, prefs()), '[edit] /e\n-a\n-b\n+c\n+d\nupdated');
});

test('B54 error detection also accepts result.error without isError', () => {
  const block = tool('foo', '{"x":1}', {
    text: 'ignored',
    isError: false,
    error: { name: 'ToolError', code: 'EACCES', reason: 'denied' },
  });
  assert.equal(
    render(block, prefs()),
    '[foo] ({"x":1})\n[工具执行失败]\nToolError: EACCES — denied',
  );
});

test('B55 glob uses the search title and structured paths', () => {
  const block = tool('glob', '{"pattern":"**/*.ts","path":"src"}', {
    text: 'src/a.ts\nsrc/b.ts',
    isError: false,
    meta: { shape: 'paths', paths: ['src/a.ts', 'src/b.ts'], truncated: false, total: 2 },
  });
  assert.equal(
    render(block, prefs()),
    '[glob] **/*.ts in src\nsrc/a.ts\nsrc/b.ts',
  );
});

test('B56 glob shows the pre-cap total and falls back to text without meta', () => {
  const capped = tool('glob', '{"pattern":"**/*.ts"}', {
    text: 'a.ts\nb.ts',
    isError: false,
    meta: { shape: 'paths', paths: ['a.ts', 'b.ts'], truncated: true, total: 42 },
  });
  assert.equal(
    render(capped, prefs()),
    '[glob] **/*.ts\na.ts\nb.ts\n... (42 total)',
  );
  assert.equal(
    render(capped, prefs({ showToolsResult: { maxResultLines: 1 } })),
    '[glob] **/*.ts\na.ts\n... (42 total)',
  );

  const fallback = tool('glob', '{"pattern":"**/*.ts"}', {
    text: 'No files found',
    isError: false,
  });
  assert.equal(render(fallback, prefs()), '[glob] **/*.ts\nNo files found');
});

test('B57 grep uses the search title and grouped matches', () => {
  const block = tool('grep', '{"pattern":"TODO","path":"src","include":"*.ts"}', {
    text: 'Found 2 matches',
    isError: false,
    meta: {
      shape: 'matches',
      files: [
        { path: 'src/a.ts', matches: [{ lineNumber: 12, line: 'TODO x' }, { lineNumber: 15, line: 'TODO y' }] },
        { path: 'src/b.ts', matches: [{ lineNumber: 3, line: 'ok' }] },
      ],
      truncated: false,
      total: 3,
    },
  });
  assert.equal(
    render(block, prefs()),
    '[grep] TODO in src (*.ts)\nsrc/a.ts\n12: TODO x\n15: TODO y\nsrc/b.ts\n3: ok',
  );
});

test('B58 grep shows the pre-cap total and falls back to text without meta', () => {
  const capped = tool('grep', '{"pattern":"TODO"}', {
    text: 'Found 1 of 12 matches',
    isError: false,
    meta: {
      shape: 'matches',
      files: [{ path: 'a.ts', matches: [{ lineNumber: 1, line: 'TODO' }] }],
      truncated: true,
      total: 12,
    },
  });
  assert.equal(render(capped, prefs()), '[grep] TODO\na.ts\n1: TODO\n... (12 total)');

  const fallback = tool('grep', '{"pattern":"TODO"}', {
    text: 'No matches found',
    isError: false,
  });
  assert.equal(render(fallback, prefs()), '[grep] TODO\nNo matches found');
});

test('B59 present uses the delivery count and resolved paths with descriptions', () => {
  const block = tool(
    'present',
    '{"files":[{"path":"a.pdf","description":"报告"},{"path":"b.xlsx"}]}',
    { text: 'Presented /tmp/a.pdf\nPresented /tmp/b.xlsx', isError: false },
  );
  assert.equal(
    render(block, prefs()),
    '[present] 2 个文件\n/tmp/a.pdf — 报告\n/tmp/b.xlsx',
  );
});

test('B60 present C has no args but still formats the Presented paths', () => {
  const block = resultBlock('present', {
    text: 'Presented /tmp/a.pdf\nPresented /tmp/b.pdf',
    isError: false,
  });
  assert.equal(
    render(block, prefs()),
    '[工具结果] present\n/tmp/a.pdf\n/tmp/b.pdf',
  );
});

test('B61 glob/grep/present markdown fences have no call/result thematic break', () => {
  const glob = tool('glob', '{"pattern":"**/*.ts","path":"src"}', {
    text: 'src/a.ts',
    isError: false,
    meta: { shape: 'paths', paths: ['src/a.ts'], truncated: false, total: 1 },
  });
  assert.equal(
    render(glob, prefs({ markdown: true })),
    '**glob**(`**/*.ts in src`)\n\n````text\nsrc/a.ts\n````',
  );

  const present = tool(
    'present',
    '{"files":[{"path":"a.pdf"}]}',
    { text: 'Presented /tmp/a.pdf', isError: false },
  );
  assert.equal(
    render(present, prefs({ markdown: true })),
    '**present**(1 个文件)\n\n````text\n/tmp/a.pdf\n````',
  );
});

test('B62 glob/grep zero result lines leave only the header', () => {
  const glob = tool('glob', '{"pattern":"**/*.ts"}', {
    text: 'a.ts',
    isError: false,
    meta: { shape: 'paths', paths: ['a.ts'], truncated: false, total: 1 },
  });
  assert.equal(
    render(glob, prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[glob] **/*.ts',
  );

  const grep = tool('grep', '{"pattern":"TODO"}', {
    text: 'Found 1 match',
    isError: false,
    meta: {
      shape: 'matches',
      files: [{ path: 'a.ts', matches: [{ lineNumber: 1, line: 'TODO' }] }],
      truncated: false,
      total: 1,
    },
  });
  assert.equal(
    render(grep, prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[grep] TODO',
  );
});

test('B63 empty search meta falls back to the host empty-result text', () => {
  const glob = tool('glob', '{"pattern":"**/*.ts"}', {
    text: 'No files found',
    isError: false,
    meta: { shape: 'paths', paths: [], truncated: false, total: 0 },
  });
  assert.equal(render(glob, prefs()), '[glob] **/*.ts\nNo files found');

  const grep = tool('grep', '{"pattern":"TODO"}', {
    text: 'No matches found',
    isError: false,
    meta: { shape: 'matches', files: [], truncated: false, total: 0 },
  });
  assert.equal(render(grep, prefs()), '[grep] TODO\nNo matches found');
});

test('B64 present with mismatched result paths keeps the declared relative paths', () => {
  const block = tool(
    'present',
    '{"files":[{"path":"a.pdf","description":"报告"},{"path":"b.xlsx"}]}',
    { text: 'Presented /tmp/a.pdf', isError: false },
  );
  assert.equal(
    render(block, prefs()),
    '[present] 2 个文件\na.pdf — 报告\nb.xlsx',
  );
});

test('B65 job control call headers hide raw JSON', () => {
  assert.equal(
    render(tool('job_output', '{"job_id":"job-1","wait":true,"timeout_ms":30000}'), prefs()),
    '[job_output] job-1 (wait)',
  );
  assert.equal(
    render(tool('job_output', '{"job_id":"job-1","wait":false}'), prefs()),
    '[job_output] job-1',
  );
  assert.equal(
    render(tool('job_kill', '{"job_id":"job-1","reason":"no longer needed"}'), prefs()),
    '[job_kill] job-1',
  );
  assert.equal(render(tool('job_list', '{}'), prefs()), '[job_list]');
});

test('B66 job_output status stays outside the line budget', () => {
  const block = tool('job_output', '{"job_id":"job-1","wait":true}', {
    text: 'line1\nline2\nline3\n[status: completed]',
    isError: false,
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 2 } })),
    '[job_output] job-1 (wait)\nline1\nline2\n...\n[status: completed]',
  );
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[job_output] job-1 (wait)\n[status: completed]',
  );
});

test('B67 job_output keeps the truncation marker before the status', () => {
  const block = tool('job_output', '{"job_id":"job-1"}', {
    text: 'line1\n[output truncated]\n[status: failed, exit 1]',
    isError: false,
  });
  assert.equal(
    render(block, prefs()),
    '[job_output] job-1\nline1\n[output truncated]\n[status: failed, exit 1]',
  );
});

test('B68 job_output C keeps its status line', () => {
  const block = resultBlock('job_output', {
    text: 'line1\n[status: running, 3/10]',
    isError: false,
  });
  assert.equal(
    render(block, prefs()),
    '[工具结果] job_output\nline1\n[status: running, 3/10]',
  );
});

test('B69 job_list and job_kill keep the host result text', () => {
  assert.equal(
    render(tool('job_list', '{}', {
      text: 'job-1 [shell] running — npm test\njob-2 [subagent] completed — review',
      isError: false,
    }), prefs()),
    '[job_list]\njob-1 [shell] running — npm test\njob-2 [subagent] completed — review',
  );
  assert.equal(
    render(tool('job_kill', '{"job_id":"job-1"}', {
      text: 'job job-1 had already finished [status: completed]',
      isError: false,
    }), prefs()),
    '[job_kill] job-1\njob job-1 had already finished [status: completed]',
  );
});

test('B70 job markdown uses fences and keeps status outside the fence', () => {
  const output = tool('job_output', '{"job_id":"job-1","wait":true}', {
    text: 'out\n[status: running, 12%]',
    isError: false,
  });
  assert.equal(
    render(output, prefs({ markdown: true })),
    '**job_output**(`job-1 (wait)`)\n\n````text\nout\n````\n\n`[status: running, 12%]`',
  );
  assert.equal(
    render(tool('job_list', '{}', { text: '(no background jobs)', isError: false }), prefs({ markdown: true })),
    '**job_list**()\n\n````text\n(no background jobs)\n````',
  );
});

test('B71 markdown status lines use inline code one per line', () => {
  const bash = tool('bash', '{"command":"c"}', {
    text: 'out\n[output truncated; full output: /tmp/x]\n[sandbox: restricted]\n[exit code: 1]',
    isError: false,
  });
  assert.equal(
    render(bash, prefs({ markdown: true })),
    '**bash**(`c`)\n\n````text\nout\n````\n\n'
      + '`[output truncated; full output: /tmp/x]`\n`[sandbox: restricted]`\n`[exit code: 1]`',
  );

  const job = tool('job_output', '{"job_id":"job-1"}', {
    text: 'out\n[output truncated]\n[status: failed, exit 1]',
    isError: false,
  });
  assert.equal(
    render(job, prefs({ markdown: true })),
    '**job_output**(`job-1`)\n\n````text\nout\n````\n\n'
      + '`[output truncated]`\n`[status: failed, exit 1]`',
  );
});

// todo_write / apply_patch（docs/requirements/tools/todo_write.md、apply_patch.md）：
// 清单 / patch 行是输入内容，受 /show-tools-result 的正则与行数控制、每行截断 toolResultsLineWidth；
// 调用头受 /show-tools 控制（路径截断 argsLineWidth）。并入成功后的形状见 render-tools-content-a。
// 本文件基础偏好的 maxResultLines 是 20，钉住行数的断言都显式给出。

const TODOS = JSON.stringify({
  todos: [
    { content: '写测试', status: 'completed' },
    { content: '实现功能', status: 'in_progress' },
    { content: '更新文档', status: 'pending' },
  ],
});
const TODOS_ALL = '[todo_write] 3 项\n✓ 写测试\n● 实现功能\n○ 更新文档';

const PATCH = [
  '*** Begin Patch',
  '*** Update File: src/a.ts',
  '*** Move to: src/b.ts',
  '@@ class A {',
  ' context',
  '-old',
  '+new',
  '*** Add File: src/c.ts',
  '+created',
  '*** End Patch',
  '',
].join('\n');
const patchArgs = (input: string) => JSON.stringify({ input });
const PATCH_HEADER = '[apply_patch] src/a.ts, src/c.ts';
const PATCH_ALL = `${PATCH_HEADER}\nM src/a.ts\n context\n-old\n+new\nA src/c.ts\n+created`;

test('T1 todo_write header counts the raw todos and the list is line-limited by /show-tools-result', () => {
  assert.equal(
    render(tool('todo_write', TODOS, undefined), prefs({ showToolsResult: { maxResultLines: 1 } })),
    '[todo_write] 3 项\n✓ 写测试\n...',
  );
  assert.equal(
    render(tool('todo_write', TODOS, undefined), prefs({ showToolsResult: { maxResultLines: 2 } })),
    '[todo_write] 3 项\n✓ 写测试\n● 实现功能\n...',
  );
  assert.equal(render(tool('todo_write', TODOS, undefined), prefs({ showToolsResult: { maxResultLines: -1 } })), TODOS_ALL);
  assert.equal(render(tool('todo_write', TODOS, undefined), prefs({ showToolsResult: { maxResultLines: 0 } })), '[todo_write] 3 项');
  // 命令默认值 3 行：4 项时保留 3 行并追加 `...`。
  const four = JSON.stringify({ todos: ['a', 'b', 'c', 'd'].map(content => ({ content, status: 'pending' })) });
  assert.equal(
    render(tool('todo_write', four, undefined), prefs({ showToolsResult: { maxResultLines: 3 } })),
    '[todo_write] 4 项\n○ a\n○ b\n○ c\n...',
  );
  // /show-tools 的行数不再影响清单。
  assert.equal(
    render(tool('todo_write', TODOS, undefined), prefs({ showTools: { maxArgLines: 0 }, showToolsResult: { maxResultLines: -1 } })),
    TODOS_ALL,
  );
});

test('T2 todo_write skips invalid items but still counts them in the header', () => {
  const mixed = JSON.stringify({
    todos: [
      { content: 'a', status: 'pending' },
      { content: 1, status: 'pending' },
      { content: 'b', status: 'unknown' },
      { content: 'c' },
      { status: 'completed' },
      'junk',
      null,
    ],
  });
  assert.equal(
    render(tool('todo_write', mixed, undefined), prefs({ showToolsResult: { maxResultLines: -1 } })),
    '[todo_write] 7 项\n○ a',
  );
});

test('T3 todo_write with no renderable item shows only its header', () => {
  assert.equal(render(tool('todo_write', '{"todos":[]}', undefined), prefs()), '[todo_write] 0 项');
  assert.equal(render(tool('todo_write', '{"todos":[{"content":"a","status":"x"}]}', undefined), prefs()), '[todo_write] 1 项');
  assert.equal(render(tool('todo_write', '{"todos":[]}', undefined), prefs({ markdown: true })), '**todo_write**(0 项)');
});

test('T4 todo_write lines are truncated by toolResultsLineWidth, not argsLineWidth', () => {
  const long = JSON.stringify({ todos: [{ content: 'x'.repeat(11), status: 'pending' }] });
  assert.equal(
    render(tool('todo_write', long, undefined), prefs({ toolResultsLineWidth: 10 })),
    `[todo_write] 1 项\n○ ${'x'.repeat(8)}...`,
  );
  assert.equal(
    render(tool('todo_write', long, undefined), prefs({ argsLineWidth: 10 })),
    `[todo_write] 1 项\n○ ${'x'.repeat(11)}`,
  );
});

test('T5 todo_write without a todos array falls back to the generic args', () => {
  assert.equal(render(tool('todo_write', '{"todos":"x"}', undefined), prefs()), '[todo_write] ({"todos":"x"})');
  assert.equal(render(tool('todo_write', '{oops', undefined), prefs()), '[todo_write] ({oops)');
  assert.equal(render(tool('todo_write', '', undefined), prefs()), '[todo_write] ()');
  assert.equal(
    render(tool('todo_write', '{"todos":"x"}', undefined), prefs({ markdown: true })),
    '**todo_write**(`{"todos":"x"}`)',
  );
});

test('T6 todo_write markdown puts the list in a text fence', () => {
  assert.equal(
    render(tool('todo_write', TODOS, undefined), prefs({ markdown: true, showToolsResult: { maxResultLines: 1 } })),
    '**todo_write**(3 项)\n\n````text\n✓ 写测试\n...\n````',
  );
  assert.equal(
    render(tool('todo_write', TODOS, undefined), prefs({ markdown: true, showToolsResult: { maxResultLines: -1 } })),
    '**todo_write**(3 项)\n\n````text\n✓ 写测试\n● 实现功能\n○ 更新文档\n````',
  );
  assert.equal(
    render(tool('todo_write', TODOS, undefined), prefs({ markdown: true, showToolsResult: { maxResultLines: 0 } })),
    '**todo_write**(3 项)',
  );
});

test('T7 todo_write merged success puts the confirmation in the header; visibility follows /show-tools*', () => {
  const result = { text: 'Updated todo list: 1 pending, 1 in_progress, 1 completed.', isError: false };
  const merged = '[todo_write] Updated todo list: 1 pending, 1 in_progress, 1 completed.';
  // 并入成功：确认句进入调用头，不单独显示；清单受 /show-tools-result 的行数控制，调用头不受正则控制。
  assert.equal(
    render(tool('todo_write', TODOS, result), prefs({ showToolsResult: { maxResultLines: 0 } })),
    merged,
  );
  assert.equal(render(tool('todo_write', TODOS, result), prefs()), `${merged}\n✓ 写测试\n● 实现功能\n○ 更新文档`);
  assert.equal(render(tool('todo_write', TODOS, result), prefs({ showTools: { pattern: /^bash$/ } })), '');
  assert.equal(
    render(tool('todo_write', TODOS, result), prefs({ showToolsResult: { pattern: /^bash$/ } })),
    merged,
  );
  const error = { text: 'ignored', isError: true, error: { name: 'ToolError', code: 'EFAIL', reason: 'denied' } };
  // 并入失败：调用头是「N 项」、不显示清单；错误文本 = `name: code — reason` + 宿主正文各行（tools-and-rendering 失败规则）。
  assert.equal(
    render(tool('todo_write', TODOS, error), prefs()),
    '[todo_write] 3 项\n[工具执行失败]\nToolError: EFAIL — denied\nignored',
  );
});

test('T8 todo_write callId label and unexpected-call notice keep the list', () => {
  const block = { kind: 'tool', callId: 'c-7', name: 'todo_write', argsRaw: TODOS } as unknown as ToolBlock;
  assert.equal(render(block, prefs()), `[todo_write(callId: c-7)] ${TODOS_ALL.slice('[todo_write] '.length)}`);
  assert.equal(
    render(block, prefs({ markdown: true })),
    '**todo_write(callId: c-7)**(3 项)\n\n````text\n✓ 写测试\n● 实现功能\n○ 更新文档\n````',
  );
  const unexpected: UnexpectedBlock = { kind: 'unexpected', variant: 'call', callId: 'c-7', name: 'todo_write', argsRaw: TODOS };
  assert.equal(
    render(unexpected, prefs()),
    `[WARNING：非预期工具调用] todo_write(callId: c-7) ${TODOS_ALL.slice('[todo_write] '.length)}`,
  );
  // 非预期调用的正文不受 /show-tools-result 正则影响（行数仍取它）：正则不匹配时正文照常显示。
  assert.equal(
    render(unexpected, prefs({ showToolsResult: { pattern: /^bash$/ } })),
    `[WARNING：非预期工具调用] todo_write(callId: c-7) ${TODOS_ALL.slice('[todo_write] '.length)}`,
  );
  // 诊断文本 plain 与 markdown 同形。
  assert.equal(
    render(unexpected, prefs({ showToolsResult: { maxResultLines: -1 }, markdown: true })),
    `[WARNING：非预期工具调用] todo_write(callId: c-7) ${TODOS_ALL.slice('[todo_write] '.length)}`,
  );
});

test('P1 apply_patch header lists the targets; each file is a file line plus its diff lines, line-limited by /show-tools-result', () => {
  assert.equal(
    render(tool('apply_patch', patchArgs(PATCH), undefined), prefs({ showToolsResult: { maxResultLines: 1 } })),
    `${PATCH_HEADER}\nM src/a.ts\n...`,
  );
  assert.equal(render(tool('apply_patch', patchArgs(PATCH), undefined), prefs({ showToolsResult: { maxResultLines: -1 } })), PATCH_ALL);
  assert.equal(
    render(tool('apply_patch', patchArgs(PATCH), undefined), prefs({ showToolsResult: { maxResultLines: 0 } })),
    PATCH_HEADER,
  );
});

test('P2 apply_patch with more than three targets shows the file count', () => {
  const input = [
    '*** Begin Patch',
    '*** Add File: a.ts',
    '*** Delete File: b.ts',
    '*** Update File: c.ts',
    '*** Update File: d.ts',
    '@@',
    '+x',
    '*** End Patch',
  ].join('\n');
  assert.equal(render(tool('apply_patch', patchArgs(input), undefined), prefs()), '[apply_patch] 4 个文件\nA a.ts\nD b.ts\nM c.ts\nM d.ts\n+x');
  assert.equal(
    render(tool('apply_patch', patchArgs(input), undefined), prefs({ markdown: true })),
    '**apply_patch**(4 个文件)\n\n`A a.ts`\n\n`D b.ts`\n\n`M c.ts`\n\n`M d.ts`\n\n````diff\n+x\n````',
  );
});

test('P3 apply_patch needs no Begin/End Patch and stops listing targets at End Patch', () => {
  assert.equal(
    render(tool('apply_patch', patchArgs('*** Update File: a.ts\n+x'), undefined), prefs()),
    '[apply_patch] a.ts\nM a.ts\n+x',
  );
  const afterEnd = '*** Update File: a.ts\n+x\n*** End Patch\n*** Update File: b.ts';
  assert.equal(
    render(tool('apply_patch', patchArgs(afterEnd), undefined), prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[apply_patch] a.ts',
  );
});

test('P4 apply_patch without diff lines shows the file line only', () => {
  const input = '*** Begin Patch\n*** Add File: a.ts\n*** End Patch\n';
  assert.equal(render(tool('apply_patch', patchArgs(input), undefined), prefs()), '[apply_patch] a.ts\nA a.ts');
  assert.equal(
    render(tool('apply_patch', patchArgs(input), undefined), prefs({ markdown: true })),
    '**apply_patch**(`a.ts`)\n\n`A a.ts`',
  );
});

test('P5 apply_patch paths are truncated by argsLineWidth and body lines by toolResultsLineWidth', () => {
  const path = `src/${'a'.repeat(20)}.ts`;
  const input = `*** Update File: ${path}\n-${'x'.repeat(20)}`;
  // 调用头里的路径仍按 argsLineWidth；patch 行按结果宽度，不再受 argsLineWidth 影响。
  assert.equal(
    render(tool('apply_patch', patchArgs(input), undefined), prefs({ argsLineWidth: 10 })),
    `[apply_patch] src/aaaaaa...\nM src/${'a'.repeat(20)}.ts\n-${'x'.repeat(20)}`,
  );
  assert.equal(
    render(tool('apply_patch', patchArgs(input), undefined), prefs({ argsLineWidth: 10, toolResultsLineWidth: 10 })),
    '[apply_patch] src/aaaaaa...\nM src/aaaa...\n-xxxxxxxxx...',
  );
});

test('P6 apply_patch with a non-string input or no file header falls back to the generic args', () => {
  assert.equal(render(tool('apply_patch', '{"input":5}', undefined), prefs()), '[apply_patch] ({"input":5})');
  assert.equal(
    render(tool('apply_patch', patchArgs('*** Begin Patch\n*** End Patch'), undefined), prefs()),
    '[apply_patch] ({"input":"*** Begin Patch\\n*** End Patch"})',
  );
  assert.equal(render(tool('apply_patch', '{oops', undefined), prefs()), '[apply_patch] ({oops)');
  assert.equal(
    render(tool('apply_patch', '{"input":5}', undefined), prefs({ markdown: true })),
    '**apply_patch**(`{"input":5}`)',
  );
});

test('P7 apply_patch markdown puts each file in its own diff fence and CRLF input is normalized', () => {
  assert.equal(
    render(tool('apply_patch', patchArgs(PATCH), undefined), prefs({ markdown: true, showToolsResult: { maxResultLines: 1 } })),
    '**apply_patch**(`src/a.ts, src/c.ts`)\n\n`M src/a.ts`\n\n...',
  );
  assert.equal(
    render(tool('apply_patch', patchArgs(PATCH.replace(/\n/gu, '\r\n')), undefined), prefs({ showToolsResult: { maxResultLines: -1 } })),
    PATCH_ALL,
  );
});

test('P8 apply_patch merged success drops the Success line and the host file lines; visibility follows /show-tools*', () => {
  const result = { text: 'Success. Updated the following files:\nM src/a.ts\nA src/c.ts', isError: false };
  // 首行 Success 省略；宿主文件行与 patch 路径相同，丢弃（状态字母以 patch 为准）：只剩调用头 + 内容。
  assert.equal(render(tool('apply_patch', patchArgs(PATCH), result), prefs()), PATCH_ALL);
  // 内容受 /show-tools-result 控制：行数 0 或正则不匹配时都只剩调用头。
  assert.equal(
    render(tool('apply_patch', patchArgs(PATCH), result), prefs({ showToolsResult: { maxResultLines: 0 } })),
    PATCH_HEADER,
  );
  assert.equal(render(tool('apply_patch', patchArgs(PATCH), result), prefs({ showTools: { pattern: /^bash$/ } })), '');
  assert.equal(
    render(tool('apply_patch', patchArgs(PATCH), result), prefs({ showToolsResult: { pattern: /^bash$/ } })),
    PATCH_HEADER,
  );
  const error = { text: 'ignored', isError: true, error: { name: 'ToolError', code: 'EPATCH', reason: 'bad hunk' } };
  // 并入失败：不显示文件行和 diff。
  assert.equal(
    render(tool('apply_patch', patchArgs(PATCH), error), prefs({ showToolsResult: { maxResultLines: -1 } })),
    `${PATCH_HEADER}\n[工具执行失败]\nToolError: EPATCH — bad hunk\nignored`,
  );
});

test('P9 apply_patch callId label and the unexpected-call notice may span lines', () => {
  const block = { kind: 'tool', callId: 'c-7', name: 'apply_patch', argsRaw: patchArgs(PATCH) } as unknown as ToolBlock;
  const all = prefs({ showToolsResult: { maxResultLines: -1 } });
  assert.equal(render(block, all), `[apply_patch(callId: c-7)] ${PATCH_ALL.slice('[apply_patch] '.length)}`);
  assert.equal(
    render(block, { ...all, markdown: true }),
    '**apply_patch(callId: c-7)**(`src/a.ts, src/c.ts`)\n\n`M src/a.ts`\n\n````diff\n context\n-old\n+new\n````\n\n`A src/c.ts`\n\n````diff\n+created\n````',
  );
  const unexpected: UnexpectedBlock = { kind: 'unexpected', variant: 'call', callId: 'c-7', name: 'apply_patch', argsRaw: patchArgs(PATCH) };
  // 正文跟随 /show-tools-result 的行数：命令默认 3 行 + `...`。
  assert.equal(
    render(unexpected, prefs({ showToolsResult: { maxResultLines: 3 } })),
    '[WARNING：非预期工具调用] apply_patch(callId: c-7) src/a.ts, src/c.ts\nM src/a.ts\n context\n-old\n...',
  );
  // 正则不匹配时正文照常显示（行数仍取 /show-tools-result）。
  assert.equal(
    render(unexpected, prefs({ showToolsResult: { pattern: /^bash$/ } })),
    `[WARNING：非预期工具调用] apply_patch(callId: c-7) ${PATCH_ALL.slice('[apply_patch] '.length)}`,
  );
  assert.equal(
    render(unexpected, prefs({ showToolsResult: { maxResultLines: -1 }, markdown: true })),
    `[WARNING：非预期工具调用] apply_patch(callId: c-7) ${PATCH_ALL.slice('[apply_patch] '.length)}`,
  );
});

test('T9 todo_write content with line breaks or repeated spaces stays on one line', () => {
  const args = JSON.stringify({ todos: [{ content: 'a\n   b', status: 'pending' }, { content: ' \n ', status: 'done' }] });
  assert.equal(render(tool('todo_write', args, undefined), prefs({ showToolsResult: { maxResultLines: -1 } })), '[todo_write] 2 项\n○ a b');
});

test('P10 apply_patch without any file path falls back to the generic call', () => {
  const args = JSON.stringify({ input: '*** Begin Patch\n*** Update File: \n+x\n*** End Patch' });
  assert.ok(render(tool('apply_patch', args, undefined), prefs()).startsWith('[apply_patch] ({"input":'));
});

test('S1 todo_write and apply_patch render inside absorbed assistant segments', () => {
  const block = {
    kind: 'assistant',
    reasoningText: '',
    thinkingMs: undefined,
    text: '',
    segments: [
      { callId: 'c1', name: 'todo_write', argsRaw: JSON.stringify({ todos: [{ content: '写测试', status: 'completed' }] }) },
      { callId: 'c2', name: 'apply_patch', argsRaw: JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch' }) },
    ],
  } as unknown as AssistantBlock;
  const text = render(block, prefs({ showToolsResult: { maxResultLines: -1 } }));
  // Segments without a result carry the callId label (tools-and-rendering §1).
  assert.equal(text, '[todo_write(callId: c1)] 1 项\n✓ 写测试\n' + SEP + '\n[apply_patch(callId: c2)] src/a.ts\nM src/a.ts\n-x\n+y');
  const md = render(block, prefs({ showToolsResult: { maxResultLines: -1 }, markdown: true }));
  assert.ok(md.includes('**todo_write(callId: c1)**(1 项)\n\n````text\n✓ 写测试\n````'), md);
  assert.ok(md.includes('**apply_patch(callId: c2)**(`src/a.ts`)\n\n`M src/a.ts`\n\n````diff\n-x\n+y\n````'), md);
});

test('NB1 markdown N wraps the notification text in a text fence', () => {
  const p = prefs({ markdown: true });
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text: 'done' } as unknown as AsyncBlock, p), '**[任务]**\n\n````text\ndone\n````');
  // 子 agent 结论按原文显示；反引号串更长时 fence 加长。
  assert.equal(
    render({ kind: 'async', source: 'subagent-settled', text: '**raw** _src_' } as unknown as AsyncBlock, p),
    '**[子 agent]**\n\n````text\n**raw** _src_\n````',
  );
  assert.equal(render({ kind: 'async', source: 'webhook', text: 'x ```` y' } as unknown as AsyncBlock, p), '**[webhook]**\n\n`````text\nx ```` y\n`````');
  // 20 行上限不变，`...` 在 fence 内。
  const text = Array.from({ length: 21 }, (_, index) => `l${index + 1}`).join('\n');
  const body = Array.from({ length: 20 }, (_, index) => `l${index + 1}`).join('\n');
  assert.equal(
    render({ kind: 'async', source: 'tool-jobs', text } as unknown as AsyncBlock, p),
    `**[任务]**\n\n` + '````text\n' + `${body}\n...\n` + '````',
  );
  // plain 不变。
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text: 'x ```` y' } as unknown as AsyncBlock, prefs()), '[任务]\nx ```` y');
});

test('C1 independent result', () => {
  assert.equal(render(resultBlock('foo', { text: 'out', isError: false }), prefs()), '[工具结果] foo\nout');
});

test('C2 empty independent result', () => {
  assert.equal(render(resultBlock('foo', { text: '  ', isError: false }), prefs()), '[工具结果] foo\n(no output)');
});

test('C3 independent error result uses the marker', () => {
  assert.equal(
    render(resultBlock('foo', {
      text: 'ignored',
      isError: true,
      error: { name: 'ToolError', code: 'EACCES', reason: 'denied' },
    }), prefs()),
    '[工具结果] foo\n[工具执行失败]\nToolError: EACCES — denied',
  );
});

test('C4 missing name falls back to 工具', () => {
  const block = { kind: 'result', name: '', result: { text: 'out', isError: false } } as unknown as ResultBlock;
  assert.equal(render(block, prefs()), '[工具结果] 工具\nout');
});

test('C5 filtered call makes C empty', () => {
  assert.equal(
    render(resultBlock('foo', { text: 'out', isError: false }), prefs({ showTools: { pattern: /^read$/ } })),
    '',
  );
});

test('C6 filtered result makes C empty', () => {
  assert.equal(
    render(resultBlock('foo', { text: 'out', isError: false }), prefs({ showToolsResult: { pattern: /^read$/ } })),
    '',
  );
});

test('C7 write result in C uses the generic no-output placeholder', () => {
  assert.equal(render(resultBlock('write', { text: '', isError: false }), prefs()), '[工具结果] write\n(no output)');
});

test('C8 zero result lines leaves the header only', () => {
  assert.equal(
    render(resultBlock('foo', { text: 'out', isError: false }), prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[工具结果] foo',
  );
});

test('C9 C markdown header and body use a blank line, never a thematic break', () => {
  assert.equal(
    render(resultBlock('foo', { text: 'out', isError: false }), prefs({ markdown: true })),
    '**[工具结果]** foo\n\n````text\nout\n````',
  );
  assert.equal(
    render(resultBlock('bash', { text: 'out\n[exit code: 1]', isError: false }), prefs({ markdown: true })),
    '**[工具结果]** bash\n\n````text\nout\n````\n\n`[exit code: 1]`',
  );
});

test('C10 C read keeps the file format; a write C holds only the confirmation', () => {
  assert.equal(
    render(resultBlock('read', { text: READ_ENVELOPE, isError: false }), prefs()),
    '[工具结果] read\n1: hi',
  );
  const write = resultBlock('write', {
    text: WRITE_ENVELOPE,
    isError: false,
    meta: { diffs: [{ path: '/w', oldText: 'old', newText: 'new' }] },
  });
  assert.equal(render(write, prefs()), '[工具结果] write\nUpdated file');
});

test('C11 C zero results keep status/host/marker', () => {
  const p = prefs({ showToolsResult: { maxResultLines: 0 } });
  assert.equal(
    render(resultBlock('bash', { text: 'out\n[exit code: 1]', isError: false }), p),
    '[工具结果] bash\n[exit code: 1]',
  );
  assert.equal(
    render(resultBlock('write', { text: 'Created file', isError: false }), p),
    '[工具结果] write\nCreated file',
  );
  assert.equal(
    render(resultBlock('foo', { text: 'out', isError: true }), p),
    '[工具结果] foo\n[工具执行失败]',
  );
});

test('questionnaire result is never rendered', () => {
  assert.equal(
    render(resultBlock('ask_user_question', { text: 'answer', isError: false }), prefs()),
    '',
  );
});

test('C12 C markdown error/read/write do not use a thematic break', () => {
  const p = prefs({ markdown: true });
  assert.equal(
    render(resultBlock('foo', { text: 'boom', isError: true }), p),
    '**[工具结果]** foo\n\n**工具执行失败**\n\n````text\nboom\n````',
  );
  assert.equal(
    render(resultBlock('read', { text: READ_ENVELOPE, isError: false }), p),
    '**[工具结果]** read\n\n````text\n1: hi\n````',
  );
  const write = resultBlock('write', {
    text: WRITE_ENVELOPE,
    isError: false,
    meta: { diffs: [{ path: '/w', oldText: 'old', newText: 'new' }] },
  });
  assert.equal(
    render(write, p),
    '**[工具结果]** write\n\n`Updated file`',
  );
});

// callId 标注（tools-and-rendering §1）：调用旁边没有结果时标调用头；
// 没有调用在旁边的结果（C、非预期工具结果）标结果头。

test('ID1 B without a result labels the call header with its callId', () => {
  const block = { kind: 'tool', callId: 'c-42', name: 'bash', argsRaw: '{"command":"echo hi"}' } as unknown as ToolBlock;
  assert.equal(render(block, prefs()), '[bash(callId: c-42)] (echo hi)');
  assert.equal(render(block, prefs({ markdown: true })), '**bash(callId: c-42)**(`echo hi`)');
  assert.equal(render({ ...block, argsRaw: '{"command":""}' }, prefs()), '[bash(callId: c-42)] ()');
  assert.equal(render({ ...block, name: 'job_list', argsRaw: '{}' }, prefs()), '[job_list(callId: c-42)]');
});

test('ID2 B with its result does not label the call header', () => {
  const block = { kind: 'tool', callId: 'c-42', name: 'bash', argsRaw: '{"command":"echo hi"}', result: { text: 'hi', isError: false } } as unknown as ToolBlock;
  assert.equal(render(block, prefs()), '[bash] (echo hi)\nhi');
});

test('ID3 a result hidden by /show-tools-result keeps the plain call header', () => {
  const block = { kind: 'tool', callId: 'c-42', name: 'bash', argsRaw: '{"command":"echo hi"}', result: { text: 'hi', isError: false } } as unknown as ToolBlock;
  assert.equal(render(block, prefs({ showToolsResult: { pattern: /^never$/ } })), '[bash] (echo hi)');
});

test('ID4 A labels only the tool segments that have no result', () => {
  const block = {
    kind: 'assistant',
    reasoningText: '',
    text: 't',
    segments: [
      { callId: 'c-1', name: 'read', argsRaw: '{"file_path":"/a"}', result: { text: 'x', isError: false } },
      { callId: 'c-2', name: 'bash', argsRaw: '{"command":"sleep 9"}' },
    ],
  } as unknown as AssistantBlock;
  const out = render(block, prefs());
  assert.equal(out.includes('[read] /a'), true);
  assert.equal(out.includes('[read(callId: c-1)]'), false);
  assert.equal(out.includes('[bash(callId: c-2)] (sleep 9)'), true);
});

test('ID5 C labels the result header with its callId', () => {
  const block = { kind: 'result', callId: 'c-42', name: 'bash', result: { text: 'hi', isError: false } } as unknown as ResultBlock;
  assert.equal(render(block, prefs()), '[工具结果] bash(callId: c-42)\nhi');
  assert.equal(
    render(block, prefs({ markdown: true })).startsWith('**[工具结果]** bash(callId: c-42)\n\n'),
    true,
  );
  assert.equal(render({ ...block, name: '' }, prefs()), '[工具结果] 工具(callId: c-42)\nhi');
  // 没有 callId 的块形状：不标注，和以前一样。
  assert.equal(render(resultBlock('read', { text: 'out', isError: false }), prefs()), '[工具结果] read\nout');
});

test('ID6 unfinished and unexpected tool events label their callId', () => {
  assert.equal(
    render({ kind: 'tool', callId: 'c-1', name: 'bash', argsRaw: '{}', unfinished: true } as unknown as ToolBlock, prefs()),
    '[WARNING：非预期未结束工具调用] bash(callId: c-1)',
  );
  assert.equal(
    render({ kind: 'unexpected', variant: 'call', callId: 'c-1', name: 'bash', argsRaw: '{"command":"echo hi"}' }, prefs()),
    '[WARNING：非预期工具调用] bash(callId: c-1) (echo hi)',
  );
  assert.equal(
    render({ kind: 'unexpected', variant: 'result', callId: 'c-1', name: 'bash', result: { text: 'late', isError: false } }, prefs()),
    '[WARNING：非预期工具结果] bash(callId: c-1)\nlate',
  );
  // 查不到调用记录时 name 已经是 `callId <id>`，不重复标注。
  assert.equal(
    render({ kind: 'unexpected', variant: 'result', callId: 'c-9', name: 'callId c-9', result: { text: 'late', isError: false } }, prefs()),
    '[WARNING：非预期工具结果] callId c-9\nlate',
  );
});
