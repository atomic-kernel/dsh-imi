// render 的媒体部件（media.md §5.1 正文抽图、§5.2 present 文件）：直接断言 BubblePart[]。
// readable 注入为假函数（不碰文件系统）；`renderText` 夹具不适用于这里——媒体要按部件断言。

import test from 'node:test'
import assert from 'node:assert/strict'

import { render } from '../dist/src/output/render.js'
import { fenced } from '../dist/src/output/format.js'
import type { ResultBlock, ToolBlock } from '../src/output/blocks.js'
import type { ReadableFn, RenderPrefs } from '../src/output/render.js'

const SEP = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'

function prefs(overrides: Partial<RenderPrefs> = {}): RenderPrefs {
  return {
    showTools: { pattern: /.*/, maxArgLines: 1 },
    showToolsResult: { pattern: /.*/, maxResultLines: 20 },
    showThinking: { enabled: true, maxLines: 3, maxWidth: 80 },
    showCompactSummary: { maxLines: 3 },
    showSubagentResult: true,
    argsLineWidth: 150,
    toolResultsLineWidth: 500,
    textResultsLineWidth: 10000,
    separator: SEP,
    markdown: false,
    ...overrides,
  }
}

const PNG = '/tmp/a.png'
const SPACED = '/tmp/a b.png'
const PDF = '/tmp/x.pdf'
const readable: ReadableFn = path => path === PNG || path === SPACED || path === PDF

const image = (path: string, name?: string) => ({ type: 'image' as const, path, ...(name === undefined ? {} : { name }) })
const file = (path: string, name: string) => ({ type: 'file' as const, path, name })
const text = (value: string) => ({ type: 'text' as const, text: value })

function assistant(body: string) {
  return { id: 1, kind: 'assistant', turn: 1, step: 1, reasoningText: '', text: body, thinkingMs: undefined, segments: [], metrics: {}, timer: null, done: false } as unknown as Parameters<typeof render>[0]
}

function tool(result: ToolBlock['result']) {
  return { id: 2, kind: 'tool', callId: 'c1', name: 'present', argsRaw: '{"files":[{"path":"x.pdf"}]}', result, metrics: {}, timer: null, done: false } as unknown as ToolBlock
}

function resultBlock(result: ResultBlock['result']) {
  return { id: 3, kind: 'result', callId: 'c1', name: 'present', result, metrics: {} } as unknown as ResultBlock
}

// ---------------------------------------------------------------- 正文抽图（§5.1）

test('image: a readable absolute path becomes an image part in place; text around it becomes its own parts', () => {
  assert.deepEqual(render(assistant('结果如下：\n![](/tmp/a.png)\n以上'), prefs(), readable), [
    text('结果如下：'),
    image(PNG),
    text('以上'),
  ])
  assert.deepEqual(render(assistant(`![说明](${PNG} "title")`), prefs(), readable), [image(PNG, '说明')])
  assert.deepEqual(render(assistant('![](<"/tmp/a b.png">)'), prefs(), readable), [text('![](<"/tmp/a b.png">)')])
})

test('image: alt becomes name only when non-empty; the rest of the body is edge-stripped like before', () => {
  assert.deepEqual(render(assistant('\n\n前\n![](/tmp/a.png)\n\n后\n\n'), prefs(), readable), [text('前'), image(PNG), text('后')])
  assert.deepEqual(render(assistant('![](/tmp/a.png)'), prefs(), readable), [image(PNG)])
  assert.deepEqual(render(assistant('   '), prefs(), readable), [])
})

test('image: path with spaces in angle brackets is extracted; bare relative, http(s), data and home paths stay text', () => {
  // 前后文字各自成段：只去首尾空行，行内空格保留。
  assert.deepEqual(render(assistant('看 ![图](</tmp/a b.png>) 这张'), prefs(), readable), [text('看 '), image(SPACED, '图'), text(' 这张')])
  const kept = '![a](./a.png) ![b](https://x/a.png) ![c](data:image/png;base64,xx) ![d](~/a.png) ![e](/tmp/missing.png)'
  assert.deepEqual(render(assistant(kept), prefs(), readable), [text(kept)])
})

test('image: fenced code (3 backticks), an unclosed fence and inline code are never scanned', () => {
  const fenced3 = '```\n![](/tmp/a.png)\n```'
  assert.deepEqual(render(assistant(fenced3), prefs(), readable), [text(fenced3)])
  const unclosed = '```\n![](/tmp/a.png)'
  assert.deepEqual(render(assistant(unclosed), prefs(), readable), [text(unclosed)])
  assert.deepEqual(render(assistant('`![](/tmp/a.png)`'), prefs(), readable), [text('`![](/tmp/a.png)`')])
  // 行内反引号串配对：`` `` `x` `` `` 也是一个代码串。
  assert.deepEqual(render(assistant('`` ![](/tmp/a.png) ``'), prefs(), readable), [text('`` ![](/tmp/a.png) ``')])
})

test('image: a 4-backtick fence holding an inner ``` fence and ![]() is one code block (what fenced() produces)', () => {
  const body = `结果如下：\n${fenced('```js\n![](/tmp/a.png)\n```', 'text')}\n以上`
  assert.deepEqual(render(assistant(body), prefs(), readable), [text(body)])
  assert.deepEqual(render(assistant(`${fenced('![](/tmp/a.png)', 'text')}\n![](/tmp/a.png)`), prefs(), readable), [
    text(fenced('![](/tmp/a.png)', 'text')),
    image(PNG),
  ])
})

test('image: unreadable paths stay text; without readable (attempt / realtime) nothing is extracted', () => {
  const unreadable: ReadableFn = () => false
  assert.deepEqual(render(assistant('![](/tmp/a.png)'), prefs(), unreadable), [text('![](/tmp/a.png)')])
  assert.deepEqual(render(assistant('![](/tmp/a.png)'), prefs()), [text('![](/tmp/a.png)')])
  const attempt = { id: 1, kind: 'attempt', reasoningText: '', text: '![](/tmp/a.png)', metrics: {} } as unknown as Parameters<typeof render>[0]
  assert.deepEqual(render(attempt, prefs(), readable), [text('[WARNING: 非完整块] assistant/attempt\n![](/tmp/a.png)')])
})

test('image: extraction does not depend on markdown and the thinking section keeps its place', () => {
  const block = { ...assistant('![](/tmp/a.png)'), reasoningText: '想想' } as unknown as Parameters<typeof render>[0]
  assert.deepEqual(render(block, prefs(), readable), [text(`[思考（共1行）]\n想想\n${SEP}`), image(PNG)])
  // 末尾 text 部件（这里是分隔符）同样去首尾空行。
  assert.deepEqual(render(block, prefs({ markdown: true }), readable), [text('_思考（共1行）_\n> 想想\n\n---'), image(PNG)])
})

// ---------------------------------------------------------------- present 文件（§5.2）

test('present: readable Presented paths become file parts after the unit text, in both B and C', () => {
  const ok = { text: `Presented ${PDF}\nPresented /tmp/gone.pdf`, isError: false }
  // 声明 1 个、结果 2 行：对不上时正文回落到声明路径（既有规则）；文件部件只认结果里可读的 Presented 行。
  assert.deepEqual(render(tool(ok), prefs(), readable), [text('[present] 1 个文件\nx.pdf'), file(PDF, 'x.pdf')])
  // C 气泡只有结果：按结果里的 Presented 行逐行列出（读不到的也列，但不发文件部件）。
  assert.deepEqual(render(resultBlock(ok), prefs(), readable), [text('[工具结果] present(callId: c1)\n/tmp/x.pdf\n/tmp/gone.pdf'), file(PDF, 'x.pdf')])
  assert.deepEqual(render(tool(ok), prefs()), [text('[present] 1 个文件\nx.pdf')])
  assert.deepEqual(render(tool({ text: 'Presented relative.pdf', isError: false }), prefs(), readable), [text('[present] 1 个文件\nrelative.pdf')])
})

test('present: a failed result never delivers files', () => {
  const failed = { text: `Presented ${PDF}`, isError: true, error: { name: 'E', code: 'X' } }
  assert.deepEqual(render(tool(failed), prefs(), readable), [text('[present] 1 个文件\n[工具执行失败]\nE: X')])
})

test('present: hidden tool cards still deliver the files (media is computed outside the /show-* gates)', () => {
  const ok = { text: `Presented ${PDF}`, isError: false }
  const hidden = prefs({ showTools: { pattern: /^nothing/, maxArgLines: 1 } })
  assert.deepEqual(render(tool(ok), hidden, readable), [file(PDF, 'x.pdf')])
  assert.deepEqual(render(resultBlock(ok), hidden, readable), [file(PDF, 'x.pdf')])
  assert.deepEqual(render(tool(ok), prefs({ showToolsResult: { pattern: /^nothing/, maxResultLines: 1 } }), readable), [text('[present] 1 个文件'), file(PDF, 'x.pdf')])
})
