import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'

test('/skills uses window cwd and no scope without a session', async () => {
  const host = createHost()
  host.setNoSession()
  host.fields.cwd = null
  host.fields.nextCwd = '/next'
  host.state.skillsList = [{ name: 'alpha', description: 'A', invocation: { userInvocable: true } }]
  await host.controller.handleInput('/skills')
  const list = host.calls.find(call => call.type === 'skillsList')
  assert.deepEqual(list.view, { cwd: '/next' })
  assert.equal(host.sends().at(-1), '可用 skills：\n/alpha — A')
})

test('/skills passes the main agent as scope when a session exists', async () => {
  const host = createHost()
  await host.controller.handleInput('/skills')
  const list = host.calls.find(call => call.type === 'skillsList')
  assert.equal(list.view.cwd, '/work')
  assert.equal(list.view.scope, host.agent)
})

test('skill probe: list miss is an ordinary message and never calls get', async () => {
  const host = createHost()
  await host.controller.handleInput('/demo x')
  assert.equal(host.calls.filter(call => call.type === 'skillsGet').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
})

test('skill probe: non-user-invocable summary is ordinary text', async () => {
  const host = createHost()
  host.state.skillsList = [{ name: 'demo', invocation: { userInvocable: false } }]
  await host.controller.handleInput('/demo x')
  assert.equal(host.calls.filter(call => call.type === 'skillsGet').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
})

test('skill probe: get throw is a pre-inputBegin skill error', async () => {
  const host = createHost({ state: { skillsGetThrows: true } })
  host.state.skillsList = [{ name: 'demo', invocation: { userInvocable: true } }]
  await host.controller.handleInput('/demo x')
  assert.equal(host.calls.some(call => call.type === 'inputBegin'), false)
  assert.deepEqual(host.types(), ['skillsList', 'skillsGet', 'sendRealtime'])
  assert.equal(host.sends()[0], '[错误] skill 执行失败：get boom')
})

test('skill probe: get undefined or non-invocable definition is ordinary text', async () => {
  const host = createHost()
  host.state.skillsList = [{ name: 'demo', invocation: { userInvocable: true } }]
  host.state.skillsGetResult = undefined
  await host.controller.handleInput('/demo x')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)

  host.state.skillsGetResult = { name: 'demo', invocation: { userInvocable: false } }
  await host.controller.handleInput('/demo y')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 2)
})

test('fully loadable skill keeps original slash line and args', async () => {
  const host = createHost()
  host.state.skillsList = [{ name: 'demo', invocation: { userInvocable: true } }]
  host.state.skillsGetResult = { name: 'demo', invocation: { userInvocable: true } }
  await host.controller.handleInput('/demo one two')
  const followup = host.calls.find(call => call.type === 'followup')
  assert.deepEqual(followup.message.content, [{ type: 'text', text: '/demo one two' }])
  assert.equal(host.sends().length, 0)
})

test('U+2005 after a skill name still routes to the skill and the text is delivered verbatim', async () => {
  const host = createHost()
  host.state.skillsList = [{ name: 'demo', invocation: { userInvocable: true } }]
  host.state.skillsGetResult = { name: 'demo', invocation: { userInvocable: true } }
  const text = '/demo\u2005one two'
  await host.controller.handleInput(text)
  const followup = host.calls.find(call => call.type === 'followup')
  // 原文不改写：宿主识别 skill 手势的边界就是 \s，U+2005 本身即可被识别
  assert.deepEqual(followup.message.content, [{ type: 'text', text }])
  assert.equal(host.sends().length, 0)
})

test('digit-leading skill names are not reachable through slash routing', async () => {
  const host = createHost()
  host.state.skillsList = [{ name: '1demo', invocation: { userInvocable: true } }]
  await host.controller.handleInput('/1demo x')
  assert.equal(host.calls.filter(call => call.type === 'skillsList').length, 0)
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)
})
