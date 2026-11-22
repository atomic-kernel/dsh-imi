import test from 'node:test';
import assert from 'node:assert/strict';

import { render } from '../src/output/render.mjs';

const DEFAULT_PREFS = {
  showTools: { pattern: /.*/, maxArgLines: 1 },
  showToolsResult: { pattern: /.*/, maxResultLines: 20 },
  showThinking: { enabled: true, maxLines: 20 },
  showCompact: false,
  showSubagentResult: true,
  toolArgMaxChars: 100,
};

function prefs({
  showTools,
  showToolsResult,
  showThinking,
  showCompact,
  showSubagentResult,
  toolArgMaxChars,
} = {}) {
  return {
    showTools: { ...DEFAULT_PREFS.showTools, ...showTools },
    showToolsResult: { ...DEFAULT_PREFS.showToolsResult, ...showToolsResult },
    showThinking: { ...DEFAULT_PREFS.showThinking, ...showThinking },
    showCompact: showCompact ?? DEFAULT_PREFS.showCompact,
    showSubagentResult: showSubagentResult ?? DEFAULT_PREFS.showSubagentResult,
    toolArgMaxChars: toolArgMaxChars ?? DEFAULT_PREFS.toolArgMaxChars,
  };
}

function tool(name, argsRaw, result) {
  return { kind: 'tool', name, argsRaw, result };
}

function resultBlock(name, result) {
  return { kind: 'result', name, result };
}

const READ_ENVELOPE = '<path>/a.txt</path>\n<type>file</type>\n<content>\n1: hi\n</content>';
const WRITE_ENVELOPE = '<path>/w.txt</path>\n<type>file</type>\n<content>\nCreated file\n</content>';
const EDIT_ENVELOPE = '<path>/e.txt</path>\n<type>file</type>\n<content>\nchanged\n</content>';

test('B1 bash multiline command is line-limited', () => {
  const block = tool('bash', '{"command":"echo a\\necho b"}', { text: 'a\nb', isError: false });
  assert.equal(render(block, prefs()), '[bash] (echo a\n…)\na\nb');
});

test('B2 zero command lines', () => {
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

test('B5 explicit empty bash command is header-only', () => {
  const block = tool('bash', '{"command":""}', undefined);
  assert.equal(render(block, prefs()), '[bash]');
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
  assert.equal(render(block, prefs()), '[bash] (echo hi)\n（无输出）');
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

test('B10 read without any path still renders the raw result', () => {
  const block = tool('read', '{}', { text: 'raw text', isError: false });
  assert.equal(render(block, prefs()), '[read]\nraw text');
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
  assert.equal(render(block, prefs()), '[read] /a.txt\n（无输出）');
});

test('B12 write strips the host envelope', () => {
  const block = tool('write', '{"file_path":"/w.txt"}', {
    text: WRITE_ENVELOPE,
    isError: false,
    meta: { path: '/w.txt' },
  });
  assert.equal(render(block, prefs()), '[write] /w.txt\nCreated file');
});

test('B13 empty write result uses the written placeholder', () => {
  const block = tool('write', '{"file_path":"/w.txt"}', { text: '', isError: false });
  assert.equal(render(block, prefs()), '[write] /w.txt\n（已写入）');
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

test('B14b edit also strips a synthetic host envelope', () => {
  const block = tool('edit', '{"file_path":"/e.txt"}', {
    text: EDIT_ENVELOPE,
    isError: false,
  });
  assert.equal(render(block, prefs()), '[edit] /e.txt\nchanged');
});

test('B15 empty edit result uses the edited placeholder', () => {
  const block = tool('edit', '{"file_path":"/e.txt"}', { text: '', isError: false });
  assert.equal(render(block, prefs()), '[edit] /e.txt\n（已修改）');
});

test('B16 file name is truncated by toolArgMaxChars', () => {
  const path = `/${'a'.repeat(120)}`;
  const block = tool('read', JSON.stringify({ file_path: path }), { text: 'x', isError: false });
  assert.equal(render(block, prefs()), `[read] ${'/'}${'a'.repeat(99)}…\nx`);
});

test('B16b bash command line truncation boundary is max-1/max/max+1', () => {
  const p = prefs({ toolArgMaxChars: 100 });
  const line99 = 'a'.repeat(99);
  const line100 = 'a'.repeat(100);
  const line101 = 'a'.repeat(101);
  assert.equal(
    render(tool('bash', JSON.stringify({ command: line99 }), undefined), p),
    `[bash] (${line99})`,
  );
  assert.equal(
    render(tool('bash', JSON.stringify({ command: line100 }), undefined), p),
    `[bash] (${line100})`,
  );
  assert.equal(
    render(tool('bash', JSON.stringify({ command: line101 }), undefined), p),
    `[bash] (${line100}…)`,
  );
});

test('B16c generic args truncation boundary is max-1/max/max+1', () => {
  const p = prefs({ toolArgMaxChars: 10 });
  const arg9 = 'a'.repeat(9);
  const arg10 = 'a'.repeat(10);
  const arg11 = 'a'.repeat(11);
  assert.equal(render(tool('foo', arg9, undefined), p), `[foo] (${arg9})`);
  assert.equal(render(tool('foo', arg10, undefined), p), `[foo] (${arg10})`);
  assert.equal(render(tool('foo', arg11, undefined), p), `[foo] (${arg10}…)`);
});

test('B17 generic args are whitespace-collapsed', () => {
  const block = tool('foo', '{ "a": 1,\n "b": 2 }', { text: 'out', isError: false });
  assert.equal(render(block, prefs()), '[foo] ({"a": 1, "b": 2})\nout');
});

// F4 (lead accepted): `""` is treated as empty args, and outer JSON delimiter
// padding is removed; these display simplifications are intentionally locked.
test('B18 empty generic args omit parentheses', () => {
  assert.equal(render(tool('foo', '', undefined), prefs()), '[foo]');
  assert.equal(render(tool('foo', '""', undefined), prefs()), '[foo]');
});

test('B19 empty object is not an empty argument', () => {
  assert.equal(render(tool('foo', '{}', undefined), prefs()), '[foo] ({})');
});

test('B20 generic error uses the failure header and assembled error text', () => {
  const block = tool('foo', '{"x":1}', {
    text: 'ignored',
    isError: true,
    error: { name: 'ToolError', code: 'EACCES', reason: 'denied' },
  });
  assert.equal(
    render(block, prefs()),
    '[工具失败] foo({"x":1})\nToolError: EACCES — denied',
  );
});

test('B21 missing error fields fall back to result text', () => {
  const block = tool('foo', '{"x":1}', { text: 'boom', isError: true, error: { name: 'X' } });
  assert.equal(render(block, prefs()), '[工具失败] foo({"x":1})\nboom');
});

test('B22 empty error result uses the unknown-error placeholder', () => {
  const block = tool('foo', '{"x":1}', { text: '', isError: true });
  assert.equal(render(block, prefs()), '[工具失败] foo({"x":1})\n（未知错误）');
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

test('B25b generic error with filtered result keeps the failure header', () => {
  const block = tool('foo', '{"x":1}', {
    text: 'ignored',
    isError: true,
    error: { name: 'ToolError', code: 'EACCES' },
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { pattern: /^read$/ } })),
    '[工具失败] foo({"x":1})',
  );
});

test('B26 result line truncation keeps first N lines and appends ellipsis', () => {
  const block = tool('bash', '{"command":"echo hi"}', {
    text: 'l1\nl2\nl3',
    isError: false,
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 2 } })),
    '[bash] (echo hi)\nl1\nl2\n…',
  );
});

test('B27 long result lines are capped at 1000 characters', () => {
  const long = 'x'.repeat(1200);
  const block = tool('bash', '{"command":"echo hi"}', { text: long, isError: false });
  assert.equal(render(block, prefs()), `[bash] (echo hi)\n${'x'.repeat(1000)}…`);
});

test('B28 zero result lines leaves only the header', () => {
  const block = tool('bash', '{"command":"echo hi"}', { text: 'hi', isError: false });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[bash] (echo hi)',
  );
});

test('B14c read envelope body may contain a closing-content line', () => {
  const envelope = [
    '<path>/x</path>',
    '<type>file</type>',
    '<content>',
    'before',
    '</content> inside',
    'after',
    '</content>',
  ].join('\n');
  const block = tool('read', '{"file_path":"/x"}', { text: envelope, isError: false });
  assert.equal(render(block, prefs()), '[read] /x\nbefore\n</content> inside\nafter');
});

test('B20b error reason is optional', () => {
  const block = tool('foo', '{"x":1}', {
    text: '',
    isError: true,
    error: { name: 'ToolError', code: 'EACCES' },
  });
  assert.equal(render(block, prefs()), '[工具失败] foo({"x":1})\nToolError: EACCES');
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

test('C1 independent result', () => {
  assert.equal(render(resultBlock('foo', { text: 'out', isError: false }), prefs()), '[工具结果] foo\nout');
});

test('C2 empty independent result', () => {
  assert.equal(render(resultBlock('foo', { text: '  ', isError: false }), prefs()), '[工具结果] foo\n（无输出）');
});

test('C3 independent error result', () => {
  assert.equal(
    render(resultBlock('foo', {
      text: 'ignored',
      isError: true,
      error: { name: 'ToolError', code: 'EACCES', reason: 'denied' },
    }), prefs()),
    '[工具失败] foo\nToolError: EACCES — denied',
  );
});

test('C4 missing name falls back to 工具', () => {
  const block = { kind: 'result', name: '', result: { text: 'out', isError: false } };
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
  assert.equal(render(resultBlock('write', { text: '', isError: false }), prefs()), '[工具结果] write\n（无输出）');
});

test('C8 zero result lines leaves the header only', () => {
  assert.equal(
    render(resultBlock('foo', { text: 'out', isError: false }), prefs({ showToolsResult: { maxResultLines: 0 } })),
    '[工具结果] foo',
  );
});

test('questionnaire result is never rendered', () => {
  assert.equal(
    render(resultBlock('ask_user_question', { text: 'answer', isError: false }), prefs()),
    '',
  );
});
