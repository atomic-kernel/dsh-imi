// title.ts 纯函数单测：/sessions 会话名称消化（回退链、last-wins、human 判定、整形）。
// 设计见 docs/impl/sessions-name-window.md §5；口径对齐 dsh-tui digest.ts（偏差清单 §7）。

import test from 'node:test'
import assert from 'node:assert/strict'

import { SESSIONS_NAME_LIMIT, digestTitle, sessionName } from '../dist/src/session/title.js'
import type { FamilyEvent } from '../src/session/family.js'

const ev = (seq: number, type: string, data: unknown): FamilyEvent => ({ type, seq, time: seq + 1, data })

test('SESSIONS_NAME_LIMIT is 50', () => {
  assert.equal(SESSIONS_NAME_LIMIT, 50)
})

test('digestTitle: last non-empty session/title wins', () => {
  assert.equal(digestTitle([
    ev(0, 'session', {}),
    ev(1, 'session/title', { title: '第一版' }),
    ev(2, 'session/title', { title: '  ' }), // 空白 = 缺失，不覆盖已见
    ev(3, 'session/title', { title: '' }),
    ev(4, 'session/title', { title: '最后版' }),
    ev(5, 'session/title', {}), // 非字符串 title：跳过
    ev(6, 'session/title', { title: 42 }),
  ]), '最后版')
})

test('digestTitle: title takes precedence over the first human message', () => {
  const events = [
    ev(0, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '首条消息' }] }),
    ev(1, 'session/title', { title: '标题' }),
  ]
  assert.equal(digestTitle(events), '标题')
})

test('digestTitle: title text is shaped to the first non-empty line and truncated to 50', () => {
  assert.equal(digestTitle([ev(0, 'session/title', { title: '  前导\n第二行' })]), '前导')
  const long = 'x'.repeat(60)
  const shaped = digestTitle([ev(0, 'session/title', { title: long })])
  assert.equal(shaped, `${'x'.repeat(50)}…`)
  assert.equal(shaped.length, 51)
  const exact = 'y'.repeat(50)
  assert.equal(digestTitle([ev(0, 'session/title', { title: exact })]), exact)
})

test('digestTitle: first human message fallback with loose source judgment', () => {
  // kind === 'user' 是人类
  assert.equal(digestTitle([
    ev(0, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }),
  ]), 'hello')
  // source 缺失/null 也算人类（对齐 dsh-tui isHumanSource）
  assert.equal(digestTitle([
    ev(0, 'user/message', { content: [{ type: 'text', text: 'no source' }] }),
    ev(1, 'user/message', { source: null, content: [{ type: 'text', text: 'null source' }] }),
  ]), 'no source')
  // 非人类 source 跳过
  assert.equal(digestTitle([
    ev(0, 'user/message', { source: { kind: 'plugin' }, content: [{ type: 'text', text: '注入' }] }),
    ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '真人' }] }),
  ]), '真人')
  // source 非对象：不算人类
  assert.equal(digestTitle([
    ev(0, 'user/message', { source: 'user', content: [{ type: 'text', text: '字符串' }] }),
    ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '真人' }] }),
  ]), '真人')
})

test('digestTitle: textless human messages are skipped; multiline takes the first non-empty line', () => {
  assert.equal(digestTitle([
    ev(0, 'user/message', { source: { kind: 'user' }, content: [] }), // 无文本
    ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] }), // 空白文本
    ev(2, 'user/message', { source: { kind: 'user' }, content: [
      { type: 'text', text: '\n第一行\n第二行' },
      { type: 'text', text: '尾随' },
    ] }), // 全 text parts 拼接后取首个非空行
  ]), '第一行')
  // content 非数组（textOfMessage 口径）→ 无文本
  assert.equal(digestTitle([
    ev(0, 'user/message', { source: { kind: 'user' }, content: 'plain string' }),
    ev(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '数组' }] }),
  ]), '数组')
})

test('digestTitle returns null on empty or nameless logs', () => {
  assert.equal(digestTitle([]), null)
  assert.equal(digestTitle([ev(0, 'session', {}), ev(1, 'assistant/message', {})]), null)
  // 只有空白 title + 无人类消息
  assert.equal(digestTitle([ev(0, 'session/title', { title: ' ' })]), null)
})

test('sessionName: log title passes through, cwd basename is the last resort', () => {
  assert.equal(sessionName('标题', '/work'), '标题')
  assert.equal(sessionName(null, '/home/x/proj'), 'proj')
  assert.equal(sessionName('', '/home/x/proj'), 'proj')
  // 尾随分隔符按 POSIX basename
  assert.equal(sessionName(null, '/home/x/proj/'), 'proj')
  assert.equal(sessionName(null, 'proj'), 'proj')
  // cwd 缺失/空/根目录 → ''（input 渲染 '--'；node basename('/') 亦为空串，与 dsh-tui 同口径）
  assert.equal(sessionName(null, null), '')
  assert.equal(sessionName(null, ''), '')
  assert.equal(sessionName('', ''), '')
  assert.equal(sessionName(null, '/'), '')
})
