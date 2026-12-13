import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseOutputInterval, parseShowRule, parseShowThinking,
} from '../dist/input/slash.js'
import { createHost } from './input-helpers.mjs'

test('parseOutputInterval accepts plain decimals in 0..86400 only', () => {
  assert.equal(parseOutputInterval('0'), 0)
  assert.equal(parseOutputInterval('1.5'), 1.5)
  assert.equal(parseOutputInterval('86400'), 86400)
  assert.equal(parseOutputInterval('86400.1'), null)
  assert.equal(parseOutputInterval('1e3'), null)
  assert.equal(parseOutputInterval('-1'), null)
  assert.equal(parseOutputInterval('1.5.5'), null)
  assert.equal(parseOutputInterval('abc'), null)
  assert.equal(parseOutputInterval(''), null)
})

test('parseShowRule needs a non-empty compilable regex and integer >= -1', () => {
  assert.deepEqual(parseShowRule('.* 2'), { pattern: /.*/, maxLines: 2 })
  assert.deepEqual(parseShowRule('a b 3'), { pattern: /a b/, maxLines: 3 })
  assert.deepEqual(parseShowRule('.* -1'), { pattern: /.*/, maxLines: -1 })
  assert.equal(parseShowRule('20'), null)
  assert.equal(parseShowRule('  20'), null)
  assert.equal(parseShowRule('['), null)
  assert.equal(parseShowRule('.* -2'), null)
  assert.equal(parseShowRule('.* 1.5'), null)
})

test('parseShowThinking accepts an optional line count defaulting to 3', () => {
  assert.deepEqual(parseShowThinking('on 20'), { enabled: true, maxLines: 20 })
  assert.deepEqual(parseShowThinking('off -1'), { enabled: false, maxLines: -1 })
  assert.deepEqual(parseShowThinking('on'), { enabled: true, maxLines: 3 })
  assert.deepEqual(parseShowThinking('off'), { enabled: false, maxLines: 3 })
  assert.equal(parseShowThinking('ON 20'), null)
  assert.equal(parseShowThinking('on 2x'), null)
  assert.equal(parseShowThinking('on 1.5'), null)
})

test('/output-interval success and usage boundaries', async () => {
  const host = createHost()
  for (const raw of ['0', '1.5', '86400']) {
    await host.controller.handleInput(`/output-interval ${raw}`)
    const call = host.calls.filter(entry => entry.type === 'setOutputInterval').at(-1)
    assert.equal(call.sec, Number(raw))
    assert.equal(host.sends().at(-1), `输出间隔：${String(Number(raw))}s`)
  }
  for (const raw of ['86400.1', '1e3', '-1', 'abc']) {
    await host.controller.handleInput(`/output-interval ${raw}`)
    assert.equal(host.sends().at(-1), '用法：/output-interval <秒>')
  }
})

test('/resume with no args prints usage without calling session', async () => {
  const host = createHost()
  await host.controller.handleInput('/resume')
  assert.equal(host.sends().at(-1), '用法：/resume <序号|id>；用 /sessions 查看列表。')
  assert.equal(host.calls.filter(call => call.type === 'resume').length, 0)
})

test('/new trims path and passes undefined when empty', async () => {
  const host = createHost()
  await host.controller.handleInput('/new    /tmp/x   ')
  assert.equal(host.calls.find(call => call.type === 'prepareNew').path, '/tmp/x')
  await host.controller.handleInput('/new')
  assert.equal(host.calls.filter(call => call.type === 'prepareNew').at(-1).path, undefined)
})

test('/show-tools argument rules and usage texts', async () => {
  const host = createHost()
  await host.controller.handleInput('/show-tools .*')
  assert.equal(host.sends().at(-1), '用法：/show-tools <正则> <行数>')

  await host.controller.handleInput('/show-tools    .*    4')
  assert.equal(host.sends().at(-1), '工具调用过滤：/.*/，命令行最多 4 行。')

  await host.controller.handleInput('/show-tools [ 2')
  assert.equal(host.sends().at(-1), '用法：/show-tools <正则> <行数>')

  await host.controller.handleInput('/show-tools .* -2')
  assert.equal(host.sends().at(-1), '用法：/show-tools <正则> <行数>')

  await host.controller.handleInput('/show-tools-result')
  assert.equal(host.sends().at(-1), '工具结果过滤：/.*/，最多 20 行。')
  await host.controller.handleInput('/show-tools-result x')
  assert.equal(host.sends().at(-1), '用法：/show-tools-result <正则> <行数>')
})

test('/show-thinking defaults omitted lines to 3 and keeps old setting on invalid input', async () => {
  const host = createHost()
  await host.controller.handleInput('/show-thinking on')
  assert.equal(host.sends().at(-1), '思考：on，最多 3 行。')
  assert.deepEqual(host.calls.find(call => call.type === 'setShowThinking'), {
    type: 'setShowThinking', enabled: true, maxLines: 3,
  })

  await host.controller.handleInput('/show-thinking bad')
  assert.equal(host.sends().at(-1), '用法：/show-thinking <on|off> [行数]')
  assert.equal(host.calls.filter(call => call.type === 'setShowThinking').length, 1)

  await host.controller.handleInput('/show-thinking off 3')
  assert.equal(host.sends().at(-1), '思考：off，最多 3 行。')

  await host.controller.handleInput('/show-compact-summary perhaps')
  assert.equal(host.sends().at(-1), '用法：/show-compact-summary <行数>')
  await host.controller.handleInput('/show-compact-summary -2')
  assert.equal(host.sends().at(-1), '用法：/show-compact-summary <行数>')
  assert.equal(host.calls.filter(call => call.type === 'setShowCompactSummary').length, 0)

  await host.controller.handleInput('/show-compact-summary 0')
  assert.equal(host.sends().at(-1), '压缩摘要：最多 0 行。')
  assert.deepEqual(host.calls.find(call => call.type === 'setShowCompactSummary'), {
    type: 'setShowCompactSummary', maxLines: 0,
  })

  await host.controller.handleInput('/show-subagent-result ON')
  assert.equal(host.sends().at(-1), '用法：/show-subagent-result <on|off>')
  assert.equal(host.calls.filter(call => call.type === 'setShowSubagentResult').length, 0)
})
