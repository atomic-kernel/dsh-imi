import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.js'

test('/skills uses window cwd and no scope without a session', async () => {
  const host = createHost()
  host.setNoSession()
  host.fields.cwd = null
  host.fields.nextCwd = '/next'
  host.state.skillsList = [{ name: 'alpha', description: 'A', invocation: { userInvocable: true } }]
  await host.controller.handleInput('/skills')
  const list = host.calls.find(call => call.type === 'skillsList')
  assert.ok(list) // 上一行 /skills 已触发 skills.list
  assert.deepEqual(list.view, { cwd: '/next' })
  assert.equal(host.sends().at(-1), '可用 skills：\nalpha — A')
})

test('/skills passes the main agent as scope when a session exists', async () => {
  const host = createHost()
  await host.controller.handleInput('/skills')
  const list = host.calls.find(call => call.type === 'skillsList')
  assert.ok(list?.view) // 上一行 /skills 已触发 skills.list（带 view）
  assert.equal(list.view.cwd, '/work')
  assert.equal(list.view.scope, host.agent)
})

test('unregistered slash text is delivered verbatim without any skills lookup', async () => {
  const host = createHost()
  host.state.skillsList = [{ name: 'demo', invocation: { userInvocable: true } }]
  await host.controller.handleInput('/demo one two')
  const followup = host.calls.find(call => call.type === 'followup')
  assert.ok(followup) // 上一行已按普通消息投递
  assert.deepEqual(followup.message.content, [{ type: 'text', text: '/demo one two' }])
  assert.equal(host.calls.filter(call => call.type === 'skillsList').length, 0)
  assert.equal(host.sends().length, 0)
})
