import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'

test('/model displays window/session value and missing field as --', async () => {
  const host = createHost()
  await host.controller.handleInput('/model')
  assert.equal(host.sends().at(-1), 'model: deepseek-official/deepseek-flash')
  host.fields.model = null
  await host.controller.handleInput('/model')
  assert.equal(host.sends().at(-1), 'model: --')
})

test('/model splits at the first slash and allows slashes in the model id', async () => {
  const host = createHost()
  host.state.results.setModel = { code: 'ok', provider: 'providers', model: 'org/model' }
  await host.controller.handleInput('/model providers/org/model')
  const call = host.calls.find(entry => entry.type === 'setModel')
  assert.equal(call.provider, 'providers')
  assert.equal(call.model, 'org/model')
  assert.equal(host.sends().at(-1), 'model: providers/org/model')
})

test('/model usage for empty provider/model and running gate', async () => {
  const host = createHost()
  await host.controller.handleInput('/model /x')
  assert.equal(host.sends().at(-1), '用法：/model <provider>/<model>')
  await host.controller.handleInput('/model x/')
  assert.equal(host.sends().at(-1), '用法：/model <provider>/<model>')

  host.setRunning(true)
  await host.controller.handleInput('/model')
  assert.equal(host.sends().at(-1), '模型切换仅在空闲时可用。')
  assert.equal(host.calls.filter(call => call.type === 'setModel').length, 0)
})

test('/reasoning shows current, forwards raw value, maps invalid; running allowed', async () => {
  const host = createHost()
  await host.controller.handleInput('/reasoning')
  assert.equal(host.sends().at(-1), 'effort: high')
  host.fields.effort = null
  await host.controller.handleInput('/reasoning')
  assert.equal(host.sends().at(-1), 'effort: --')

  host.setRunning(true)
  await host.controller.handleInput('/reasoning ultra')
  assert.equal(host.calls.find(call => call.type === 'setReasoning').effort, 'ultra')

  host.state.results.setReasoning = { code: 'invalid', value: 'ultra' }
  await host.controller.handleInput('/reasoning ultra')
  assert.equal(host.sends().at(-1), 'effort 无效：ultra')

  host.state.results.setReasoning = { code: 'ok', effort: 'max' }
  await host.controller.handleInput('/reasoning max')
  assert.equal(host.sends().at(-1), 'effort: max')
})

test('/permission shows current, forwards raw name, maps invalid', async () => {
  const host = createHost()
  await host.controller.handleInput('/permission')
  assert.equal(host.sends().at(-1), 'permission: workspace-write')
  host.fields.permission = null
  await host.controller.handleInput('/permission')
  assert.equal(host.sends().at(-1), 'permission: --')

  host.state.results.setPermission = { code: 'ok', name: 'danger-full-access' }
  await host.controller.handleInput('/permission danger-full-access')
  assert.equal(host.sends().at(-1), 'permission: danger-full-access')

  host.state.results.setPermission = { code: 'invalid', value: 'nope' }
  await host.controller.handleInput('/permission nope')
  assert.equal(host.sends().at(-1), 'permission 无效：nope')
})

test('settings commands delegate persistence/apply to session (no direct pref writes)', async () => {
  const host = createHost()
  await host.controller.handleInput('/model deepseek-official/deepseek-flash')
  await host.controller.handleInput('/reasoning high')
  await host.controller.handleInput('/permission workspace-write')
  assert.ok(host.calls.some(call => call.type === 'setModel'))
  assert.ok(host.calls.some(call => call.type === 'setReasoning'))
  assert.ok(host.calls.some(call => call.type === 'setPermission'))
})

test('statusFields throws: settings view commands fall back to the fixed command error', async () => {
  const host = createHost({
    session: { statusFields: () => { throw new Error('read boom') } },
  })
  await host.controller.handleInput('/model')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')
  await host.controller.handleInput('/reasoning')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')
})
