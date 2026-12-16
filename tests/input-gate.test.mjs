import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'

const COMMANDS = [
  ['help', ''], ['skills', ''], ['sessions', ''], ['status', ''], ['esc', ''],
  ['new', ''], ['resume', '1'], ['model', ''], ['effort', ''], ['permission', ''], ['preset', ''],
  ['output-interval', '1'], ['show-tools', ''], ['show-tools-result', ''],
  ['show-thinking', ''], ['show-compact-summary', ''], ['show-subagent-result', ''],
  ['rewind', ''], ['fork', ''], ['trees', ''], ['tree', '1'],
  ['goal', ''], ['compact', ''],
]

test('all 23 core commands are recognized and never delivered as user messages', async () => {
  const host = createHost()
  for (const [name, args] of COMMANDS) {
    await host.controller.handleInput(`/${name}${args === '' ? '' : ` ${args}`}`)
  }
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'steer').length, 0)
  assert.equal(host.warnings.length, 0)
})

test('running gate rejects /new, /model, /compact and /preset', async () => {
  const host = createHost()
  host.setRunning(true)
  host.state.executeResult = { commandId: 'c', result: { kind: 'success', text: '' } }

  await host.controller.handleInput('/new')
  await host.controller.handleInput('/model')
  await host.controller.handleInput('/compact')
  await host.controller.handleInput('/preset')
  assert.deepEqual(host.sends(), [
    '当前回合运行中，先 /esc 中断后再 /new。',
    '模型切换仅在空闲时可用。',
    '当前回合运行中，先 /esc 中断后再 /compact。',
    '当前回合运行中，先 /esc 中断后再 /preset。',
  ])
  assert.equal(host.calls.filter(call => call.type === 'prepareNew').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'setModel').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 0)

  await host.controller.handleInput('/resume 1')
  await host.controller.handleInput('/effort high')
  await host.controller.handleInput('/permission workspace-write')
  await host.controller.handleInput('/status')
  await host.controller.handleInput('/help')
  await host.controller.handleInput('/output-interval 2')
  await host.controller.handleInput('/show-compact-summary 5')
  assert.equal(host.calls.filter(call => call.type === 'resume').length, 1)
  assert.equal(host.calls.filter(call => call.type === 'setReasoning').length, 1)
  assert.equal(host.calls.filter(call => call.type === 'setPermission').length, 1)
  assert.equal(host.calls.filter(call => call.type === 'setOutputInterval').length, 1)
  assert.equal(host.calls.filter(call => call.type === 'setShowCompactSummary').length, 1)
})

test('manual compaction gate rejects /new, /resume, /goal, /compact until /esc cancels', async () => {
  const host = createHost()
  let resolveExecute
  host.ctx.commands.execute = (...args) => {
    host.calls.push({ type: 'execute', args })
    return new Promise((resolve) => { resolveExecute = resolve })
  }

  await host.controller.handleInput('/compact')
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 1)

  await host.controller.handleInput('/new')
  await host.controller.handleInput('/resume 1')
  await host.controller.handleInput('/goal x')
  await host.controller.handleInput('/compact')
  await host.controller.handleInput('/preset')
  assert.deepEqual(host.sends(), [
    '压缩进行中，先 /esc 取消压缩。',
    '压缩进行中，先 /esc 取消压缩。',
    '压缩进行中，先 /esc 取消压缩。',
    '压缩进行中，先 /esc 取消压缩。',
    '压缩进行中，先 /esc 取消压缩。',
  ])
  assert.equal(host.calls.filter(call => call.type === 'prepareNew').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'resume').length, 0)

  await host.controller.handleInput('/esc')
  assert.equal(host.sends().at(-1), '[已取消] 压缩已停止。')
  resolveExecute({ commandId: 'c', result: { kind: 'success', text: '迟到的结果' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.sends().filter(text => text === '迟到的结果').length, 0)
})

test('running gate rejects /rewind, /fork and /tree with their own texts', async () => {
  const host = createHost()
  host.setRunning(true)
  await host.controller.handleInput('/rewind')
  await host.controller.handleInput('/fork')
  await host.controller.handleInput('/tree 1')
  assert.deepEqual(host.sends(), [
    '当前回合运行中，先 /esc 中断后再 /rewind。',
    '回合运行中，无法分叉会话。',
    '当前回合运行中，先 /esc 中断后再 /tree。',
  ])
  assert.equal(host.calls.filter(call => call.type === 'rewind').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'forkSession').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'treeRewind').length, 0)

  // /trees 只读：运行中可用（走 session.treeList）
  await host.controller.handleInput('/trees')
  assert.equal(host.calls.filter(call => call.type === 'treeList').length, 1)
})

test('manual compaction gate rejects /rewind, /fork and /tree; /trees stays available', async () => {
  const host = createHost()
  let resolveExecute
  host.ctx.commands.execute = (...args) => {
    host.calls.push({ type: 'execute', args })
    return new Promise((resolve) => { resolveExecute = resolve })
  }
  await host.controller.handleInput('/compact')

  await host.controller.handleInput('/rewind')
  await host.controller.handleInput('/fork')
  await host.controller.handleInput('/tree 1')
  assert.deepEqual(host.sends(), [
    '压缩进行中，先 /esc 取消压缩。',
    '压缩进行中，先 /esc 取消压缩。',
    '压缩进行中，先 /esc 取消压缩。',
  ])
  await host.controller.handleInput('/trees')
  assert.equal(host.calls.filter(call => call.type === 'treeList').length, 1)
  assert.equal(host.sends().length, 4)
  assert.deepEqual(host.sends().at(-1), '会话树（1 个会话）：\n    s-1 · /work · 当前')
  resolveExecute({ commandId: 'c', result: { kind: 'success', text: '' } })
  await new Promise(resolve => setImmediate(resolve))
})

test('no session: rewind/fork/tree/trees reply with the no-session text', async () => {
  const host = createHost()
  host.setNoSession()
  for (const line of ['/rewind', '/rewind 1', '/fork', '/trees', '/tree 1']) {
    await host.controller.handleInput(line)
  }
  assert.deepEqual(host.sends(), Array.from({ length: 5 }, () => '请先发一条普通消息创建会话。'))
})

test('rewind/tree index and trees window validation: non-natural numbers and malformed windows are usage errors', async () => {
  const host = createHost()
  host.state.results.listRewind = { code: 'no-session' }
  await host.controller.handleInput('/rewind abc')
  await host.controller.handleInput('/rewind 999999999999999999999')
  await host.controller.handleInput('/rewind -1')
  await host.controller.handleInput('/tree x')
  await host.controller.handleInput('/tree 1e23')
  await host.controller.handleInput('/tree 99999999999999999999')
  await host.controller.handleInput('/tree -1')
  await host.controller.handleInput('/trees -10')
  await host.controller.handleInput('/trees abs 0')
  assert.deepEqual(host.sends(), [
    '用法：/rewind <序号>；用 /rewind 查看列表。',
    '用法：/rewind <序号>；用 /rewind 查看列表。',
    '用法：/rewind <序号>；用 /rewind 查看列表。',
    '用法：/tree <行号>；用 /trees 查看树。',
    '用法：/tree <行号>；用 /trees 查看树。',
    '用法：/tree <行号>；用 /trees 查看树。',
    '用法：/tree <行号>；用 /trees 查看树。',
    '用法：/trees | /trees abs <起> <止> | /trees <起> <止>',
    '用法：/trees | /trees abs <起> <止> | /trees <起> <止>',
  ])

  // 编号从 0 起：/rewind 0、/tree 0 是合法编号，原样传给 controller
  await host.controller.handleInput('/rewind 0')
  await host.controller.handleInput('/tree 0')
  // + 号可省略也可写出：/rewind +1、/tree +1 不是用法错误，同样走到 controller
  await host.controller.handleInput('/rewind +1')
  await host.controller.handleInput('/tree +1')
  assert.deepEqual(host.calls.filter(call => call.type === 'rewind').map(call => call.index), [0, 1])
  assert.deepEqual(host.calls.filter(call => call.type === 'treeRewind').map(call => call.lineNo), [0, 1])
})

test('interaction active routes everything to interactions; commands are not executed', async () => {
  const host = createHost({ state: { interactionsActive: true } })
  await host.controller.handleInput('/new')
  await host.controller.handleInput('/compact')
  await host.controller.handleInput('允许')
  assert.equal(host.calls.filter(call => call.type === 'interactionInput').length, 3)
  assert.equal(host.calls.filter(call => call.type === 'prepareNew').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 0)
})
