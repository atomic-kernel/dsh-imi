// M4：input tail 删除后的等价性验证——串行化与异常隔离由事件循环承担。
// 真实事件队列 + 真实 loop + 真实 input controller（input-helpers 的 fake
// 宿主），取代旧「控制器内部 tail 链」的 FIFO/隔离语义：
//   1) 慢命令期间后续 inbound 不处理（loop 逐事件 await）；
//   2) 单条 dispatch 抛错被 loop catch（warn + 一条 ERROR_TEXT），后续事件继续；
//   3) 切换命令（唯一合法长 await）期间到达的输入排队，切换完成后处理。

import test from 'node:test'
import assert from 'node:assert/strict'

import { createEventLoop } from '../dist/src/events/loop.js'
import { createEventQueue } from '../dist/src/events/queue.js'
import { textBubble } from '../dist/src/backends.js'
import { createHost } from './input-helpers.js'
import type { FakeHost } from './input-helpers.js'
import type { EventLoopDeps } from '../src/events/loop.js'
import type { Logger } from '../src/host.js'
import type { SessionResult } from '../src/session/results.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

/** 组装真实 queue+loop 与 input controller；返回 { host, push, errors, done }。 */
function startLoop(host: FakeHost, { dispatch }: { dispatch?: EventLoopDeps['dispatch'] } = {}) {
  const queue = createEventQueue()
  const errors: string[] = []
  const warnings: string[] = []
  const loop = createEventLoop({
    queue,
    dispatch: dispatch ?? ((event) => {
      // 本文件只 push inbound（见下方 push），非 inbound 不会到达这里。
      assert.ok(event.type === 'inbound')
      return host.controller.handleInput(event.bubble, event.quote)
    }),
    notifyError: (text) => { errors.push(text) },
    // 假 logger：只有 warn（loop 只消费 warn）。
    logger: { warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) } } as unknown as Logger,
  })
  const done = loop.loop()
  return { queue, errors, warnings, done, push: (text: string) => queue.push({ type: 'inbound', bubble: textBubble(text), quote: [] }) }
}

test('loop FIFO: 慢命令期间后续 inbound 不处理，完成后按序投递（取代 tail）', async () => {
  const host = createHost()
  let resolvePrepare: ((value: SessionResult) => void) | undefined
  const origPrepareNew = host.session.prepareNew
  host.session.prepareNew = (path) => new Promise((resolve) => {
    host.calls.push({ type: 'prepareNew', path })
    resolvePrepare = resolve
  })
  void origPrepareNew

  const runner = startLoop(host)
  try {
    runner.push('/new /next')
    runner.push('later message')
    await flush()
    // 第一条仍在 prepareNew await：第二条不得开始（旧 tail 的等价语义，现由 loop 保证）。
    assert.equal(host.calls.filter(call => call.type === 'followup').length, 0)
    assert.equal(host.calls.filter(call => call.type === 'prepareNew').length, 1)

    assert.ok(resolvePrepare) // 上方 push('/new /next') 已触发 prepareNew
    resolvePrepare({ code: 'ok', cwd: '/next' })
    await flush()
    assert.equal(host.sends().at(0), '已准备新会话，下一条会创建会话的输入将在 /next 新建。')
    assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
    const sendIndex = host.calls.findIndex(call => call.type === 'sendRealtime')
    const followIndex = host.calls.findIndex(call => call.type === 'followup')
    assert.ok(sendIndex < followIndex)
  } finally {
    // close 前先解决挂起的 prepareNew，保证 loop 无在途 handler 后退出。
    resolvePrepare?.({ code: 'ok', cwd: '/next' })
    runner.queue.close()
    await runner.done
  }
})

test('异常隔离上移：单条 dispatch 抛错 → loop catch + 一条 ERROR_TEXT，后续事件继续', async () => {
  const host = createHost()
  // 让 handleInput 的依赖在无 try 保护处抛错（deliverMessage 的 currentAgent 读取）。
  host.session.currentAgent = () => { throw new Error('kaboom') }

  const runner = startLoop(host)
  try {
    runner.push('boom input')
    runner.push('/status')
    await flush()
    await flush()
    assert.ok(runner.warnings.some(line => line.includes('event loop dispatch failed')))
    assert.equal(runner.errors.length, 1) // 一条通用错误提示（notifyError → send actor）
    assert.equal(runner.errors[0], '[ERROR] dsh-imi内部异常')
    // 后续事件照常处理。
    assert.match(host.sends().at(-1)!, /^session: s-1/) // 上方 /status 已回复
    assert.equal(host.calls.filter(call => call.type === 'followup').length, 0)
  } finally {
    runner.queue.close()
    await runner.done
  }
})

test('切换期间输入排队：/resume 的宿主 await 完成前不处理后续 inbound', async () => {
  const host = createHost()
  let resolveResume: ((value: SessionResult) => void) | undefined
  host.session.resume = (target) => new Promise((resolve) => {
    host.calls.push({ type: 'resume', target })
    resolveResume = resolve
  })

  const runner = startLoop(host)
  try {
    runner.push('/resume 1')
    runner.push('hello after switch')
    await flush()
    // 切换进行中（唯一合法长 await）：后续输入只是排队。
    assert.equal(host.calls.filter(call => call.type === 'followup').length, 0)
    assert.equal(host.calls.filter(call => call.type === 'resume').length, 1)

    assert.ok(resolveResume) // 上方 push('/resume 1') 已触发 resume
    resolveResume({ code: 'ok', id: 's-2' })
    await flush()
    assert.equal(host.sends().at(0), '已恢复会话 s-2。')
    assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
    const resumeReplyIndex = host.calls.findIndex(call => call.type === 'sendRealtime')
    const followIndex = host.calls.findIndex(call => call.type === 'followup')
    assert.ok(resumeReplyIndex < followIndex)
  } finally {
    resolveResume?.({ code: 'ok', id: 's-2' })
    runner.queue.close()
    await runner.done
  }
})

test('loop close 丢弃未处理 inbound：第二条未开始即被丢弃', async () => {
  const host = createHost()
  let resolvePrepare: ((value: SessionResult) => void) | undefined
  host.session.prepareNew = (path) => new Promise((resolve) => {
    host.calls.push({ type: 'prepareNew', path })
    resolvePrepare = resolve
  })

  const runner = startLoop(host)
  runner.push('/new /next')
  runner.push('dropped later')
  await flush()
  const dropped = runner.queue.close()
  assert.equal(dropped.filter(event => event.type === 'inbound').length, 1) // 第二条仍在队列
  assert.ok(resolvePrepare) // 上方 push('/new /next') 已触发 prepareNew
  resolvePrepare({ code: 'ok', cwd: '/next' }) // 在途第一条处理完成后 loop 才退出
  await runner.done
  await flush()
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 0) // 被丢弃，未投递
})
