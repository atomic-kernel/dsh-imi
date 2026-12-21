import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.js'
import type { FakeHost } from './input-helpers.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

function deferredExecute(host: FakeHost) {
  // Promise executor 同步执行：初值只为类型，随即被覆盖。
  let resolve: (value: unknown) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej })
  host.ctx.commands.execute = (...args) => {
    host.calls.push({ type: 'execute', args })
    return promise
  }
  return {
    resolve: (value: unknown) => resolve(value),
    reject: (error: unknown) => reject(error),
  }
}

test('/compact without session replies fixed text and does not execute', async () => {
  const host = createHost()
  host.setNoSession()
  await host.controller.handleInput('/compact')
  assert.deepEqual(host.sends(), ['请先发一条普通消息创建会话。'])
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 0)
})

test('/compact while running is rejected', async () => {
  const host = createHost()
  host.setRunning(true)
  await host.controller.handleInput('/compact')
  assert.deepEqual(host.sends(), ['当前回合运行中，先 /esc 中断后再 /compact。'])
})

test('/compact forwards exactly /compact with [] attachments and a signal; host text is raw', async () => {
  const host = createHost()
  host.state.executeResult = { commandId: 'c', result: { kind: 'success', text: 'Compacted 3 items.' } }
  await host.controller.handleInput('/compact extra args')
  const call = host.calls.find(entry => entry.type === 'execute')
  assert.ok(call) // 上一行 /compact 已触发 execute
  assert.deepEqual(call.args.slice(0, 3), [host.agent, '/compact', []])
  assert.ok(call.args[3] instanceof AbortSignal)
  await flush()
  assert.equal(host.sends().at(-1), 'Compacted 3 items.')
})

test('/compact result mapping: success empty → done, error text → raw, error empty → error, undefined → error', async () => {
  const host = createHost()
  host.state.executeResult = { commandId: 'c', result: { kind: 'success', text: '' } }
  await host.controller.handleInput('/compact')
  await flush()
  assert.equal(host.sends().at(-1), '上下文已压缩。')

  host.state.executeResult = { commandId: 'c', result: { kind: 'error', text: '宿主错误' } }
  await host.controller.handleInput('/compact')
  await flush()
  assert.equal(host.sends().at(-1), '宿主错误')

  host.state.executeResult = { commandId: 'c', result: { kind: 'error', text: '' } }
  await host.controller.handleInput('/compact')
  await flush()
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')

  host.state.executeResult = undefined
  await host.controller.handleInput('/compact')
  await flush()
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')
})

test('/compact execute rejection/throw maps to command error', async () => {
  const host = createHost({ state: { executeThrows: true } })
  await host.controller.handleInput('/compact')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')

  const host2 = createHost()
  const pending = deferredExecute(host2)
  await host2.controller.handleInput('/compact')
  pending.reject(new Error('boom'))
  await flush()
  assert.equal(host2.sends().at(-1), '[错误] 命令执行失败。')
})

test('/esc cancels: abort signal, gate cleared, result silent even if the host resolves later', async () => {
  const host = createHost()
  const pending = deferredExecute(host)
  await host.controller.handleInput('/compact')
  const signal = host.calls.find(call => call.type === 'execute')!.args[3] // 上一行 /compact 已触发 execute
  assert.ok(signal)

  await host.controller.handleInput('/esc')
  assert.equal(signal.aborted, true)
  assert.equal(host.sends().at(-1), '[已取消] 压缩已停止。')
  pending.resolve({ commandId: 'c', result: { kind: 'success', text: '迟到结果' } })
  await flush()
  assert.equal(host.sends().some(text => text === '迟到结果'), false)
})

test('old entry settlement does not clear a new gate or emit old results', async () => {
  const host = createHost()
  const first = deferredExecute(host)
  await host.controller.handleInput('/compact')
  await host.controller.handleInput('/esc')

  let second: ((value: unknown) => void) | undefined
  host.ctx.commands.execute = (...args) => {
    host.calls.push({ type: 'execute', args })
    return new Promise((resolve) => { second = resolve })
  }
  await host.controller.handleInput('/compact')
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 2)

  first.resolve({ commandId: 'c1', result: { kind: 'success', text: '旧结果' } })
  await flush()
  assert.equal(host.sends().some(text => text === '旧结果'), false)

  // 新 gate 仍在
  await host.controller.handleInput('/new')
  assert.equal(host.sends().at(-1), '压缩进行中，先 /esc 取消压缩。')

  assert.ok(second) // 上方第二个 /compact 已触发 execute
  second({ commandId: 'c2', result: { kind: 'success', text: '新结果' } })
  await flush()
  assert.equal(host.sends().at(-1), '新结果')
})

test('close aborts the active compact signal silently', async () => {
  const host = createHost()
  const pending = deferredExecute(host)
  await host.controller.handleInput('/compact')
  const signal = host.calls.find(call => call.type === 'execute')!.args[3] // 上一行 /compact 已触发 execute
  assert.ok(signal)
  host.controller.close()
  assert.equal(signal.aborted, true)
  pending.resolve({ commandId: 'c', result: { kind: 'success', text: '关闭后结果' } })
  await flush()
  assert.equal(host.sends().length, 0)
})
