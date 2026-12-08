import test from 'node:test';
import assert from 'node:assert/strict';

import { render } from '../src/output/render.mjs';

const DEFAULT_PREFS = {
  showTools: { pattern: /.*/, maxArgLines: 1 },
  showToolsResult: { pattern: /.*/, maxResultLines: 20 },
  showThinking: { enabled: true, maxLines: 20 },
  showCompact: false,
  showSubagentResult: true,
  argsLineWidth: 150,
  toolResultsLineWidth: 500,
  textResultsLineWidth: 10000,
  separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
  markdown: false,
};

function prefs({ showCompact, showSubagentResult, markdown } = {}) {
  return {
    ...DEFAULT_PREFS,
    showCompact: showCompact ?? DEFAULT_PREFS.showCompact,
    showSubagentResult: showSubagentResult ?? DEFAULT_PREFS.showSubagentResult,
    markdown: markdown ?? DEFAULT_PREFS.markdown,
  };
}

test('N1 tool-jobs label', () => {
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text: 'done' }, prefs()), '[任务]\ndone');
});

test('N2 subagent-settled label when enabled', () => {
  assert.equal(
    render({ kind: 'async', source: 'subagent-settled', text: 'ok' }, prefs()),
    '[子 agent]\nok',
  );
});

test('N3 subagent-settled is hidden when disabled', () => {
  assert.equal(
    render(
      { kind: 'async', source: 'subagent-settled', text: 'ok' },
      prefs({ showSubagentResult: false }),
    ),
    '',
  );
});

test('N4 remaining async labels', () => {
  assert.equal(render({ kind: 'async', source: 'agent-message', text: 'x' }, prefs()), '[agent]\nx');
  assert.equal(render({ kind: 'async', source: 'team-message', text: 'x' }, prefs()), '[team]\nx');
  assert.equal(render({ kind: 'async', source: 'webhook', text: 'x' }, prefs()), '[webhook]\nx');
  assert.equal(render({ kind: 'async', source: 'schedule', text: 'x' }, prefs()), '[schedule]\nx');
});

test('N5 async text keeps first 20 lines and appends ellipsis', () => {
  const text = Array.from({ length: 21 }, (_, index) => `l${index + 1}`).join('\n');
  const expected = `${Array.from({ length: 20 }, (_, index) => `l${index + 1}`).join('\n')}\n...`;
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text }, prefs()), `[任务]\n${expected}`);
});

test('N6 empty and whitespace-only async text is empty', () => {
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text: '' }, prefs()), '');
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text: ' \n ' }, prefs()), '');
});

test('N7 async text is not subject to the result line cap', () => {
  const text = 'x'.repeat(1200);
  assert.equal(render({ kind: 'async', source: 'webhook', text }, prefs()), `[webhook]\n${text}`);
});

test('N8 unknown async source is empty', () => {
  assert.equal(render({ kind: 'async', source: 'unknown', text: 'x' }, prefs()), '');
});

test('N9 markdown async label is bold and followed by a blank line', () => {
  assert.equal(
    render({ kind: 'async', source: 'tool-jobs', text: 'done' }, prefs({ markdown: true })),
    '**[任务]**\n\ndone',
  );
});

test('K1 compaction start is always visible', () => {
  assert.equal(render({ kind: 'compact', phase: 'start' }, prefs()), '[压缩] 已开始压缩。');
  assert.equal(
    render({ kind: 'compact', phase: 'start' }, prefs({ showCompact: false })),
    '[压缩] 已开始压缩。',
  );
});

test('K2 compaction summary when enabled', () => {
  assert.equal(
    render({ kind: 'compact', phase: 'summary', summaryText: 'sum' }, prefs({ showCompact: true })),
    '[压缩摘要]\nsum',
  );
});

test('K3 compaction summary when disabled', () => {
  assert.equal(
    render({ kind: 'compact', phase: 'summary', summaryText: 'sum' }, prefs({ showCompact: false })),
    '',
  );
});

test('K4 blank compaction summary is empty', () => {
  assert.equal(
    render({ kind: 'compact', phase: 'summary', summaryText: '  ' }, prefs({ showCompact: true })),
    '',
  );
});

test('K5 compaction summary is not truncated', () => {
  const summary = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n');
  assert.equal(
    render({ kind: 'compact', phase: 'summary', summaryText: summary }, prefs({ showCompact: true })),
    `[压缩摘要]\n${summary}`,
  );
});

test('K6 markdown compaction labels are bold', () => {
  assert.equal(
    render({ kind: 'compact', phase: 'start' }, prefs({ markdown: true })),
    '**[压缩]** 已开始压缩。',
  );
  assert.equal(
    render(
      { kind: 'compact', phase: 'summary', summaryText: 'sum' },
      prefs({ markdown: true, showCompact: true }),
    ),
    '**[压缩摘要]**\n\nsum',
  );
});
