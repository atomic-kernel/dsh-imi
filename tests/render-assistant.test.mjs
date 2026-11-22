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

function assistant(overrides = {}) {
  return {
    kind: 'assistant',
    reasoningText: '',
    thinkingMs: undefined,
    text: '',
    segments: [],
    ...overrides,
  };
}

function bashSegment({ command, result, argsRaw } = {}) {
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

test('A2 thinking duration is floor seconds and sections use blank lines', () => {
  assert.equal(
    render(assistant({ reasoningText: 'think', text: 'hello', thinkingMs: 12300 }), prefs()),
    '[思考] · 12s\nthink\n\nhello',
  );
});

test('A3 duration below 1s is omitted', () => {
  assert.equal(
    render(assistant({ reasoningText: 'think', text: 'hello', thinkingMs: 999 }), prefs()),
    '[思考]\nthink\n\nhello',
  );
});

test('A4 undefined duration is omitted', () => {
  assert.equal(
    render(assistant({ reasoningText: 'think', text: 'hello' }), prefs()),
    '[思考]\nthink\n\nhello',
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

test('A7 thinking lines are truncated with a standalone ellipsis', () => {
  assert.equal(
    render(
      assistant({ reasoningText: 'a\nb', thinkingMs: 5000, text: 't' }),
      prefs({ showThinking: { maxLines: 1 } }),
    ),
    '[思考] · 5s\na\n…\n\nt',
  );
});

test('A8 zero thinking lines keeps only the header', () => {
  assert.equal(
    render(
      assistant({ reasoningText: 'a\nb\nc', thinkingMs: 5000, text: 't' }),
      prefs({ showThinking: { maxLines: 0 } }),
    ),
    '[思考] · 5s\n\nt',
  );
});

test('A9 absorbed bash segment follows the body', () => {
  const block = assistant({
    text: 'ok',
    segments: [bashSegment({ result: { text: 'hi', isError: false } })],
  });
  assert.equal(render(block, prefs()), 'ok\n\n[bash] (echo hi)\nhi');
});

test('A10 filtered result leaves only the call header', () => {
  const block = assistant({
    text: 'ok',
    segments: [bashSegment({ result: { text: 'hi', isError: false } })],
  });
  assert.equal(
    render(block, prefs({ showToolsResult: { pattern: /^read$/ } })),
    'ok\n\n[bash] (echo hi)',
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
  assert.equal(render(block, prefs()), '[bash] (a)\na-out\n\n[bash] (b)\nb-out');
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

test('A15 generic error in A uses the normal call header', () => {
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
    '[mytool] ({"x":1})\nToolError: EACCES — denied',
  );
});

test('A16 specialized error in A keeps the specialized call header', () => {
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
    '[bash] (echo hi)\nToolError: EACCES — denied',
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
    '[思考] · 1s',
  );
});

test('empty block and unknown kind render to empty string', () => {
  assert.equal(render(null, prefs()), '');
  assert.equal(render({ kind: 'unknown' }, prefs()), '');
});

test('E1 attempt with thinking and body', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: 'r', text: 't' }, prefs()),
    '[尝试]\nr\n\nt',
  );
});

test('E2 attempt with only thinking', () => {
  assert.equal(render({ kind: 'attempt', reasoningText: 'r', text: '' }, prefs()), '[尝试]\nr');
});

test('E3 attempt with only thinking is empty when thinking is off', () => {
  assert.equal(
    render(
      { kind: 'attempt', reasoningText: 'r', text: '' },
      prefs({ showThinking: { enabled: false } }),
    ),
    '',
  );
});

test('E4 attempt with only body', () => {
  assert.equal(render({ kind: 'attempt', reasoningText: '', text: 't' }, prefs()), '[尝试]\nt');
});

test('E5 attempt thinking lines are truncated', () => {
  assert.equal(
    render(
      { kind: 'attempt', reasoningText: 'r1\nr2', text: 't' },
      prefs({ showThinking: { maxLines: 1 } }),
    ),
    '[尝试]\nr1\n…\n\nt',
  );
});

test('E6 whitespace-only attempt body is empty', () => {
  assert.equal(render({ kind: 'attempt', reasoningText: '', text: '  \n ' }, prefs()), '');
});

test('E7 already joined multi-block attempt text is preserved', () => {
  assert.equal(
    render({ kind: 'attempt', reasoningText: 'r\n(block2)', text: '' }, prefs()),
    '[尝试]\nr\n(block2)',
  );
});

test('E8 zero thinking lines with only thinking keeps the attempt header', () => {
  assert.equal(
    render(
      { kind: 'attempt', reasoningText: 'r', text: '' },
      prefs({ showThinking: { maxLines: 0 } }),
    ),
    '[尝试]',
  );
});

test('questionnaire tool is never rendered as a normal card', () => {
  const block = {
    kind: 'tool',
    name: 'ask_user_question',
    argsRaw: '{}',
    result: { text: 'answer', isError: false },
  };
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

test('assistant and attempt bodies are not subject to the 1000-character cap', () => {
  const long = 'x'.repeat(1200);
  assert.equal(render(assistant({ text: long }), prefs()), long);
  assert.equal(render({ kind: 'attempt', reasoningText: '', text: long }, prefs()), `[尝试]\n${long}`);
});
