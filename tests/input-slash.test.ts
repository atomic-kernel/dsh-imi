import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseCuaArgs, parseIndexToken, parsePendingArgs, parseSessionsWindow, parseSlash, parseTreeWindowSpec,
} from '../dist/src/input/slash.js'
import { createHost } from './input-helpers.js'

test('parseSessionsWindow maps argument grammar to a 0-based closed range', () => {
  assert.deepEqual(parseSessionsWindow(''), { start: 0, end: 9 })
  assert.deepEqual(parseSessionsWindow('   '), { start: 0, end: 9 })
  assert.deepEqual(parseSessionsWindow('5'), { start: 0, end: 4 })
  assert.deepEqual(parseSessionsWindow(' 12 '), { start: 0, end: 11 })
  // 数量 0 是空窗口 [0, -1]；-1 = 全部
  assert.deepEqual(parseSessionsWindow('0'), { start: 0, end: -1 })
  assert.deepEqual(parseSessionsWindow('-1'), { start: 0, end: Infinity })
  // 双参：/sessions 输出里的编号（闭区间）或 -1（无穷大）
  assert.deepEqual(parseSessionsWindow('3 7'), { start: 3, end: 7 })
  assert.deepEqual(parseSessionsWindow('1 2'), { start: 1, end: 2 })
  assert.deepEqual(parseSessionsWindow(' 4  9 '), { start: 4, end: 9 })
  assert.deepEqual(parseSessionsWindow('0 9'), { start: 0, end: 9 })
  assert.deepEqual(parseSessionsWindow('4 4'), { start: 4, end: 4 })
  assert.deepEqual(parseSessionsWindow('0 -1'), { start: 0, end: Infinity })
  assert.deepEqual(parseSessionsWindow('-1 -1'), { start: Infinity, end: Infinity })
  assert.deepEqual(parseSessionsWindow('5 -1'), { start: 5, end: Infinity })
  // 00 是整数 0；+ 号可省略
  assert.deepEqual(parseSessionsWindow('00 3'), { start: 0, end: 3 })
  assert.deepEqual(parseSessionsWindow('+3'), { start: 0, end: 2 })
  assert.deepEqual(parseSessionsWindow('3 +7'), { start: 3, end: 7 })
})

test('parseSessionsWindow rejects illegal forms as usage errors', () => {
  for (const args of ['7 3', '-1 5', '-1 -2', '-2', '++3', '1.5', 'abc', '3 x',
    '1 2 3', '1 2 extra', '999999999999999999999', '1 999999999999999999999', '5,']) {
    assert.equal(parseSessionsWindow(args), null, `args=${JSON.stringify(args)}`)
  }
})

test('parseTreeWindowSpec accepts none/abs/relative forms; sign is optional', () => {
  assert.deepEqual(parseTreeWindowSpec(''), { mode: 'none' })
  assert.deepEqual(parseTreeWindowSpec('   '), { mode: 'none' })
  assert.deepEqual(parseTreeWindowSpec(' abs 0 -1'), { mode: 'abs', from: 0, to: Infinity })
  assert.deepEqual(parseTreeWindowSpec('abs 3 5'), { mode: 'abs', from: 3, to: 5 })
  assert.deepEqual(parseTreeWindowSpec('abs +3 +5'), { mode: 'abs', from: 3, to: 5 })
  assert.deepEqual(parseTreeWindowSpec('abs 5 -1'), { mode: 'abs', from: 5, to: Infinity })
  assert.deepEqual(parseTreeWindowSpec('abs -1 -1'), { mode: 'abs', from: Infinity, to: Infinity })
  assert.deepEqual(parseTreeWindowSpec('abs 0 0'), { mode: 'abs', from: 0, to: 0 })
  assert.deepEqual(parseTreeWindowSpec('-30 +40'), { mode: 'rel', from: -30, to: 40 })
  assert.deepEqual(parseTreeWindowSpec('-30 40'), { mode: 'rel', from: -30, to: 40 })
  assert.deepEqual(parseTreeWindowSpec('3 5'), { mode: 'rel', from: 3, to: 5 })
  assert.deepEqual(parseTreeWindowSpec('0 10'), { mode: 'rel', from: 0, to: 10 })
  // -0 就是 0（当前行）
  assert.deepEqual(parseTreeWindowSpec('-0 5'), { mode: 'rel', from: 0, to: 5 })
  assert.deepEqual(parseTreeWindowSpec('-0 +0'), { mode: 'rel', from: 0, to: 0 })
})

test('parseTreeWindowSpec rejects usage errors: token count, non-integers, abs range, reversed ends', () => {
  for (const args of ['-10', 'abs', 'abs 0', 'abs 0 -1 5', 'abs a b', 'abs -2 5', '5', 'a b',
    '-+1 +2', '1e5 6', '999999999999999999999 5',
    // 止 < 起（abs 的 -1 视为无穷大），不自动互换
    'abs -1 5', 'abs 5 -2', 'abs -1 0', 'abs 3 2', '-5 -6', '+5 -0']) {
    assert.equal(parseTreeWindowSpec(args), null, `args=${JSON.stringify(args)}`)
  }
})

test('parseIndexToken accepts natural numbers only (no -1)', () => {
  assert.equal(parseIndexToken('0'), 0)
  assert.equal(parseIndexToken('7'), 7)
  assert.equal(parseIndexToken('+7'), 7)
  for (const token of ['-1', '-0', '++7', '1e23', '99999999999999999999', 'abc', '']) {
    assert.equal(parseIndexToken(token), null, `token=${JSON.stringify(token)}`)
  }
})

test('parsePendingArgs: subcommands by first token, otherwise the whole argument is the message', () => {
  assert.equal(parsePendingArgs(''), null)
  // list 忽略多余参数
  assert.deepEqual(parsePendingArgs('list'), { kind: 'list' })
  assert.deepEqual(parsePendingArgs('list extra args'), { kind: 'list' })
  // remove：恰好一个编号类自然数（可带 +）
  assert.deepEqual(parsePendingArgs('remove 0'), { kind: 'remove', no: 0 })
  assert.deepEqual(parsePendingArgs('remove +3'), { kind: 'remove', no: 3 })
  // add：去掉 add 与紧跟的一个空白，剩余 trim 为正文（可以是 list、remove …、以 / 开头）
  assert.deepEqual(parsePendingArgs('add hello world'), { kind: 'add', text: 'hello world' })
  assert.deepEqual(parsePendingArgs('add list'), { kind: 'add', text: 'list' })
  assert.deepEqual(parsePendingArgs('add remove 1'), { kind: 'add', text: 'remove 1' })
  assert.deepEqual(parsePendingArgs('add /esc'), { kind: 'add', text: '/esc' })
  // 无 add 前缀：整个参数是消息内容，不再二次解析
  assert.deepEqual(parsePendingArgs('hello world'), { kind: 'add', text: 'hello world' })
  assert.deepEqual(parsePendingArgs('/esc'), { kind: 'add', text: '/esc' })
  assert.deepEqual(parsePendingArgs('listy'), { kind: 'add', text: 'listy' })
  assert.deepEqual(parsePendingArgs('addition'), { kind: 'add', text: 'addition' })
  // 内部空白保留、两端 trim；分隔空白可以是换行（任意 \s）
  assert.deepEqual(parsePendingArgs('add   a  b '), { kind: 'add', text: 'a  b' })
  assert.deepEqual(parsePendingArgs('add\nfoo'), { kind: 'add', text: 'foo' })
  assert.deepEqual(parsePendingArgs('remove\t2'), { kind: 'remove', no: 2 })
})

test('parsePendingArgs rejects usage errors', () => {
  for (const args of [
    // remove：token 数不是 1、非自然数、-1、非整数、超大数
    'remove', 'remove ', 'remove -1', 'remove 1 2', 'remove x', 'remove 1.5', 'remove 99999999999999999999',
    // add 后为空
    'add', 'add ', 'add \n',
  ]) {
    assert.equal(parsePendingArgs(args), null, `args=${JSON.stringify(args)}`)
  }
})

test('parseSlash accepts any whitespace separator without trimming', () => {
  assert.deepEqual(parseSlash('/status'), { name: 'status', rawInput: '' })
  assert.deepEqual(parseSlash('/status extra'), { name: 'status', rawInput: ' extra' })
  assert.deepEqual(parseSlash('/show-tools a b 2'), { name: 'show-tools', rawInput: ' a b 2' })
  assert.deepEqual(parseSlash('/status\nhello'), { name: 'status', rawInput: '\nhello' })
  assert.equal(parseSlash(' /status'), null)
  assert.equal(parseSlash('\n/status'), null)
  assert.equal(parseSlash('> quote\n/status'), null)
  assert.equal(parseSlash('/Status'), null)
  assert.equal(parseSlash('/foo!'), null)
  assert.equal(parseSlash('/a.b'), null)
  assert.equal(parseSlash('/'), null)
  assert.equal(parseSlash('hello /status'), null)
  assert.deepEqual(parseSlash('/statusx'), { name: 'statusx', rawInput: '' }) // 未知命令名也按语法解析，后续按普通文本
})

test('parseSlash: the separator after the name may be any whitespace (U+2005)', () => {
  const S = '\u2005'
  assert.deepEqual(parseSlash(`/status${S}`), { name: 'status', rawInput: S })
  assert.deepEqual(parseSlash(`/show-tools${S}a${S}2`), { name: 'show-tools', rawInput: `${S}a${S}2` }) // rawInput 未 trim
  assert.deepEqual(parseSlash(`/trees${S}abs 0 -1`), { name: 'trees', rawInput: `${S}abs 0 -1` })
  assert.equal(parseSlash('/trees\u200b'), null) // 零宽空格不是空白
  assert.equal(parseSlash(`${S}/trees`), null) // 前导空白仍不是命令
})

test('leading whitespace and quote-prefixed slash text are ordinary messages', async () => {
  const host = createHost()
  await host.controller.handleInput(' /status')
  await host.controller.handleInput('> 引用\nstatus')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 2)
  assert.equal(host.calls.filter(call => call.type === 'sendRealtime').length, 0)
})

test('U+2005 after a core command name is still the command, not an ordinary message', async () => {
  const host = createHost()
  await host.controller.handleInput('/status\u2005')
  assert.match(host.sends()[0], /^session: s-1/)
  await host.controller.handleInput('/esc\u2005')
  assert.equal(host.calls.some(call => call.type === 'followup' || call.type === 'steer'), false)
  assert.equal(host.calls.some(call => call.type === 'skillsList'), false)
})

test('U+2005 after /trees is the command (calls treeList), not an ordinary message', async () => {
  const host = createHost()
  await host.controller.handleInput('/trees\u2005')
  assert.equal(host.calls.filter(call => call.type === 'treeList').length, 1)
  assert.equal(host.calls.some(call => call.type === 'followup' || call.type === 'steer'), false)
})

test('/status with extra args is the core command; unknown slash is ordinary text', async () => {
  const host = createHost()
  await host.controller.handleInput('/status extra')
  assert.match(host.sends()[0], /^session: s-1/)
  await host.controller.handleInput('/stop now')
  await host.controller.handleInput('/stop\u2005now')
  const followups = host.calls.filter(call => call.type === 'followup')
  assert.deepEqual(followups.map(call => call.message.content), [
    [{ type: 'text', text: '/stop now' }],
    [{ type: 'text', text: '/stop\u2005now' }],
  ])
})

test('empty and whitespace-only input are ignored with one warning each (non-bubbles are rejected upstream by inputCallback)', async () => {
  const host = createHost()
  await host.controller.handleInput('')
  await host.controller.handleInput('   \n ')
  assert.deepEqual(host.calls, [])
  assert.deepEqual(host.warnings.map(warning => warning[0]), ['[dsh-imi:input] empty bubble and quote; ignored', '[dsh-imi:input] empty bubble and quote; ignored'])
})

test('parseCuaArgs: bare = status; on|off = main switch; named switches take on|off', () => {
  assert.deepEqual(parseCuaArgs(''), { kind: 'status' })
  assert.deepEqual(parseCuaArgs('   '), { kind: 'status' })
  assert.deepEqual(parseCuaArgs('on'), { kind: 'set', name: 'enabled', value: true })
  assert.deepEqual(parseCuaArgs(' off'), { kind: 'set', name: 'enabled', value: false })
  assert.deepEqual(parseCuaArgs('system-input\u2005on'), { kind: 'set', name: 'systemInput', value: true })
  assert.deepEqual(parseCuaArgs('danger-full-access off'), { kind: 'set', name: 'dangerFullAccess', value: false })
})

test('parseCuaArgs rejects bare sub-commands, unknown switches, extra tokens and non on/off values', () => {
  for (const args of ['status', 'system-input', 'danger-full-access', 'on off', 'foo on', 'on extra',
    'system-input on extra', 'system-input maybe', 'danger-full-access yes', 'ON',
    'constructor on', 'toString off', '__proto__ on', 'hasOwnProperty off']) {
    assert.equal(parseCuaArgs(args), null, `args=${JSON.stringify(args)}`)
  }
})
