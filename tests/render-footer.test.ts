import test from 'node:test';
import assert from 'node:assert/strict';

import { footer, formatCtx } from '../dist/src/output/footer.js';

test('F1 complete footer', () => {
  assert.equal(
    footer('running', { used: 13000, window: 64000 }, { ttft: 800, tps: 12.3 }),
    'ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s',
  );
});

test('F2 all metrics missing', () => {
  assert.equal(footer('idle', {}, {}), 'ctx --/-- (--%) · idle · -- tps · ttft --');
});

test('F3 one ctx side missing collapses the whole ctx field', () => {
  assert.equal(
    footer('running', { used: 13000 }, { ttft: 800, tps: 12 }),
    'ctx --/-- (--%) · running · 12 tps · ttft 0.8s',
  );
});

test('F4 missing used and metrics', () => {
  assert.equal(
    footer('running', { window: 64000 }, {}),
    'ctx --/-- (--%) · running · -- tps · ttft --',
  );
});

test('F5 zero tps and zero ttft are valid values', () => {
  assert.equal(
    footer('idle', { used: 0, window: 64000 }, { ttft: 0, tps: 0 }),
    'ctx 0/64k (0%) · idle · 0 tps · ttft 0.0s',
  );
});

test('F6/F7 token k rounding at 1000 threshold', () => {
  assert.equal(formatCtx(1499, 64000), '1k/64k (2%)');
  assert.equal(formatCtx(1500, 64000), '2k/64k (2%)');
});

test('F8 percent is capped at 999', () => {
  assert.equal(formatCtx(2_000_000, 64000), '2000k/64k (999%)');
});

test('F9 invalid ctx values collapse to placeholder', () => {
  assert.equal(formatCtx(NaN, 64000), '--/-- (--%)');
  assert.equal(formatCtx(1, 0), '--/-- (--%)');
  assert.equal(formatCtx(-1, 100), '--/-- (--%)');
});

test('F10 used below 1000 is printed as an integer', () => {
  assert.equal(formatCtx(999, 64000), '999/64k (2%)');
});

test('F11 footer has no trailing newline', () => {
  const value = footer('running', { used: 1, window: 2 }, {});
  assert.equal(value.includes('\n'), false);
});
