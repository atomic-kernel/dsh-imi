import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost, textOf } from './input-helpers.js'
import type { FakeHost } from './input-helpers.js'
import { deliverQueued } from '../dist/src/input/delivery.js'
import type { DeliveryDeps } from '../src/input/delivery.js'


const deliveries = (host: FakeHost) => host.calls.filter(call => call.type === 'followup' || call.type === 'steer')
const queuedDeps = (host: FakeHost): DeliveryDeps => ({ session: host.session, output: host.output, logger: host.logger, isClosed: () => false })

test('existing idle agent: inputBegin → noteDirectWake → followup → clearDirectWake', async () => {
  const host = createHost()
  await host.controller.handleInput('hello')
  assert.deepEqual(host.types(), ['inputBegin', 'noteDirectWake', 'followup', 'clearDirectWake'])
  assert.ok(host.calls[0].type === 'inputBegin') // 上一行已断言首条是 inputBegin
  assert.deepEqual(host.calls[0].options, { steer: false })
})

test('running agent: steer with steer:true and no direct-wake bookkeeping', async () => {
  const host = createHost()
  host.setRunning(true)
  await host.controller.handleInput('插话')
  assert.deepEqual(host.types(), ['inputBegin', 'steer'])
  assert.ok(host.calls[0].type === 'inputBegin') // 上一行已断言首条是 inputBegin
  assert.deepEqual(host.calls[0].options, { steer: true })
})

test('UserMessage is a plain frozen-shape object with role/text/user source', async () => {
  const host = createHost()
  await host.controller.handleInput('多行\n引用')
  const message = deliveries(host)[0].message
  assert.equal(typeof message.id, 'string')
  assert.equal(message.role, 'user')
  assert.deepEqual(message.content, [{ type: 'text', text: '多行\n引用' }])
  assert.deepEqual(message.source, { kind: 'user' })
})

test('steer synchronous failure uses 投递失败 reason and never falls back to followup', async () => {
  const host = createHost({ state: { steerThrows: true } })
  host.setRunning(true)
  await host.controller.handleInput('x')
  assert.deepEqual(host.calls.filter(call => call.type === 'inputDeliveryFailed'), [
    { type: 'inputDeliveryFailed', id: host.calls.find(call => call.type === 'inputBegin')!.id, reason: '投递失败' }, // 上一行已 inputBegin
  ])
  assert.equal(deliveries(host).length, 1) // 只有失败的 steer 记录，没有 followup
})

test('followup synchronous failure uses 会话不可用 reason', async () => {
  const host = createHost({ state: { followupThrows: true } })
  await host.controller.handleInput('x')
  const failed = host.calls.find(call => call.type === 'inputDeliveryFailed')
  assert.ok(failed) // 上一行 followup 抛错已记 inputDeliveryFailed
  assert.equal(failed.reason, '会话不可用')
})

test('no session: inputBegin happens before ensureSession; failure is 会话不可用', async () => {
  const host = createHost({ state: { ensureFails: true } })
  host.setNoSession()
  await host.controller.handleInput('first')
  assert.deepEqual(host.types(), ['inputBegin', 'ensureSession', 'inputDeliveryFailed'])
  assert.equal(host.calls.find(call => call.type === 'inputDeliveryFailed')!.reason, '会话不可用') // 上一行 types() 已含该记录
})

test('no session success: ensureSession then noteDirectWake then followup', async () => {
  const host = createHost()
  host.setNoSession()
  await host.controller.handleInput('first')
  assert.deepEqual(host.types(), ['inputBegin', 'ensureSession', 'noteDirectWake', 'followup', 'clearDirectWake'])
})

test('inputBegin false prevents session creation and delivery', async () => {
  const host = createHost({ state: { inputBeginResult: false } })
  host.setNoSession()
  await host.controller.handleInput('first')
  assert.deepEqual(host.types(), ['inputBegin'])
  assert.equal(host.calls.filter(call => call.type === 'ensureSession').length, 0)
})

test('two ordinary messages are delivered in FIFO order with distinct ids', async () => {
  const host = createHost()
  await Promise.all([
    host.controller.handleInput('one'),
    host.controller.handleInput('two'),
  ])
  const messages = deliveries(host).map(call => call.message)
  assert.deepEqual(messages.map(message => textOf(message.content)), ['one', 'two'])
  assert.notEqual(messages[0].id, messages[1].id)
})

test('deliverQueued: inputBegin(steer:false, queued) → followup, no direct-wake bookkeeping, returns true', () => {
  const host = createHost()
  host.setRunning(true)
  assert.equal(deliverQueued(queuedDeps(host), [{ type: 'text', text: '排队消息' }], { text: '排队消息', images: [], files: [] }), true)
  assert.deepEqual(host.types(), ['inputBegin', 'followup'])
  assert.ok(host.calls[0].type === 'inputBegin') // 上一行已断言首条是 inputBegin
  assert.deepEqual(host.calls[0].options, { steer: false, queued: { text: '排队消息', images: [], files: [] } })
  assert.equal(textOf(deliveries(host)[0].message.content), '排队消息')
})

test('deliverQueued forces followup regardless of agent.status (the in-turn gate is the caller’s job)', () => {
  const host = createHost() // agent idle
  assert.equal(deliverQueued(queuedDeps(host), [{ type: 'text', text: 'x' }], { text: 'x', images: [], files: [] }), true)
  assert.deepEqual(host.types(), ['inputBegin', 'followup'])
})

test('deliverQueued: host followup throws → inputDeliveryFailed(会话不可用), returns false, no fallback', () => {
  const host = createHost({ state: { followupThrows: true } })
  host.setRunning(true)
  assert.equal(deliverQueued(queuedDeps(host), [{ type: 'text', text: 'x' }], { text: 'x', images: [], files: [] }), false)
  assert.deepEqual(host.types(), ['inputBegin', 'followup', 'inputDeliveryFailed'])
  assert.equal(host.calls.find(call => call.type === 'inputDeliveryFailed')!.reason, '会话不可用') // 上一行 types() 已含该记录
})

test('deliverQueued: no agent → false without registering; inputBegin false → false without delivering', () => {
  const none = createHost()
  none.setNoSession()
  assert.equal(deliverQueued(queuedDeps(none), [{ type: 'text', text: 'x' }], { text: 'x', images: [], files: [] }), false)
  assert.deepEqual(none.types(), [])
  const closed = createHost({ state: { inputBeginResult: false } })
  closed.setRunning(true)
  assert.equal(deliverQueued(queuedDeps(closed), [{ type: 'text', text: 'x' }], { text: 'x', images: [], files: [] }), false)
  assert.deepEqual(closed.types(), ['inputBegin'])
})
