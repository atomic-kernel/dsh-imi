import test from 'node:test';
import assert from 'node:assert/strict';

import { render } from '../dist/output/render.js';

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
} = {}) {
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

function tool(name, argsRaw, result) {
  return { kind: 'tool', name, argsRaw, result };
}

function resultBlock(name, result) {
  return { kind: 'result', name, result };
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

test('B13 empty write result uses the no-output placeholder', () => {
  const block = tool('write', '{"file_path":"/w.txt"}', { text: '', isError: false });
  assert.equal(render(block, prefs()), '[write] /w.txt\n(no output)');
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

test('B15 empty edit result uses the no-output placeholder', () => {
  const block = tool('edit', '{"file_path":"/e.txt"}', { text: '', isError: false });
  assert.equal(render(block, prefs()), '[edit] /e.txt\n(no output)');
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
    '[foo] ({"x":1})\n[dsh错误：工具失败]\nToolError: EACCES — denied',
  );
});

test('B20b error reason is optional', () => {
  const block = tool('foo', '{"x":1}', {
    text: '',
    isError: true,
    error: { name: 'ToolError', code: 'EACCES' },
  });
  assert.equal(render(block, prefs()), '[foo] ({"x":1})\n[dsh错误：工具失败]\nToolError: EACCES');
});

test('B21 missing error fields fall back to result text', () => {
  const block = tool('foo', '{"x":1}', { text: 'boom', isError: true, error: { name: 'X' } });
  assert.equal(render(block, prefs()), '[foo] ({"x":1})\n[dsh错误：工具失败]\nboom');
});

test('B22 empty error result uses the unknown-error placeholder', () => {
  const block = tool('foo', '{"x":1}', { text: '', isError: true });
  assert.equal(render(block, prefs()), '[foo] ({"x":1})\n[dsh错误：工具失败]\n（未知错误）');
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
    '[bash] (c)\n[dsh错误：工具失败]\nout\n[stderr]\nerr\n[exit code: 1]',
  );
});

test('B38 read/write/edit diff lines use -/+ and oldText null only adds +', () => {
  const write = tool('write', '{"file_path":"/w"}', {
    text: WRITE_ENVELOPE,
    isError: false,
    meta: { path: '/w', diffs: [{ path: '/w', oldText: 'old', newText: 'new' }] },
  });
  assert.equal(render(write, prefs()), '[write] /w\nUpdated file\n- old\n+ new');

  const edit = tool('edit', '{"file_path":"/e"}', {
    text: 'The file /e has been updated successfully.',
    isError: false,
    meta: { diffs: [{ path: '/e', oldText: null, newText: 'a\nb' }] },
  });
  assert.equal(
    render(edit, prefs()),
    '[edit] /e\nThe file /e has been updated successfully.\n+ a\n+ b',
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

test('B40 diff budget limits diff lines only', () => {
  const block = tool('edit', '{"file_path":"/e"}', {
    text: 'updated',
    isError: false,
    meta: { diffs: [{ path: '/e', oldText: 'a\nb', newText: 'c' }] },
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { maxResultLines: 2 } })),
    '[edit] /e\nupdated\n- a\n- b\n...',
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
  assert.equal(render(block, prefs()), '[edit] /e\nupdated\n- a\n+ b\n+ c');
});

test('B43 markdown call/result/rules', () => {
  const p = prefs({ markdown: true });
  assert.equal(
    render(tool('bash', '{"command":"echo hi"}', { text: 'hi', isError: false }), p),
    '**bash**(`echo hi`)\n\n````text\nhi\n````',
  );
  assert.equal(
    render(tool('bash', '{"command":"echo a\\necho b"}', undefined), p),
    '**bash**\n\n````bash\necho a\n...\n````',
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
    '**write**(`/w`)\n\nUpdated file\n\n````diff\n- old\n+ new\n````',
  );

  const error = tool('foo', '{"x":1}', { text: 'boom', isError: true });
  assert.equal(
    render(error, p),
    '**foo**(`{"x":1}`)\n\n**dsh错误：工具失败**\n\n````text\nboom\n````',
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
    '**edit**(`/e`)\n\nupdated\n\n````diff\n- a\n- b\n...\n````',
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
    '[foo] ({"x":1})\n[dsh错误：工具失败]',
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
  assert.equal(render(block, prefs()), '[edit] /e\nupdated\n- a\n- b\n+ c\n+ d');
});

test('B54 error detection also accepts result.error without isError', () => {
  const block = tool('foo', '{"x":1}', {
    text: 'ignored',
    isError: false,
    error: { name: 'ToolError', code: 'EACCES', reason: 'denied' },
  });
  assert.equal(
    render(block, prefs()),
    '[foo] ({"x":1})\n[dsh错误：工具失败]\nToolError: EACCES — denied',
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
    '[工具结果] foo\n[dsh错误：工具失败]\nToolError: EACCES — denied',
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

test('C10 C read/write use the file formats', () => {
  assert.equal(
    render(resultBlock('read', { text: READ_ENVELOPE, isError: false }), prefs()),
    '[工具结果] read\n1: hi',
  );
  const write = resultBlock('write', {
    text: WRITE_ENVELOPE,
    isError: false,
    meta: { diffs: [{ path: '/w', oldText: 'old', newText: 'new' }] },
  });
  assert.equal(render(write, prefs()), '[工具结果] write\nUpdated file\n- old\n+ new');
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
    '[工具结果] foo\n[dsh错误：工具失败]',
  );
});

test('questionnaire result is never rendered', () => {
  assert.equal(
    render(resultBlock('ask_user_question', { text: 'answer', isError: false }), prefs()),
    '',
  );
});

test('C12 C markdown error/read/write use fences without a thematic break', () => {
  const p = prefs({ markdown: true });
  assert.equal(
    render(resultBlock('foo', { text: 'boom', isError: true }), p),
    '**[工具结果]** foo\n\n**dsh错误：工具失败**\n\n````text\nboom\n````',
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
    '**[工具结果]** write\n\nUpdated file\n\n````diff\n- old\n+ new\n````',
  );
});

// callId 标注（tools-and-rendering §1）：调用旁边没有结果时标调用头；
// 没有调用在旁边的结果（C、非预期工具结果）标结果头。

test('ID1 B without a result labels the call header with its callId', () => {
  const block = { kind: 'tool', callId: 'c-42', name: 'bash', argsRaw: '{"command":"echo hi"}' };
  assert.equal(render(block, prefs()), '[bash(callId: c-42)] (echo hi)');
  assert.equal(render(block, prefs({ markdown: true })), '**bash(callId: c-42)**(`echo hi`)');
  assert.equal(render({ ...block, argsRaw: '{"command":""}' }, prefs()), '[bash(callId: c-42)] ()');
  assert.equal(render({ ...block, name: 'job_list', argsRaw: '{}' }, prefs()), '[job_list(callId: c-42)]');
});

test('ID2 B with its result does not label the call header', () => {
  const block = { kind: 'tool', callId: 'c-42', name: 'bash', argsRaw: '{"command":"echo hi"}', result: { text: 'hi', isError: false } };
  assert.equal(render(block, prefs()), '[bash] (echo hi)\nhi');
});

test('ID3 a result hidden by /show-tools-result keeps the plain call header', () => {
  const block = { kind: 'tool', callId: 'c-42', name: 'bash', argsRaw: '{"command":"echo hi"}', result: { text: 'hi', isError: false } };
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
  };
  const out = render(block, prefs());
  assert.equal(out.includes('[read] /a'), true);
  assert.equal(out.includes('[read(callId: c-1)]'), false);
  assert.equal(out.includes('[bash(callId: c-2)] (sleep 9)'), true);
});

test('ID5 C labels the result header with its callId', () => {
  const block = { kind: 'result', callId: 'c-42', name: 'bash', result: { text: 'hi', isError: false } };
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
    render({ kind: 'tool', callId: 'c-1', name: 'bash', argsRaw: '{}', unfinished: true }, prefs()),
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
