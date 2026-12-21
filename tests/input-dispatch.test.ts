import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.js'
import type { FakeHost } from './input-helpers.js'

const delivered = (host: FakeHost) => host.calls.filter(call => call.type === 'followup' || call.type === 'steer')

test('interactions take precedence and a false consume still stops routing', async () => {
  const host = createHost({ state: { interactionsActive: true, interactionConsumed: false } })
  await host.controller.handleInput('/status')
  assert.deepEqual(host.calls.map(call => call.type), ['interactionInput'])
  assert.equal(host.warnings.length, 1)
})

test('core command executes without consulting skills or creating a user message', async () => {
  const host = createHost()
  await host.controller.handleInput('/status')
  assert.equal(host.calls.filter(call => call.type === 'skillsList').length, 0)
  assert.equal(delivered(host).length, 0)
  assert.match(host.sends()[0], /^session: s-1/)
})

test('unregistered slash text is delivered as the original text, without a success bubble', async () => {
  const host = createHost()
  await host.controller.handleInput('/demo a b')
  const messages = delivered(host)
  assert.equal(messages.length, 1)
  assert.deepEqual(messages[0].message.content, [{ type: 'text', text: '/demo a b' }])
  assert.deepEqual(host.types().filter(type => type === 'sendRealtime'), [])
})

test('unregistered slash text falls through to ordinary text; running/idle chooses steer/followup', async () => {
  const host = createHost()
  await host.controller.handleInput('/reply hello')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 1)

  host.setRunning(true)
  await host.controller.handleInput('插话')
  assert.equal(host.calls.filter(call => call.type === 'steer').length, 1)
})
