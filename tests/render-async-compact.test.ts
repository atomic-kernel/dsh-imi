import test from 'node:test';
import assert from 'node:assert/strict';

import { renderText as render } from './render-helpers.js';
import type { AsyncBlock } from '../src/output/blocks.js';
import type { RenderPrefs } from '../src/output/render.js';

// 块字面量只带 render 读取的字段：N 块缺 id/metrics（由 machine 填充、render 不读），按 `as unknown as AsyncBlock` 收窄；
// K 块（compact）本就无 id/metrics，直接满足 CompactBlock。

const DEFAULT_PREFS = {
  showTools: { pattern: /.*/, maxArgLines: 1 },
  showToolsResult: { pattern: /.*/, maxResultLines: 20 },
  showThinking: { enabled: true, maxLines: 20 },
  showCompactSummary: { maxLines: 3 },
  showSubagentResult: true,
  argsLineWidth: 150,
  toolResultsLineWidth: 500,
  textResultsLineWidth: 10000,
  separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
  markdown: false,
};

function prefs({ showCompactSummary, showSubagentResult, markdown }: Partial<RenderPrefs> = {}): RenderPrefs {
  return {
    ...DEFAULT_PREFS,
    showCompactSummary: { ...DEFAULT_PREFS.showCompactSummary, ...showCompactSummary },
    showSubagentResult: showSubagentResult ?? DEFAULT_PREFS.showSubagentResult,
    markdown: markdown ?? DEFAULT_PREFS.markdown,
  };
}

test('N1 tool-jobs label', () => {
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text: 'done' } as unknown as AsyncBlock, prefs()), '[任务]\ndone');
});

test('N2 subagent-settled label when enabled', () => {
  assert.equal(
    render({ kind: 'async', source: 'subagent-settled', text: 'ok' } as unknown as AsyncBlock, prefs()),
    '[子 agent]\nok',
  );
});

test('N3 subagent-settled is hidden when disabled', () => {
  assert.equal(
    render(
      { kind: 'async', source: 'subagent-settled', text: 'ok' } as unknown as AsyncBlock,
      prefs({ showSubagentResult: false }),
    ),
    '',
  );
});

test('N4 remaining async labels', () => {
  assert.equal(render({ kind: 'async', source: 'agent-message', text: 'x' } as unknown as AsyncBlock, prefs()), '[agent]\nx');
  assert.equal(render({ kind: 'async', source: 'team-message', text: 'x' } as unknown as AsyncBlock, prefs()), '[team]\nx');
  assert.equal(render({ kind: 'async', source: 'webhook', text: 'x' } as unknown as AsyncBlock, prefs()), '[webhook]\nx');
  assert.equal(render({ kind: 'async', source: 'schedule', text: 'x' } as unknown as AsyncBlock, prefs()), '[schedule]\nx');
});

test('N5 async text keeps first 20 lines and appends ellipsis', () => {
  const text = Array.from({ length: 21 }, (_, index) => `l${index + 1}`).join('\n');
  const expected = `${Array.from({ length: 20 }, (_, index) => `l${index + 1}`).join('\n')}\n...`;
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text } as unknown as AsyncBlock, prefs()), `[任务]\n${expected}`);
});

test('N6 empty and whitespace-only async text is empty', () => {
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text: '' } as unknown as AsyncBlock, prefs()), '');
  assert.equal(render({ kind: 'async', source: 'tool-jobs', text: ' \n ' } as unknown as AsyncBlock, prefs()), '');
});

test('N7 async text is not subject to the result line cap', () => {
  const text = 'x'.repeat(1200);
  assert.equal(render({ kind: 'async', source: 'webhook', text } as unknown as AsyncBlock, prefs()), `[webhook]\n${text}`);
});

test('N8 unknown async source is empty', () => {
  assert.equal(render({ kind: 'async', source: 'unknown', text: 'x' } as unknown as AsyncBlock, prefs()), '');
});

test('N9 markdown async label is bold and the text sits in a text fence', () => {
  assert.equal(
    render({ kind: 'async', source: 'tool-jobs', text: 'done' } as unknown as AsyncBlock, prefs({ markdown: true })),
    '**[任务]**\n\n````text\ndone\n````',
  );
});

const CTX = { used: 13_000, window: 64_000 };
const SUMMARY_5 = ['s1', 's2', 's3', 's4', 's5'].join('\n');
const END_HEAD = '[压缩] 压缩已结束，当前ctx 13k/64k (20%)';

test('K1 compaction start shows the current ctx and is always visible', () => {
  assert.equal(render({ kind: 'compact', phase: 'start', ctx: CTX }, prefs()), '[压缩] 已开始压缩，当前ctx 13k/64k (20%)');
  assert.equal(render({ kind: 'compact', phase: 'start' }, prefs()), '[压缩] 已开始压缩，当前ctx --/-- (--%)');
});

test('K2 compaction end shows the current ctx and keeps 3 summary lines by default', () => {
  assert.equal(
    render({ kind: 'compact', phase: 'end', ctx: CTX, summaryText: SUMMARY_5 }, prefs()),
    `${END_HEAD}，摘要：\ns1\ns2\ns3\n...`,
  );
});

test('K3 compaction end honors the summary line limit: -1 unlimited, n lines, 0 header only', () => {
  assert.equal(
    render({ kind: 'compact', phase: 'end', ctx: CTX, summaryText: SUMMARY_5 }, prefs({ showCompactSummary: { maxLines: -1 } })),
    `${END_HEAD}，摘要：\n${SUMMARY_5}`,
  );
  assert.equal(
    render({ kind: 'compact', phase: 'end', ctx: CTX, summaryText: SUMMARY_5 }, prefs({ showCompactSummary: { maxLines: 2 } })),
    `${END_HEAD}，摘要：\ns1\ns2\n...`,
  );
  assert.equal(
    render({ kind: 'compact', phase: 'end', ctx: CTX, summaryText: SUMMARY_5 }, prefs({ showCompactSummary: { maxLines: 0 } })),
    END_HEAD,
  );
});

test('K4 compaction end with a blank summary is the header line', () => {
  assert.equal(
    render({ kind: 'compact', phase: 'end', ctx: CTX, summaryText: '  ' }, prefs({ showCompactSummary: { maxLines: -1 } })),
    END_HEAD,
  );
});

test('K5 compaction abort is always visible and carries no ctx', () => {
  assert.equal(render({ kind: 'compact', phase: 'abort', ctx: CTX }, prefs()), '[压缩] 压缩已中止。');
});

test('K6 markdown compaction labels are bold', () => {
  assert.equal(
    render({ kind: 'compact', phase: 'start', ctx: CTX }, prefs({ markdown: true })),
    '**[压缩]** 已开始压缩，当前ctx 13k/64k (20%)',
  );
  assert.equal(
    render({ kind: 'compact', phase: 'end', ctx: CTX, summaryText: 's1' }, prefs({ markdown: true })),
    '**[压缩]** 压缩已结束，当前ctx 13k/64k (20%)，摘要：\n\ns1',
  );
  assert.equal(
    render({ kind: 'compact', phase: 'abort' }, prefs({ markdown: true })),
    '**[压缩]** 压缩已中止。',
  );
});
