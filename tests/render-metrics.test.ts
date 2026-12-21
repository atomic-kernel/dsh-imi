import test from 'node:test';
import assert from 'node:assert/strict';

import { computeThinkingMs, computeTps, computeTtft } from '../dist/src/output/metrics.js';
import type { AssistantChunk, ExpandedRecord } from '../src/output/stream.js';

/** 宿主流 chunk 视图：AssistantChunk 只声明展开器/判定读取的成员，真实 chunk 还带 blockType/usage/reason/block 等。 */
type HostChunk = AssistantChunk & Record<string, unknown>;

function record(time: number, chunk: HostChunk): ExpandedRecord {
  return { time, chunk };
}

function reasoning(time: number, text = 'r', index = 0): ExpandedRecord {
  return record(time, { type: 'reasoning-delta', index, text });
}

function text(time: number, value = 't', index = 1): ExpandedRecord {
  return record(time, { type: 'text-delta', index, text: value });
}

function tokenRecord(time: number, chunk: HostChunk): ExpandedRecord {
  return record(time, chunk);
}

test('T1/T2 computeTtft normal and zero', () => {
  assert.equal(computeTtft(1000, 1800), 800);
  assert.equal(computeTtft(1000, 1000), 0);
});

test('T3/T4/T5 computeTtft missing and invalid', () => {
  assert.equal(computeTtft(1000, undefined), undefined);
  assert.equal(computeTtft(undefined, 1800), undefined);
  assert.equal(computeTtft(1800, 1000), undefined);
  assert.equal(computeTtft(NaN, 1), undefined);
});

test('P1 computeTps normal', () => {
  const records = [tokenRecord(3000, { type: 'text-delta', index: 0, text: 'x' })];
  assert.equal(computeTps(records, 5000, 20), 10);
});

test('P2 computeTps decode time must be positive', () => {
  const records = [tokenRecord(3000, { type: 'text-delta', index: 0, text: 'x' })];
  assert.equal(computeTps(records, 3000, 20), undefined);
});

test('P3 computeTps without token records', () => {
  assert.equal(
    computeTps([tokenRecord(3000, { type: 'block-start', index: 0, blockType: 'text' })], 5000, 20),
    undefined,
  );
});

test('P4/P5 computeTps zero and invalid token counts', () => {
  const records = [tokenRecord(3000, { type: 'text-delta', index: 0, text: 'x' })];
  assert.equal(computeTps(records, 5000, 0), 0);
  assert.equal(computeTps(records, 5000, NaN), undefined);
  assert.equal(computeTps(records, 5000, undefined), undefined);
  assert.equal(computeTps(records, 5000, -1), undefined);
});

test('P6 name-bearing empty tool-call delta is the first token', () => {
  const records = [
    tokenRecord(3000, {
      type: 'tool-call-delta',
      index: 0,
      id: 'c1',
      name: 'bash',
      argumentsDelta: '',
    }),
  ];
  assert.equal(computeTps(records, 5000, 20), 10);
});

test('H1/H2 thinking intervals ignore text gaps', () => {
  assert.equal(computeThinkingMs([reasoning(100), text(200)], 1000), 100);
  assert.equal(
    computeThinkingMs([reasoning(100), text(200), reasoning(300)], 1000),
    800,
  );
});

test('H3 final reasoning interval ends at settlement', () => {
  assert.equal(computeThinkingMs([reasoning(100)], 1000), 900);
});

test('H4 empty reasoning delta does not close the interval', () => {
  assert.equal(
    computeThinkingMs([reasoning(100), reasoning(150, ''), text(200)], 1000),
    100,
  );
});

test('H5 block/usage/finish records do not close the interval', () => {
  const records = [
    reasoning(100),
    tokenRecord(150, { type: 'block-start', index: 0, blockType: 'text' }),
    tokenRecord(160, { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }),
    tokenRecord(170, { type: 'finish', reason: { kind: 'stop' } }),
    text(200),
  ];
  assert.equal(computeThinkingMs(records, 1000), 100);
});

test('H6 thinking without reasoning is undefined', () => {
  assert.equal(computeThinkingMs([text(100)], 1000), undefined);
});

test('H7 zero-length reasoning interval is undefined', () => {
  assert.equal(computeThinkingMs([reasoning(100), text(100)], 1000), undefined);
});

test('thinking uses the last record time when settlement is missing', () => {
  assert.equal(computeThinkingMs([reasoning(100)], undefined), undefined);
  assert.equal(
    computeThinkingMs([reasoning(100), tokenRecord(200, { type: 'block-end', index: 0, block: {} })], undefined),
    100,
  );
});
