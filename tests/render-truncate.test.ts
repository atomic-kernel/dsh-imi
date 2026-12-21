import test from 'node:test';
import assert from 'node:assert/strict';

import {
  capLines,
  collapseWhitespace,
  truncateLine,
  truncateLines,
  truncateResult,
  truncateTextLines,
} from '../dist/src/output/truncate.js';

test('R1 truncateLines keeps N lines and appends a standalone ellipsis', () => {
  assert.equal(truncateLines('a\nb\nc', 2), 'a\nb\n...');
});

test('R2 truncateLines at the exact limit does not append', () => {
  assert.equal(truncateLines('a\nb', 2), 'a\nb');
});

test('R3 zero lines returns empty content', () => {
  assert.equal(truncateLines('a\nb', 0), '');
});

test('R4 trailing newlines do not become an extra line', () => {
  assert.equal(truncateLines('a\nb\n', 1), 'a\n...');
});

test('R5/R6 truncateLine boundary and ellipsis budget', () => {
  assert.equal(truncateLine('a'.repeat(101), 100), `${'a'.repeat(100)}...`);
  assert.equal(truncateLine('abc', 100), 'abc');
  // `...` is not counted against the width budget.
  assert.equal(truncateLine('a'.repeat(103), 100), `${'a'.repeat(100)}...`);
});

test('R7 result line cap is applied after selecting lines', () => {
  assert.equal(truncateResult('x'.repeat(1200), 20, 1000), `${'x'.repeat(1000)}...`);
});

test('R8 collapseWhitespace', () => {
  assert.equal(collapseWhitespace('  a\n\n b  '), 'a b');
});

test('truncateLines -1 means unlimited and other negatives behave as unlimited', () => {
  assert.equal(truncateLines('a\nb\nc', -1), 'a\nb\nc');
  assert.equal(truncateLines('a\nb\nc', -2), 'a\nb\nc');
});

test('truncateResult zero means no body and -1 means unlimited', () => {
  assert.equal(truncateResult('a\nb', 0), '');
  assert.equal(truncateResult('a\nb', -1, 10), 'a\nb');
  assert.equal(truncateResult('a\nb\nc', 2, 10), 'a\nb\n...');
});

test('truncateResult keeps blank lines and empty input is empty', () => {
  assert.equal(truncateResult('a\n\nb', 3, 10), 'a\n\nb');
  assert.equal(truncateResult('', 20, 10), '');
  assert.equal(truncateResult('  \n', 20, 10), '');
});

test('truncateResult applies the character cap to every shown line', () => {
  const first = 'a'.repeat(1001);
  const second = 'b'.repeat(1001);
  assert.equal(
    truncateResult(`${first}\n${second}`, 2, 1000),
    `${'a'.repeat(1000)}...\n${'b'.repeat(1000)}...`,
  );
});

test('truncateResult ellipsis marker does not consume a line slot', () => {
  assert.equal(truncateResult('l1\nl2\nl3', 2, 10), 'l1\nl2\n...');
});

test('truncateResult line selection precedes width truncation', () => {
  const long = 'x'.repeat(20);
  assert.equal(truncateResult(`${long}\n${long}\n${long}`, 2, 10), `${'x'.repeat(10)}...\n${'x'.repeat(10)}...\n...`);
});

test('truncateTextLines caps every line but keeps all lines', () => {
  assert.equal(truncateTextLines('longline\nshort', 4), 'long...\nshor...');
  assert.equal(truncateTextLines('a\nb', 100), 'a\nb');
  assert.equal(truncateTextLines('', 100), '');
});

test('truncateTextLines normalizes CRLF and trailing newlines', () => {
  assert.equal(truncateTextLines('a\r\nb\n', 100), 'a\nb');
});

test('capLines selects lines, caps width and reports the total; no standalone marker', () => {
  assert.deepEqual(capLines('abcdef\nsecond', 1, 1), { lines: ['a...'], total: 2 });
  assert.deepEqual(capLines('abcdef\nsecond', 1, 2), { lines: ['ab...'], total: 2 });
  // -1 (and smaller negatives) keep every line; 0 selects none.
  assert.deepEqual(capLines('abcdef\nsecond', -1, 2), { lines: ['ab...', 'se...'], total: 2 });
  assert.deepEqual(capLines('abcdef\nsecond', -2, 2), { lines: ['ab...', 'se...'], total: 2 });
  assert.deepEqual(capLines('abcdef', 0, 2), { lines: [], total: 1 });
  // CRLF is normalized, trailing newlines are not lines, blank lines count.
  assert.deepEqual(capLines('a\r\n\nb\n', -1, 10), { lines: ['a', '', 'b'], total: 3 });
});
