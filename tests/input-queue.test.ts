import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.js'
import type { FakeAgent } from './input-helpers.js'
import type { SkillEntry } from '../src/host.js'
import type { SessionResult } from '../src/session/results.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

test('FIFO: a slow command blocks delivery of a later input until it resolves', async () => {
  const host = createHost()
  let resolvePrepare: ((value: SessionResult) => void) | undefined
  host.session.prepareNew = () => new Promise((resolve) => { resolvePrepare = resolve })

  const first = host.controller.handleInput('/new /next')
  await flush()
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 0)

  assert.ok(resolvePrepare) // 上一行 /new 已触发 prepareNew
  resolvePrepare({ code: 'ok', cwd: '/next' })
  await first
  // M4：串行化由事件循环保证（loop 逐 inbound await）；控制器层不再有 tail。
  // 模拟 loop 语义：上一条 dispatch 完成后才发起下一条。
  await host.controller.handleInput('later message')
  assert.equal(host.sends().at(0), '已准备新会话，下一条会创建会话的输入将在 /next 新建。')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
  const sendIndex = host.calls.findIndex(call => call.type === 'sendRealtime')
  const followIndex = host.calls.findIndex(call => call.type === 'followup')
  assert.ok(sendIndex < followIndex)
})

test('single input failure is isolated: error bubble, then later inputs still work', async () => {
  const host = createHost({ state: { interactionsActive: true, interactionThrows: true } })
  await host.controller.handleInput('answer')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')

  host.state.interactionsActive = false
  await host.controller.handleInput('after')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
})

test('close drops later input silently and is idempotent; in-flight close covered below', async () => {
  const host = createHost()
  // M4：控制器内部无排队（tail 删除）——「queued input 被 close 丢弃」的排队
  // 语义归事件队列（lifecycle close 丢弃计数）；in-flight await 期间的 close
  // 由下方两个用例覆盖。这里验证 close 后新输入 no-op + 幂等。
  await host.controller.handleInput('one')
  host.controller.close()
  host.controller.close()
  await host.controller.handleInput('two')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1) // 'one' 已投递
  assert.equal(host.calls.filter(call => call.type === 'inputBegin').length, 1) // 'two' 未投递
  assert.equal(host.sends().length, 0)
})

test('/compact does not block later commands; /esc can still cancel it', async () => {
  const host = createHost()
  let resolveExecute: ((value: unknown) => void) | undefined
  host.ctx.commands.execute = (...args) => {
    host.calls.push({ type: 'execute', args })
    return new Promise((resolve) => { resolveExecute = resolve })
  }
  await host.controller.handleInput('/compact')
  await host.controller.handleInput('/status')
  assert.equal(host.calls.filter(call => call.type === 'execute').length, 1)
  assert.match(host.sends().at(-1)!, /^session: s-1/) // 上一行 /status 已回复

  await host.controller.handleInput('/esc')
  assert.equal(host.sends().at(-1), '[已取消] 压缩已停止。')
  assert.ok(resolveExecute) // 上方 /compact 已触发 execute
  resolveExecute({ commandId: 'c', result: { kind: 'success', text: '迟到' } })
  await flush()
  assert.equal(host.sends().some(text => text === '迟到'), false)
})

test('/new reply is emitted before the following input creates its session message', async () => {
  const host = createHost()
  await host.controller.handleInput('/new')
  await host.controller.handleInput('hello')
  assert.equal(host.sends().at(0), '已准备新会话，下一条会创建会话的输入将在 /work 新建。')
  assert.deepEqual(host.calls.filter(call => call.type === 'followup')[0].message.content, [
    { type: 'text', text: 'hello' },
  ])
})

test('async skills lookup stays FIFO ordered with a later message', async () => {
  const host = createHost()
  let resolveList: ((value: SkillEntry[]) => void) | undefined
  host.ctx.skills.list = () => new Promise((resolve) => { resolveList = resolve })
  const skills = host.controller.handleInput('/skills')
  await flush()
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 0)

  assert.ok(resolveList) // 上方 /skills 已触发 skills.list
  resolveList([])
  await skills
  // M4：串行化由事件循环保证；模拟 loop 语义顺序 dispatch。
  await host.controller.handleInput('after')
  assert.equal(host.sends().at(0), '没有可用的 skills。')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
})

test('close during in-flight ensureSession prevents delivery', async () => {
  const host = createHost()
  host.setNoSession()
  let resolveEnsure: ((value: FakeAgent) => void) | undefined
  host.session.ensureSession = () => new Promise((resolve) => { resolveEnsure = resolve })
  const pending = host.controller.handleInput('first')
  await flush()
  host.controller.close()
  assert.ok(resolveEnsure) // 上方 first 已触发 ensureSession
  resolveEnsure(host.agent)
  await pending
  assert.equal(host.calls.some(call => call.type === 'followup'), false)
  assert.equal(host.calls.some(call => call.type === 'noteDirectWake'), false)
})
