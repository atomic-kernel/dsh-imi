import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseLineLimit, parseOutputInterval, parseShowRule, parseShowThinking,
} from '../dist/src/input/slash.js'
import { createHost } from './input-helpers.js'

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
  // 超出安全整数范围的失真输入归用法错误（-1 已覆盖不限制）。
  assert.equal(parseShowRule('.* 999999999999999999999'), null)
  assert.equal(parseShowRule('.* 9007199254740992'), null)
  assert.deepEqual(parseShowRule('.* 9007199254740991'), { pattern: /.*/, maxLines: 9007199254740991 })
})

test('parseShowThinking accepts an optional line count defaulting to 3', () => {
  assert.deepEqual(parseShowThinking('on 20'), { enabled: true, maxLines: 20, maxWidth: 80 })
  assert.deepEqual(parseShowThinking('off -1'), { enabled: false, maxLines: -1, maxWidth: 80 })
  assert.deepEqual(parseShowThinking('on'), { enabled: true, maxLines: 3, maxWidth: 80 })
  assert.deepEqual(parseShowThinking('off'), { enabled: false, maxLines: 3, maxWidth: 80 })
  assert.equal(parseShowThinking('ON 20'), null)
  assert.equal(parseShowThinking('on 2x'), null)
  assert.equal(parseShowThinking('on 1.5'), null)
  assert.equal(parseShowThinking('on 999999999999999999999'), null)
  assert.equal(parseShowThinking('on 9007199254740992'), null)
  assert.deepEqual(parseShowThinking('on 9007199254740991'), { enabled: true, maxLines: 9007199254740991, maxWidth: 80 })
})

test('parseShowThinking takes an optional width defaulting to 80, a safe integer >= 1', () => {
  assert.deepEqual(parseShowThinking('on 20 80'), { enabled: true, maxLines: 20, maxWidth: 80 })
  assert.deepEqual(parseShowThinking('off 0 1'), { enabled: false, maxLines: 0, maxWidth: 1 })
  assert.deepEqual(parseShowThinking('on -1 9007199254740991'), { enabled: true, maxLines: -1, maxWidth: 9007199254740991 })
  // 宽度不能越过行数单独给出：第二个位置参数总是行数。
  assert.deepEqual(parseShowThinking('on 80'), { enabled: true, maxLines: 80, maxWidth: 80 })
  // 多余空格与前导零。
  assert.deepEqual(parseShowThinking('on   20 \t 80'), { enabled: true, maxLines: 20, maxWidth: 80 })
  assert.deepEqual(parseShowThinking('on 007 060'), { enabled: true, maxLines: 7, maxWidth: 60 })
  // 宽度 0 / 负数 / 非整数 / 超出安全整数：整体回 null（与行数非法同形）。
  for (const args of ['on 3 0', 'on 3 -1', 'on 3 1.5', 'on 3 2x', 'on 3 999999999999999999999', 'on 3 9007199254740992']) {
    assert.equal(parseShowThinking(args), null, args)
  }
  assert.equal(parseShowThinking('on -2 60'), null)
  assert.equal(parseShowThinking('on 3 60 70'), null)
})

test('parseLineLimit takes a safe integer >= -1 only', () => {
  assert.equal(parseLineLimit('3'), 3)
  assert.equal(parseLineLimit('-1'), -1)
  assert.equal(parseLineLimit('0'), 0)
  assert.equal(parseLineLimit('1.5'), null)
  assert.equal(parseLineLimit('abc'), null)
  // 超出安全整数范围的失真输入（如 1e21 级别）归用法错误。
  assert.equal(parseLineLimit('999999999999999999999'), null)
  assert.equal(parseLineLimit('9007199254740992'), null)
  assert.equal(parseLineLimit('9007199254740991'), 9007199254740991)
})

test('/output-interval success and usage boundaries', async () => {
  const host = createHost()
  for (const raw of ['0', '1.5', '86400']) {
    await host.controller.handleInput(`/output-interval ${raw}`)
    const call = host.calls.filter(entry => entry.type === 'setOutputInterval').at(-1)
    assert.ok(call) // 上一行已触发 setOutputInterval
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
  assert.equal(host.calls.find(call => call.type === 'prepareNew')!.path, '/tmp/x') // 上一行 /new 已触发 prepareNew
  await host.controller.handleInput('/new')
  assert.equal(host.calls.filter(call => call.type === 'prepareNew').at(-1)!.path, undefined) // 上一行 /new 已触发 prepareNew
})

test('/show-tools argument rules and usage texts', async () => {
  const host = createHost()
  await host.controller.handleInput('/show-tools .*')
  assert.equal(host.sends().at(-1), '用法：/show-tools <正则> <行数>')

  await host.controller.handleInput('/show-tools    .*    4')
  assert.equal(host.sends().at(-1), '工具调用过滤：/.*/，命令行最多 4 行。')

  // 行数的 + 号可省略也可写出
  await host.controller.handleInput('/show-tools foo +5')
  assert.equal(host.sends().at(-1), '工具调用过滤：/foo/，命令行最多 5 行。')

  await host.controller.handleInput('/show-tools [ 2')
  assert.equal(host.sends().at(-1), '用法：/show-tools <正则> <行数>')

  await host.controller.handleInput('/show-tools .* -2')
  assert.equal(host.sends().at(-1), '用法：/show-tools <正则> <行数>')

  await host.controller.handleInput('/show-tools-result')
  assert.equal(host.sends().at(-1), '工具结果过滤：/.*/，最多 20 行。')
  await host.controller.handleInput('/show-tools-result x')
  assert.equal(host.sends().at(-1), '用法：/show-tools-result <正则> <行数>')
})

test('/show-thinking defaults omitted lines/width to 3/80 and keeps old setting on invalid input', async () => {
  const host = createHost()
  await host.controller.handleInput('/show-thinking on')
  assert.equal(host.sends().at(-1), '思考：on，最多 3 行，每行 80 字符。')
  assert.deepEqual(host.calls.find(call => call.type === 'setShowThinking'), {
    type: 'setShowThinking', enabled: true, maxLines: 3, maxWidth: 80,
  })

  await host.controller.handleInput('/show-thinking bad')
  assert.equal(host.sends().at(-1), '用法：/show-thinking <on|off> [行数 [宽度]]')
  assert.equal(host.calls.filter(call => call.type === 'setShowThinking').length, 1)

  await host.controller.handleInput('/show-thinking on 3 0')
  assert.equal(host.sends().at(-1), '用法：/show-thinking <on|off> [行数 [宽度]]')
  assert.equal(host.calls.filter(call => call.type === 'setShowThinking').length, 1)

  await host.controller.handleInput('/show-thinking off 3')
  assert.equal(host.sends().at(-1), '思考：off，最多 3 行，每行 80 字符。')

  await host.controller.handleInput('/show-thinking off 2 80')
  assert.equal(host.sends().at(-1), '思考：off，最多 2 行，每行 80 字符。')
  assert.deepEqual(host.calls.filter(call => call.type === 'setShowThinking').at(-1), {
    type: 'setShowThinking', enabled: false, maxLines: 2, maxWidth: 80,
  })

  // 行数与宽度的 + 号可省略也可写出
  await host.controller.handleInput('/show-thinking on +5 +80')
  assert.equal(host.sends().at(-1), '思考：on，最多 5 行，每行 80 字符。')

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

  // 行数的 + 号可省略也可写出
  await host.controller.handleInput('/show-compact-summary +3')
  assert.equal(host.sends().at(-1), '压缩摘要：最多 3 行。')

  await host.controller.handleInput('/show-subagent-result ON')
  assert.equal(host.sends().at(-1), '用法：/show-subagent-result <on|off>')
  assert.equal(host.calls.filter(call => call.type === 'setShowSubagentResult').length, 0)
})

test('any whitespace works after the command name and between arguments (U+2005)', async () => {
  const S = '\u2005'
  const host = createHost()
  await host.controller.handleInput(`/new${S}/tmp/x${S}y${S}`) // 单参数：只去首尾空白
  assert.equal(host.calls.find(call => call.type === 'prepareNew')!.path, `/tmp/x${S}y`) // 上一行 /new 已触发 prepareNew
  await host.controller.handleInput(`/preset${S}standard${S}ignored`) // 多参数：按任意空白拆分
  assert.equal(host.calls.find(call => call.type === 'setPreset')!.id, 'standard') // 上一行 /preset 已触发 setPreset
  await host.controller.handleInput(`/show-thinking${S}on${S}5${S}80`)
  assert.deepEqual(host.calls.find(call => call.type === 'setShowThinking'), {
    type: 'setShowThinking', enabled: true, maxLines: 5, maxWidth: 80,
  })
  // 三条都按核心命令执行：没有当普通消息投递
  assert.equal(host.calls.some(call => call.type === 'followup' || call.type === 'steer'), false)
  assert.equal(host.calls.some(call => call.type === 'skillsList'), false)
})
