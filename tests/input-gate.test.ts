import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.js'

const COMMANDS = [
  ['help', ''], ['skills', ''], ['sessions', ''], ['status', ''], ['esc', ''],
  ['new', ''], ['resume', '1'], ['model', ''], ['effort', ''], ['permission', ''], ['preset', ''],
  ['cua', ''],
  ['pending', ''],
  ['output-interval', '1'], ['show-tools', ''], ['show-tools-result', ''],
  ['show-thinking', ''], ['show-compact-summary', ''], ['show-subagent-result', ''],
  ['rewind', ''], ['fork', ''], ['trees', ''], ['tree', '1'],
  ['goal', ''], ['compact', ''],
]

test('every core command is recognized and never delivered as a user message', async () => {
  const host = createHost()
  for (const [name, args] of COMMANDS) {
    await host.controller.handleInput(`/${name}${args === '' ? '' : ` ${args}`}`)
  }
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'steer').length, 0)
  assert.equal(host.warnings.length, 0)
})

test('running gate rejects /new, /model, /compact, /preset and /cua', async () => {
  const host = createHost()
  host.setRunning(true)
  host.state.executeResult = { commandId: 'c', result: { kind: 'success', text: '' } }

  await host.controller.handleInput('/new')
  await host.controller.handleInput('/model')
  await host.controller.handleInput('/compact')
  await host.controller.handleInput('/preset')
  await host.controller.handleInput('/cua')
  assert.deepEqual(host.sends(), [
    '当前回合运行中，先 /esc 中断后再 /new。',
    '模型切换仅在空闲时可用。',
    '当前回合运行中，先 /esc 中断后再 /compact。',
    '当前回合运行中，先 /esc 中断后再 /preset。',
    '当前回合运行中，先 /esc 中断后再 /cua。',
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

test('manual compaction gate rejects /new, /resume, /goal, /compact, /preset, /cua until /esc cancels', async () => {
  const host = createHost()
  let resolveExecute: ((value: unknown) => void) | undefined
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
  await host.controller.handleInput('/cua')
  assert.deepEqual(host.sends(), [
    '压缩进行中，先 /esc 取消压缩。',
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
  assert.ok(resolveExecute) // 上方 /compact 已触发 execute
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
  let resolveExecute: ((value: unknown) => void) | undefined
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
  assert.ok(resolveExecute) // 上方 /compact 已触发 execute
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
  await host.controller.handleInput('/pending add x') // 等待审批/问卷时由分流第 0 步拦截，/pending 不执行
  assert.equal(host.calls.filter(call => call.type === 'interactionInput').length, 4)
  assert.equal(host.calls.filter(call => call.type === 'prepareNew').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 0)
})

// ---------------------------------------------------------------- /pending（impl pending-command §2.8）

const PENDING_GATE = '当前没有运行中的回合；/pending 在回合运行中排队。'
const PENDING_USAGE = '用法：/pending [add <消息内容> | list | remove <编号>]'
const PENDING_TOUCH = ['inputBegin', 'followup', 'steer', 'pendingList', 'removePending']

test('/pending gate comes before parsing: not in turn → gate text for any arguments, nothing touched', async () => {
  const host = createHost()
  await host.controller.handleInput('/pending') // 无会话、无参：门禁文案而非用法
  await host.controller.handleInput('/pending add x')
  await host.controller.handleInput('/pending list')
  await host.controller.handleInput('/pending remove -1')
  host.setRunning(true) // running 但不在回合内（turn 间隙/退场窗口）
  await host.controller.handleInput('/pending list')
  assert.deepEqual(host.sends(), Array(5).fill(PENDING_GATE))
  assert.equal(host.calls.filter(call => PENDING_TOUCH.includes(call.type)).length, 0)
  assert.equal(host.calls.filter(call => call.type === 'ensureSession').length, 0)
})

test('/pending on a host without the turn-boundary projection (DSH < 0.2.2-alpha.2): upgrade notice for any arguments, nothing touched', async () => {
  const host = createHost()
  host.state.pendingSupported = false
  host.setRunning(true)
  host.state.inTurn = true // 即便宿主报告在回合内，缺投影时仍是升级提示，不投递
  for (const text of ['/pending', '/pending add x', '/pending list', '/pending remove -1']) {
    await host.controller.handleInput(text)
  }
  assert.deepEqual(host.sends(), Array(4).fill('[错误] 请升级 DSH 后使用该命令。'))
  assert.equal(host.calls.filter(call => PENDING_TOUCH.includes(call.type)).length, 0)
  assert.equal(host.calls.filter(call => call.type === 'ensureSession').length, 0)
})

test('/pending usage errors are checked only in turn', async () => {
  const host = createHost()
  host.setRunning(true)
  host.state.inTurn = true
  for (const text of ['/pending', '/pending add', '/pending remove', '/pending remove -1', '/pending remove 1 2', '/pending remove x']) {
    await host.controller.handleInput(text)
  }
  assert.deepEqual(host.sends(), Array(6).fill(PENDING_USAGE))
  assert.equal(host.calls.filter(call => call.type === 'inputBegin').length, 0)
})

test('/pending add delivers queued and replies with the list (preview: first non-empty line, truncated)', async () => {
  const host = createHost()
  host.setRunning(true)
  host.state.inTurn = true
  host.state.pendingList = [{ no: 0, text: 'A', images: [], files: [] }, { no: 1, text: 'x'.repeat(130), images: [], files: [] }, { no: 2, text: '\n  多行消息  \n第二行', images: [], files: [] }]
  await host.controller.handleInput('/pending add hello')
  assert.deepEqual(host.types(), ['inputBegin', 'followup', 'pendingList', 'sendRealtime'])
  assert.deepEqual(host.calls.find(call => call.type === 'inputBegin')!.options, { steer: false, queued: { text: 'hello', images: [], files: [] } }) // 上一行 types() 已含 inputBegin
  assert.deepEqual(host.sends(), [`0. A\n1. ${'x'.repeat(120)}…\n2. 多行消息`])
})

test('/pending list: empty text or numbered lines; remove: success is silent, failure is not-found', async () => {
  const host = createHost()
  host.setRunning(true)
  host.state.inTurn = true
  await host.controller.handleInput('/pending list extra') // list 忽略多余参数
  assert.deepEqual(host.sends(), ['当前没有排队的消息。'])
  host.state.pendingList = [{ no: 3, text: 'C', images: [], files: [] }]
  await host.controller.handleInput('/pending list')
  assert.deepEqual(host.sends().at(-1), '3. C')

  host.state.removePendingResult = true
  await host.controller.handleInput('/pending remove 3')
  assert.deepEqual(host.calls.find(call => call.type === 'removePending'), { type: 'removePending', no: 3 })
  assert.equal(host.sends().length, 2) // 成功无回复：[INFO] 由 machine 发

  host.state.removePendingResult = false
  await host.controller.handleInput('/pending remove +4')
  assert.deepEqual(host.calls.filter(call => call.type === 'removePending').at(-1), { type: 'removePending', no: 4 })
  assert.deepEqual(host.sends().at(-1), '没有找到该排队消息：4。')
  assert.equal(host.calls.filter(call => call.type === 'pendingList').length, 2)
})

test('/pending add with failed delivery sends no list reply', async () => {
  const host = createHost({ state: { followupThrows: true } })
  host.setRunning(true)
  host.state.inTurn = true
  await host.controller.handleInput('/pending add x')
  assert.deepEqual(host.types(), ['inputBegin', 'followup', 'inputDeliveryFailed'])
  assert.deepEqual(host.sends(), [])
})
