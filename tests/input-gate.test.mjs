import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'

const COMMANDS = [
  ['help', ''], ['skills', ''], ['sessions', ''], ['status', ''], ['esc', ''],
  ['new', ''], ['resume', '1'], ['model', ''], ['effort', ''], ['permission', ''], ['preset', ''],
  ['output-interval', '1'], ['show-tools', ''], ['show-tools-result', ''],
  ['show-thinking', ''], ['show-compact-summary', ''], ['show-subagent-result', ''],
  ['goal', ''], ['compact', ''],
]

test('all 19 core commands are recognized and never delivered as user messages', async () => {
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

test('interaction active routes everything to interactions; commands are not executed', async () => {
  const host = createHost({ state: { interactionsActive: true } })
  await host.controller.handleInput('/new')
  await host.controller.handleInput('/compact')
  await host.controller.handleInput('允许')
  assert.equal(host.calls.filter(call => call.type === 'interactionInput').length, 3)
  assert.equal(host.calls.filter(call => call.type === 'prepareNew').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 0)
})
