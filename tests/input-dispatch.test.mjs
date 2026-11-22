import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'

const delivered = host => host.calls.filter(call => call.type === 'followup' || call.type === 'steer')

test('interactions take precedence and a false consume still stops routing', async () => {
  const host = createHost({ state: { interactionsActive: true, interactionConsumed: false } })
  await host.controller.handleInput('/status')
  assert.deepEqual(host.calls.map(call => call.type), ['interactionInput'])
  assert.equal(host.warnings.length, 1)
})

test('core command wins over a same-named skill and does not create a user message', async () => {
  const host = createHost()
  host.state.skillsList = [{ name: 'status', description: 'x', invocation: { userInvocable: true } }]
  await host.controller.handleInput('/status')
  assert.equal(host.calls.filter(call => call.type === 'skillsList').length, 0)
  assert.equal(delivered(host).length, 0)
  assert.match(host.sends()[0], /^session: s-1/)
})

test('user-invocable skill is delivered as the original text, without a success bubble', async () => {
  const host = createHost()
  host.state.skillsList = [{ name: 'demo', description: 'Demo', invocation: { userInvocable: true } }]
  host.state.skillsGetResult = { name: 'demo', description: 'Demo', invocation: { userInvocable: true } }
  await host.controller.handleInput('/demo a b')
  const messages = delivered(host)
  assert.equal(messages.length, 1)
  assert.deepEqual(messages[0].message.content, [{ type: 'text', text: '/demo a b' }])
  assert.deepEqual(host.types().filter(type => type === 'sendRealtime'), [])
})

test('skill miss falls through to ordinary text; running/idle chooses steer/followup', async () => {
  const host = createHost()
  await host.controller.handleInput('/reply hello')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)

  host.setRunning(true)
  await host.controller.handleInput('插话')
  assert.equal(host.calls.filter(call => call.type === 'steer').length, 1)
})

test('skill lookup list failure is treated as a miss and delivered as ordinary text', async () => {
  const host = createHost({ state: { skillsListThrows: true } })
  await host.controller.handleInput('/demo x')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
  assert.equal(host.calls.filter(call => call.type === 'sendRealtime').length, 0)
})

test('skill get failure is a pre-delivery skill error (no inputBegin)', async () => {
  const host = createHost({ state: { skillsGetThrows: true } })
  host.state.skillsList = [{ name: 'demo', invocation: { userInvocable: true } }]
  await host.controller.handleInput('/demo x')
  assert.deepEqual(host.types(), ['skillsList', 'skillsGet', 'sendRealtime'])
  assert.equal(host.sends()[0], '[错误] skill 执行失败：get boom')
})
