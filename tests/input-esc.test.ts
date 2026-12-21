import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.js'

test('layer 3: cancel only, no separate confirmation', async () => {
  const host = createHost()
  host.setRunning(true)
  await host.controller.handleInput('/esc')
  assert.deepEqual(host.types(), ['cancel'])
  assert.deepEqual(host.sends(), [])
  assert.deepEqual(host.calls.find(call => call.type === 'cancel')!.cause, { kind: 'user' }) // 上一行 types() 已含 cancel
})

test('layer 3 swallows a cancel error', async () => {
  const host = createHost({ state: { cancelThrows: true } })
  host.setRunning(true)
  await host.controller.handleInput('/esc')
  assert.deepEqual(host.types(), ['cancel'])
  assert.ok(host.warnings.length >= 1)
})

test('layer 4: abort the compact signal, clear gate, confirm, do not cancel the agent or touch inbox', async () => {
  const host = createHost()
  let signal: AbortSignal | undefined
  host.ctx.commands.execute = (...args) => {
    signal = args[3]
    host.calls.push({ type: 'execute', args })
    return new Promise(() => {})
  }
  await host.controller.handleInput('/compact')
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 1)

  assert.ok(signal) // 上一行 /compact 已触发 execute
  await host.controller.handleInput('/esc')
  assert.equal(signal.aborted, true)
  assert.equal(host.sends().at(-1), '[已取消] 压缩已停止。')
  assert.equal(host.calls.filter(call => call.type === 'cancel').length, 0)

  // gate 已清：/new 不再被压缩 gate 拦截（走 running=idle 的 prepareNew）
  await host.controller.handleInput('/new')
  assert.equal(host.calls.filter(call => call.type === 'prepareNew').length, 1)
})

test('layer 5: idle with no interaction and no manual compaction is a silent no-op', async () => {
  const host = createHost()
  await host.controller.handleInput('/esc')
  assert.deepEqual(host.calls, [])
})

test('layer 3 wins over layer 4 when a run is already running during compaction', async () => {
  const host = createHost()
  host.ctx.commands.execute = (...args) => {
    host.calls.push({ type: 'execute', args })
    return new Promise(() => {})
  }
  await host.controller.handleInput('/compact')
  host.setRunning(true)
  await host.controller.handleInput('/esc')
  assert.deepEqual(host.types().slice(-1), ['cancel'])
  assert.equal(host.sends().some(text => text === '[已取消] 压缩已停止。'), false)
})

test('interaction pending: /esc is consumed by interactions, no turn interrupt', async () => {
  const host = createHost({ state: { interactionsActive: true } })
  host.setRunning(true)
  await host.controller.handleInput('/esc')
  assert.deepEqual(host.types(), ['interactionInput'])
  assert.equal(host.calls.some(call => call.type === 'cancel'), false)
})
