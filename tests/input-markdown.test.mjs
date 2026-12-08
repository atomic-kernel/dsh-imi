import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'
import { helpText } from './helpers/golden-texts.mjs'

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

test('markdown status output is paragraph-separated', async () => {
  const host = createHost({ prefs: { markdown: true } })
  await host.controller.handleInput('/status')
  const text = host.sends().at(-1)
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
