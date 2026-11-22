import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'

const deliveries = host => host.calls.filter(call => call.type === 'followup' || call.type === 'steer')

test('existing idle agent: inputBegin → noteDirectWake → followup → clearDirectWake', async () => {
  const host = createHost()
  await host.controller.handleInput('hello')
  assert.deepEqual(host.types(), ['inputBegin', 'noteDirectWake', 'followup', 'clearDirectWake'])
  assert.deepEqual(host.calls[0].options, { steer: false })
})

test('running agent: steer with steer:true and no direct-wake bookkeeping', async () => {
  const host = createHost()
  host.setRunning(true)
  await host.controller.handleInput('插话')
  assert.deepEqual(host.types(), ['inputBegin', 'steer'])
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
    { type: 'inputDeliveryFailed', id: host.calls.find(call => call.type === 'inputBegin').id, reason: '投递失败' },
  ])
  assert.equal(deliveries(host).length, 1) // 只有失败的 steer 记录，没有 followup
})

test('followup synchronous failure uses 会话不可用 reason', async () => {
  const host = createHost({ state: { followupThrows: true } })
  await host.controller.handleInput('x')
  const failed = host.calls.find(call => call.type === 'inputDeliveryFailed')
  assert.equal(failed.reason, '会话不可用')
})

test('no session: inputBegin happens before ensureSession; failure is 会话不可用', async () => {
  const host = createHost({ state: { ensureFails: true } })
  host.setNoSession()
  await host.controller.handleInput('first')
  assert.deepEqual(host.types(), ['inputBegin', 'ensureSession', 'inputDeliveryFailed'])
  assert.equal(host.calls.find(call => call.type === 'inputDeliveryFailed').reason, '会话不可用')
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
  assert.deepEqual(messages.map(message => message.content[0].text), ['one', 'two'])
  assert.notEqual(messages[0].id, messages[1].id)
})
