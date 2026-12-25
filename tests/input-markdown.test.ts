import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.js'
import { helpText } from './helpers/golden-texts.js'

test('markdown command replies join source lines with blank lines', async () => {
  const host = createHost({ prefs: { markdown: true } })
  await host.controller.handleInput('/help')
  assert.deepEqual(host.sends(), [helpText().split('\n').join('\n\n')])
})

test('plain command replies keep single newlines', async () => {
  const host = createHost()
  await host.controller.handleInput('/help')
  assert.deepEqual(host.sends(), [helpText()])
})

test('markdown single-line replies are unchanged', async () => {
  const host = createHost({ prefs: { markdown: true } })
  await host.controller.handleInput('/model')
  assert.equal(host.sends().at(-1), 'model: deepseek-official/deepseek-flash')
})

test('markdown /pending list is paragraph-separated like the /rewind list', async () => {
  const host = createHost({ prefs: { markdown: true }, state: { inTurn: true, pendingList: [{ no: 0, text: 'A', images: [], files: [] }, { no: 1, text: 'B', images: [], files: [] }] } })
  host.setRunning(true)
  await host.controller.handleInput('/pending list')
  assert.deepEqual(host.sends(), ['0. A\n\n1. B'])
})

test('markdown status output is paragraph-separated', async () => {
  const host = createHost({ prefs: { markdown: true } })
  await host.controller.handleInput('/status')
  const text = host.sends().at(-1)
  assert.ok(text) // 上一行 /status 已回复
  assert.match(text, /^session: s-1\n\ncwd: \/work\n\nmodel: /u)
  assert.doesNotMatch(text, /[^\n]\n[^\n]/u)
})

test('markdown host passthrough replies stay byte-exact', async () => {
  const host = createHost({
    prefs: { markdown: true },
    state: { executeResult: { commandId: 'c-1', result: { kind: 'success', text: 'a\nb' } } },
  })
  await host.controller.handleInput('/goal x')
  assert.equal(host.sends().at(-1), 'a\nb')
})

test('markdown host passthrough keeps fenced code untouched', async () => {
  const text = '```js\nconst a = 1\nconst b = 2\n```'
  const host = createHost({
    prefs: { markdown: true },
    state: { executeResult: { commandId: 'c-1', result: { kind: 'success', text } } },
  })
  await host.controller.handleInput('/goal x')
  assert.equal(host.sends().at(-1), text)
})

test('markdown host passthrough keeps tables untouched', async () => {
  const text = '| a | b |\n| --- | --- |\n| 1 | 2 |'
  const host = createHost({
    prefs: { markdown: true },
    state: { executeResult: { commandId: 'c-1', result: { kind: 'success', text } } },
  })
  await host.controller.handleInput('/goal x')
  assert.equal(host.sends().at(-1), text)
})

test('/compact host result is not paragraphized', async () => {
  const text = '```text\nvalue: 1\n```'
  const host = createHost({
    prefs: { markdown: true },
    state: { executeResult: { commandId: 'c-1', result: { kind: 'success', text } } },
  })
  await host.controller.handleInput('/compact')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(host.sends().at(-1), text)
})

test('prefsSnapshot failure falls back to plain replies', async () => {
  const host = createHost({
    session: {
      prefsSnapshot: () => {
        throw new Error('boom')
      },
    },
  })
  await host.controller.handleInput('/help')
  assert.deepEqual(host.sends(), [helpText()])
})

test('markdown /rewind list joins numbered lines with blank lines', async () => {
  const host = createHost({
    prefs: { markdown: true },
    state: { results: { listRewind: { code: 'ok', items: ['再提交一下', '把过时的命令全删掉'], more: true } } },
  })
  await host.controller.handleInput('/rewind')
  assert.equal(host.sends().at(-1), [
    '可回退的消息：',
    '',
    '0. 再提交一下',
    '',
    '1. 把过时的命令全删掉',
    '',
    '更早的消息用 /trees。',
  ].join('\n'))
})

test('markdown /trees tree text goes into one text code block (newlines and indent preserved)', async () => {
  const tree = {
    currentId: 's-1',
    count: 1,
    rootId: 's-1',
    rootCwd: '/work',
    totalRows: 1,
    currentLine: 0,
    rows: [{ line: 0, depth: 0, session: 's-1', seq: 2, kind: 'u', preview: '第一行', fullText: '第一行' }],
    display: [{ line: 0, depth: 0, session: 's-1', seq: 2, kind: 'u' as const, preview: '第一行', fullText: '第一行' }],
    branches: new Map(),
  }
  const host = createHost({
    prefs: { markdown: true },
    state: { results: { treeList: { code: 'ok', tree } } },
  })
  await host.controller.handleInput('/trees')
  assert.equal(host.sends().at(-1),
    '````text\n会话树（1 个会话）：\n    s-1 · /work · 当前\n      0  u 第一行 ◀\n````')
})

test('plain /trees tree text is sent as is (no code block)', async () => {
  const tree = {
    currentId: 's-1',
    count: 1,
    rootId: 's-1',
    rootCwd: '/work',
    totalRows: 1,
    currentLine: 0,
    rows: [{ line: 0, depth: 0, session: 's-1', seq: 2, kind: 'u', preview: '第一行', fullText: '第一行' }],
    display: [{ line: 0, depth: 0, session: 's-1', seq: 2, kind: 'u' as const, preview: '第一行', fullText: '第一行' }],
    branches: new Map(),
  }
  const host = createHost({ state: { results: { treeList: { code: 'ok', tree } } } })
  await host.controller.handleInput('/trees')
  assert.equal(host.sends().at(-1), '会话树（1 个会话）：\n    s-1 · /work · 当前\n      0  u 第一行 ◀')
})

test('markdown /trees error replies (usage error, out of range) stay plain text, not code blocks', async () => {
  const tree = {
    currentId: 's-1',
    count: 1,
    rootId: 's-1',
    rootCwd: '/work',
    totalRows: 1,
    currentLine: 0,
    rows: [{ line: 0, depth: 0, session: 's-1', seq: 2, kind: 'u', preview: '第一行', fullText: '第一行' }],
    display: [{ line: 0, depth: 0, session: 's-1', seq: 2, kind: 'u' as const, preview: '第一行', fullText: '第一行' }],
    branches: new Map(),
  }
  const host = createHost({
    prefs: { markdown: true },
    state: { results: { treeList: { code: 'ok', tree } } },
  })
  await host.controller.handleInput('/trees 5')
  assert.equal(host.sends().at(-1), '用法：/trees | /trees abs <起> <止> | /trees <起> <止>')
  // 范围与树没有交集：参数错误并提示有效行号，不进代码块
  await host.controller.handleInput('/trees abs 100 200')
  assert.equal(host.sends().at(-1), '参数错误，无可显示内容，当前有效树行编号为0-0。')
})

test('markdown edit bubble: fixed lead line, blank-line separated, original verbatim (no fence)', async () => {
  const host = createHost({
    prefs: { markdown: true },
    state: { results: { rewind: { code: 'ok', id: 'branch-1', receipt: 'message', restoreText: '原文第一行\n原文第二行' } } },
  })
  await host.controller.handleInput('/rewind 1')
  assert.deepEqual(host.sends().slice(-2), [
    '已回退到该消息之前。新会话 branch-1；原会话保留，可用 /resume 切回。',
    '已删除输入框内容（可复制编辑）：\n\n原文第一行\n原文第二行',
  ])
})
