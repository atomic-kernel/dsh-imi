// L4 black-box: plain/markdown rendering, bash result parsing and budgets,
// read/write/edit diffs, and glob/grep/present structured results.
//
// Only the public L4 lib entry is imported. Tool calls run for real; temporary
// files live under the harness HOME and are removed by an explicit bash step.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  startHarness,
  FOOTER_RE,
  includes,
  reasoning,
  startsWith,
  text,
  toolCall,
  type Harness,
} from './lib/index.js'

const DEFAULT_SEPARATOR = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'

function footerLine(bubble: string) {
  return bubble.split('\n').find(line => /^ctx .+ · (running|idle) · .+ tps · ttft .+$/u.test(line))
}

function resultBubble(h: Harness, tool: string, needle?: string) {
  return h.bubbles.find(bubble =>
    bubble.startsWith(`[工具结果] ${tool}`) && (needle === undefined || bubble.includes(needle)))
}

test('plain: default separator divides A segments, footer follows the body with one newline', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 500, outputIntervalSec: 0 })
  try {
    h.model.chat(
      {
        parts: [
          reasoning('thinking here'),
          text('body here'),
          toolCall('bash', { command: 'printf tool-out', description: 'Print output' }, { id: 'plain-tool' }),
        ],
      },
      { parts: [text('after tool')] },
    )

    await h.say('go')
    const bubble = await h.bubbles.waitFor(includes('after tool'))
    const rendered = h.bubbles.find(includes('[bash] (printf tool-out)'))

    assert.ok(rendered, `missing plain tool bubble:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(rendered.includes('[思考（共1行）]'), true)
    assert.equal(rendered.includes('thinking here'), true)
    assert.equal(rendered.includes('body here'), true)

    const lines = rendered.split('\n')
    const separators = lines.filter(line => line === DEFAULT_SEPARATOR).length
    assert.ok(separators >= 2, `expected separators around thinking/text/tool segments, got ${separators}`)

    // Call and result are adjacent single newlines, not separator lines.
    assert.match(rendered, /\[bash\] \(printf tool-out\)\ntool-out\nctx /u)

    const footer = footerLine(rendered)
    assert.ok(footer, `missing footer line:\n${rendered}`)
    assert.match(rendered, FOOTER_RE)
    assert.equal(rendered.endsWith(`\n${footer}`), true)
    const footerIndex = lines.indexOf(footer)
    assert.notEqual(footerIndex, -1)
    assert.notEqual(lines[footerIndex - 1], '', 'plain footer must be a single newline after the body')
    assert.equal(/\n\nctx /u.test(rendered), false)
  } finally {
    await h.close()
  }
})

test('markdown: blocks use ---, footer has a blank line, tool output fence uses 4+ backticks', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 500, outputIntervalSec: 0, markdown: true })
  try {
    h.model.chat(
      {
        parts: [
          reasoning('thinking here'),
          text('body here'),
          toolCall('bash', { command: 'printf tool-out', description: 'Print output' }, { id: 'markdown-tool' }),
        ],
      },
      { parts: [text('after tool')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('after tool'))
    const rendered = h.bubbles.find(includes('**bash**'))
    assert.ok(rendered, `missing markdown tool bubble:\n${h.bubbles.texts.join('\n---\n')}`)

    assert.equal(rendered.includes('_思考（共1行）_'), true)
    assert.equal(rendered.includes('> thinking here'), true)
    const separators = rendered.match(/\n\n---\n\n/gu) ?? []
    assert.ok(separators.length >= 2, `expected markdown --- between blocks, got ${separators.length}`)
    assert.equal(rendered.includes(DEFAULT_SEPARATOR), false)

    const fence = /(`{4,})text\ntool-out\n\1/u.exec(rendered)
    assert.ok(fence, `expected a >=4-backtick text fence:\n${rendered}`)
    assert.ok(fence[1].length >= 4)

    const footer = footerLine(rendered)
    assert.ok(footer, `missing footer line:\n${rendered}`)
    assert.equal(rendered.endsWith(`\n\n${footer}`), true)
  } finally {
    await h.close()
  }
})

test('bash: stdout/stderr split and non-zero exit status do not create a tool error', { timeout: 45_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      toolCall('bash', { command: 'printf out; printf err >&2; exit 3', description: 'Fail with stderr' }, { id: 'stderr-tool' }),
      { parts: [text('exit-done')] },
    )

    await h.say('go')
    await h.bubbles.waitFor(includes('exit-done'))
    const result = resultBubble(h, 'bash', '[exit code: 3]')
    assert.ok(result, `missing bash result:\n${h.bubbles.texts.join('\n---\n')}`)

    assert.deepEqual(result.split('\n').slice(0, 5), [
      '[工具结果] bash(callId: stderr-tool)',
      'out',
      '[stderr]',
      'err',
      '[exit code: 3]',
    ])
    assert.equal(result.includes('[工具执行失败]'), false)
    assert.equal(h.bubbles.texts.some(bubble => bubble.includes('[工具执行失败]')), false)
  } finally {
    await h.close()
  }
})

test('bash result budget: max 2 lines plus ..., -1 shows everything', { timeout: 60_000 }, async () => {
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      toolCall('bash', { command: "printf 'l1\\nl2\\nl3\\nl4\\n'", description: 'Four lines' }, { id: 'budget-2' }),
      { parts: [text('budget-two-done')] },
      toolCall('bash', { command: "printf 'm1\\nm2\\nm3\\nm4\\n'", description: 'Four more lines' }, { id: 'budget-all' }),
      { parts: [text('budget-all-done')] },
    )

    await h.input('/show-tools-result .* 2')
    await h.bubbles.waitFor(includes('最多 2 行'))
    await h.say('two lines')
    await h.bubbles.waitFor(includes('budget-two-done'))

    const two = resultBubble(h, 'bash', 'l1')
    assert.ok(two, `missing budgeted result:\n${h.bubbles.texts.join('\n---\n')}`)
    const twoLines = two.split('\n')
    assert.equal(twoLines.includes('l1'), true)
    assert.equal(twoLines.includes('l2'), true)
    assert.equal(twoLines.includes('l3'), false)
    assert.equal(twoLines.includes('l4'), false)
    assert.equal(twoLines.includes('...'), true)

    await h.input('/show-tools-result .* -1')
    await h.bubbles.waitFor(includes('最多 -1 行'))
    await h.say('all lines')
    await h.bubbles.waitFor(includes('budget-all-done'))

    const all = resultBubble(h, 'bash', 'm1')
    assert.ok(all, `missing unlimited result:\n${h.bubbles.texts.join('\n---\n')}`)
    const allLines = all.split('\n')
    for (const line of ['m1', 'm2', 'm3', 'm4']) {
      assert.equal(allLines.includes(line), true, `expected ${line} in:\n${all}`)
    }
    assert.equal(allLines.includes('...'), false)
  } finally {
    await h.close()
  }
})

test('write/read/edit: created file has no diff, read shows content, edit shows -/+ diff', { timeout: 60_000 }, async () => {
  const dir = `${process.env.HOME}/.dsh-imi-l4-render-rwe-${process.pid}`
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      toolCall('bash', {
        command: `mkdir -p ${dir} && printf 'alpha\\nbeta\\n' > ${dir}/seed.txt`,
        description: 'Setup temp files',
      }, { id: 'rwe-setup' }),
      toolCall('write', { file_path: `${dir}/new.txt`, content: 'new content\n' }, { id: 'rwe-write' }),
      toolCall('read', { file_path: `${dir}/new.txt` }, { id: 'rwe-read' }),
      toolCall('edit', {
        file_path: `${dir}/seed.txt`,
        old_string: 'beta',
        new_string: 'gamma',
      }, { id: 'rwe-edit' }),
      toolCall('bash', {
        command: `rm -rf ${dir} && test ! -e ${dir}`,
        description: 'Clean temp files',
      }, { id: 'rwe-cleanup' }),
      { parts: [text('rwe-done')] },
    )

    await h.input('/show-tools-result .* -1')
    await h.bubbles.waitFor(includes('最多 -1 行'))
    await h.say('run file tools')
    await h.bubbles.waitFor(includes('rwe-done'))

    const writeCall = h.bubbles.find(startsWith('[write(callId: rwe-write)]'))
    assert.ok(writeCall, `missing write call:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(writeCall.includes(`${dir}/new.txt`), true)
    const written = resultBubble(h, 'write')
    assert.ok(written, `missing write result:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(written.includes('Created file'), true)
    assert.equal(written.split('\n').some(line => /^[+-] /u.test(line)), false, 'a new file must not show a diff')

    const readCall = h.bubbles.find(startsWith('[read(callId: rwe-read)]'))
    assert.ok(readCall, `missing read call:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(readCall.includes(`${dir}/new.txt`), true)
    const read = resultBubble(h, 'read')
    assert.ok(read, `missing read result:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(read.includes('1: new content'), true)
    assert.equal(read.includes('(End of file - total 1 lines)'), true)

    const editCall = h.bubbles.find(startsWith('[edit(callId: rwe-edit)]'))
    assert.ok(editCall, `missing edit call:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(editCall.includes(`${dir}/seed.txt`), true)
    // The diff comes from the call arguments (old_string / new_string) and is shown once, in the call bubble.
    assert.equal(editCall.includes('-beta'), true)
    assert.equal(editCall.includes('+gamma'), true)
    const edited = resultBubble(h, 'edit')
    assert.ok(edited, `missing edit result:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.match(edited, /has been updated successfully\./u)
    // The result bubble only carries the success sentence; it does not repeat the diff.
    assert.equal(edited.includes('-beta'), false)
    assert.equal(edited.includes('+gamma'), false)

    // The cleanup bash step must have succeeded; a failed `test ! -e` would
    // surface as a non-zero exit status line.
    const cleanupCall = h.bubbles.find(startsWith('[bash(callId: rwe-cleanup)] (rm -rf'))
    assert.ok(cleanupCall, 'missing temp-file cleanup command')
    assert.equal(h.bubbles.texts.some(bubble => bubble.includes('[exit code:')), false)
  } finally {
    await h.close()
  }
})

test('glob/grep show structured paths and line: text; present reports a file count', { timeout: 60_000 }, async () => {
  const dir = `${process.env.HOME}/.dsh-imi-l4-render-search-${process.pid}`
  const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
  try {
    h.model.chat(
      toolCall('bash', {
        command: `mkdir -p ${dir}/sub && printf 'alpha\\nbeta target\\n' > ${dir}/a.txt && printf 'gamma target\\n' > ${dir}/sub/b.txt && printf 'pdf' > ${dir}/doc.pdf`,
        description: 'Setup search files',
      }, { id: 'search-setup' }),
      toolCall('glob', { pattern: '**/*.txt', path: dir }, { id: 'search-glob' }),
      toolCall('grep', { pattern: 'target', path: dir, include: '*.txt' }, { id: 'search-grep' }),
      toolCall('present', {
        files: [
          { path: `${dir}/doc.pdf`, description: '报告' },
          { path: `${dir}/a.txt` },
        ],
      }, { id: 'search-present' }),
      toolCall('bash', {
        command: `rm -rf ${dir} && test ! -e ${dir}`,
        description: 'Clean search files',
      }, { id: 'search-cleanup' }),
      { parts: [text('search-done')] },
    )

    await h.input('/show-tools-result .* -1')
    await h.bubbles.waitFor(includes('最多 -1 行'))
    await h.say('run search tools')
    await h.bubbles.waitFor(includes('search-done'))

    const glob = resultBubble(h, 'glob')
    assert.ok(glob, `missing glob result:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(glob.includes(`${dir}/a.txt`), true)
    assert.equal(glob.includes(`${dir}/sub/b.txt`), true)
    assert.equal(glob.includes('Showing'), false)

    const grep = resultBubble(h, 'grep')
    assert.ok(grep, `missing grep result:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(grep.includes(`${dir}/a.txt`), true)
    assert.equal(grep.includes(`${dir}/sub/b.txt`), true)
    const grepLines = grep.split('\n')
    assert.equal(grepLines.includes('2: beta target'), true)
    assert.equal(grepLines.includes('1: gamma target'), true)
    assert.equal(grepLines.some(line => line.startsWith('Found ')), false)

    const presentCall = h.bubbles.find(startsWith('[present(callId: search-present)]'))
    assert.ok(presentCall, `missing present call:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(presentCall.split('\n')[0], '[present(callId: search-present)] 2 个文件')
    const presented = resultBubble(h, 'present')
    assert.ok(presented, `missing present result:\n${h.bubbles.texts.join('\n---\n')}`)
    assert.equal(presented.includes(`${dir}/doc.pdf`), true)
    assert.equal(presented.includes(`${dir}/a.txt`), true)

    assert.equal(h.bubbles.texts.some(bubble => bubble.includes('[exit code:')), false)
  } finally {
    await h.close()
  }
})
