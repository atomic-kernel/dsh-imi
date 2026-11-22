import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSlash } from '../src/input/slash.mjs'
import { createHost } from './input-helpers.mjs'

test('parseSlash matches dsh-tui grammar without trimming', () => {
  assert.deepEqual(parseSlash('/status'), { name: 'status', rawInput: '' })
  assert.deepEqual(parseSlash('/status extra'), { name: 'status', rawInput: ' extra' })
  assert.deepEqual(parseSlash('/show-tools a b 2'), { name: 'show-tools', rawInput: ' a b 2' })
  assert.deepEqual(parseSlash('/status\nhello'), { name: 'status', rawInput: '\nhello' })
  assert.equal(parseSlash(' /status'), null)
  assert.equal(parseSlash('\n/status'), null)
  assert.equal(parseSlash('> quote\n/status'), null)
  assert.equal(parseSlash('/Status'), null)
  assert.equal(parseSlash('/foo!'), null)
  assert.equal(parseSlash('/a.b'), null)
  assert.equal(parseSlash('/'), null)
  assert.equal(parseSlash('hello /status'), null)
  assert.deepEqual(parseSlash('/statusx'), { name: 'statusx', rawInput: '' }) // 未知命令名也按语法解析，后续按普通文本
})

test('leading whitespace and quote-prefixed slash text are ordinary messages', async () => {
  const host = createHost()
  await host.controller.handleInput(' /status')
  await host.controller.handleInput('> 引用\nstatus')
  assert.equal(host.calls.filter(call => call.type === 'followup').length, 2)
  assert.equal(host.calls.filter(call => call.type === 'sendRealtime').length, 0)
})

test('/status with extra args is the core command; unknown slash is ordinary text', async () => {
  const host = createHost()
  await host.controller.handleInput('/status extra')
  assert.match(host.sends()[0], /^session: s-1/)
  await host.controller.handleInput('/stop now')
  const followups = host.calls.filter(call => call.type === 'followup')
  assert.equal(followups.length, 1)
  assert.deepEqual(followups[0].message.content, [{ type: 'text', text: '/stop now' }])
})

test('non-string, empty and whitespace-only input are ignored', async () => {
  const host = createHost()
  await host.controller.handleInput(42)
  await host.controller.handleInput('')
  await host.controller.handleInput('   \n ')
  assert.deepEqual(host.calls, [])
  assert.equal(host.warnings.length, 1)
})
