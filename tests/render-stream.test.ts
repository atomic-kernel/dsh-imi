import test from 'node:test';
import assert from 'node:assert/strict';

import {
  expandAssistantStream,
  firstRecordTime,
  firstTokenTime,
  isTokenDelta,
} from '../dist/src/output/stream.js';

test('S1 raw block-start plus packed reasoning run', () => {
  const expanded = expandAssistantStream([
    { type: 'chunk', time: 1000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
    { type: 'reasoning-chunks', time0: 1010, index: 0, dt: [5, 5], texts: ['a', 'b'] },
  ]);
  assert.deepEqual(expanded, [
    { time: 1000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
    { time: 1010, chunk: { type: 'reasoning-delta', index: 0, text: 'a' } },
    { time: 1015, chunk: { type: 'reasoning-delta', index: 0, text: 'b' } },
  ]);
});

test('S2 single packed member keeps time0', () => {
  const expanded = expandAssistantStream([
    { type: 'text-chunks', time0: 0, index: 1, dt: [10], texts: ['hi'] },
  ]);
  assert.deepEqual(expanded, [{ time: 0, chunk: { type: 'text-delta', index: 1, text: 'hi' } }]);
});

test('S3 multiple packed members accumulate dt', () => {
  const expanded = expandAssistantStream([
    { type: 'text-chunks', time0: 0, index: 1, dt: [10], texts: ['a', 'b'] },
  ]);
  assert.deepEqual(expanded, [
    { time: 0, chunk: { type: 'text-delta', index: 1, text: 'a' } },
    { time: 10, chunk: { type: 'text-delta', index: 1, text: 'b' } },
  ]);
});

test('S4 name-bearing tool-call delta is a token even with empty args', () => {
  const expanded = expandAssistantStream([
    { type: 'tool-call-chunks', time0: 2000, index: 2, id: 'c1', name: 'bash', args: [''] },
  ]);
  assert.deepEqual(expanded, [{
    time: 2000,
    chunk: {
      type: 'tool-call-delta',
      index: 2,
      id: 'c1',
      name: 'bash',
      argumentsDelta: '',
    },
  }]);
  assert.equal(isTokenDelta(expanded[0].chunk), true);
});

test('S5 non-empty tool-call arguments is a token without a name', () => {
  const expanded = expandAssistantStream([
    { type: 'tool-call-chunks', time0: 2000, index: 2, id: 'c1', args: ['x'] },
  ]);
  assert.equal(isTokenDelta(expanded[0].chunk), true);
});

test('S6 raw chunks and packed runs keep input order', () => {
  const expanded = expandAssistantStream([
    { type: 'chunk', time: 50, chunk: { type: 'usage', usage: {} } },
    { type: 'text-chunks', time0: 100, index: 0, dt: [10], texts: ['a', 'b'] },
    { type: 'chunk', time: 200, chunk: { type: 'finish', reason: { kind: 'stop' } } },
  ]);
  assert.deepEqual(expanded.map((entry) => entry.time), [50, 100, 110, 200]);
  assert.equal(isTokenDelta(expanded[0].chunk), false);
  assert.equal(isTokenDelta(expanded[3].chunk), false);
});

test('S7/S8 first record and first token helpers', () => {
  assert.equal(firstRecordTime([]), undefined);
  assert.equal(firstTokenTime([]), undefined);

  const blockStart = [{ time: 1000, chunk: { type: 'block-start', index: 0, blockType: 'text' } }];
  assert.equal(firstRecordTime(blockStart), 1000);
  assert.equal(firstTokenTime(blockStart), undefined);
});

test('S9 empty text delta is not a token', () => {
  assert.equal(isTokenDelta({ type: 'text-delta', index: 0, text: '' }), false);
  assert.equal(
    firstTokenTime([{ time: 1, chunk: { type: 'text-delta', index: 0, text: '' } }]),
    undefined,
  );
});

test('firstRecordTime takes the minimum and ignores malformed records', () => {
  const records = [
    { time: 200, chunk: { type: 'finish', reason: { kind: 'stop' } } },
    { time: 100, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
    null,
  ];
  // @ts-expect-error 故意混入 null 记录：验证防御性跳过
  assert.equal(firstRecordTime(records), 100);
});

test('firstTokenTime follows record order rather than numeric time order', () => {
  const records = [
    { time: 200, chunk: { type: 'text-delta', index: 1, text: 'later' } },
    { time: 100, chunk: { type: 'text-delta', index: 0, text: 'earlier' } },
  ];
  assert.equal(firstTokenTime(records), 200);
});

test('expandAssistantStream returns an empty list for non-array input', () => {
  assert.deepEqual(expandAssistantStream(null), []);
  assert.deepEqual(expandAssistantStream(undefined), []);
});
