import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_ARGS_LINE_WIDTH,
  DEFAULT_SEPARATOR,
  DEFAULT_TEXT_RESULTS_LINE_WIDTH,
  DEFAULT_TOOL_RESULTS_LINE_WIDTH,
  argsLineWidth,
  fenced,
  footerSeparator,
  inlineCode,
  joinSections,
  paragraphLines,
  sectionSeparator,
  textResultsLineWidth,
  toolResultsLineWidth,
} from '../dist/output/format.js';

const PLAIN = { separator: DEFAULT_SEPARATOR, markdown: false };
const MARKDOWN = { separator: DEFAULT_SEPARATOR, markdown: true };

test('F1 plain section separator uses the configured line', () => {
  assert.equal(sectionSeparator(PLAIN), `\n${DEFAULT_SEPARATOR}\n`);
  assert.equal(sectionSeparator({ separator: '---', markdown: false }), '\n---\n');
});

test('F2 empty separator is still a blank line, never a seamless join', () => {
  assert.equal(sectionSeparator({ separator: '', markdown: false }), '\n\n');
});

test('F3 markdown always uses a thematic break with blank lines', () => {
  assert.equal(sectionSeparator(MARKDOWN), '\n\n---\n\n');
  assert.equal(sectionSeparator({ separator: '', markdown: true }), '\n\n---\n\n');
});

test('F4 footer separator is one newline in plain and a blank line in markdown', () => {
  assert.equal(footerSeparator(PLAIN), '\n');
  assert.equal(footerSeparator(MARKDOWN), '\n\n');
});

test('F5 joinSections drops empty sections and adds no edge separators', () => {
  assert.equal(joinSections(['', 'a', '  ', 'b'], PLAIN), `a\n${DEFAULT_SEPARATOR}\nb`);
  assert.equal(joinSections([], PLAIN), '');
  assert.equal(joinSections(['a'], PLAIN), 'a');
  assert.equal(joinSections(['a', 'b'], MARKDOWN), 'a\n\n---\n\nb');
});

test('F6 width getters use config values and fall back to defaults', () => {
  const prefs = {
    argsLineWidth: 11,
    toolResultsLineWidth: 22,
    textResultsLineWidth: 33,
  };
  assert.equal(argsLineWidth(prefs), 11);
  assert.equal(toolResultsLineWidth(prefs), 22);
  assert.equal(textResultsLineWidth(prefs), 33);
  assert.equal(argsLineWidth({ argsLineWidth: 0 }), DEFAULT_ARGS_LINE_WIDTH);
  assert.equal(toolResultsLineWidth({ toolResultsLineWidth: 1.5 }), DEFAULT_TOOL_RESULTS_LINE_WIDTH);
  assert.equal(textResultsLineWidth({}), DEFAULT_TEXT_RESULTS_LINE_WIDTH);
});

test('F7 inlineCode grows the delimiter and empty text has no code span', () => {
  assert.equal(inlineCode('abc'), '`abc`');
  assert.equal(inlineCode('a`b'), '``a`b``');
  assert.equal(inlineCode('a``b'), '```a``b```');
  assert.equal(inlineCode(''), '');
});

test('F8 fenced grows the delimiter and strips trailing newlines', () => {
  assert.equal(fenced('hi', 'text'), '````text\nhi\n````');
  assert.equal(fenced('hi\n\n', 'text'), '````text\nhi\n````');
  assert.equal(fenced('a ``` b'), '````\na ``` b\n````');
  assert.equal(fenced('a ```` b'), '`````\na ```` b\n`````');
  assert.equal(fenced('x', 'bash'), '````bash\nx\n````');
});

test('F9 paragraphLines preserves single-line and existing blank lines', () => {
  assert.equal(paragraphLines('a'), 'a');
  assert.equal(paragraphLines('a\nb'), 'a\n\nb');
  assert.equal(paragraphLines('a\nb\nc'), 'a\n\nb\n\nc');
  assert.equal(paragraphLines('a\n\nb'), 'a\n\nb');
  assert.equal(paragraphLines('a\n\nb\nc'), 'a\n\nb\n\nc');
});

test('F10 paragraphLines is idempotent and normalizes CRLF', () => {
  const once = paragraphLines('a\r\nb\r\nc');
  assert.equal(once, 'a\n\nb\n\nc');
  assert.equal(paragraphLines(once), once);
});
