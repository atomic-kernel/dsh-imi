import test from 'node:test'
import assert from 'node:assert/strict'
import { createHost } from './input-helpers.mjs'

test('/status without a session has exactly two lines and uses nextCwd', async () => {
  const host = createHost()
  host.setNoSession()
  host.fields.cwd = null
  host.fields.nextCwd = '/next'
  await host.controller.handleInput('/status')
  assert.equal(host.sends().at(-1), 'session: none\nnext: 下一条会创建会话的输入将在 /next 新建会话。')
})

test('/status without a session falls back to -- when no cwd is known', async () => {
  const host = createHost()
  host.setNoSession()
  host.fields.cwd = null
  host.fields.nextCwd = null
  await host.controller.handleInput('/status')
  assert.equal(host.sends().at(-1), 'session: none\nnext: 下一条会创建会话的输入将在 -- 新建会话。')
})

test('/status with a session uses the fixed seven-line order', async () => {
  const host = createHost()
  await host.controller.handleInput('/status')
  assert.equal(host.sends().at(-1), [
    'session: s-1',
    'cwd: /work',
    'model: deepseek-official/deepseek-flash',
    'effort: high',
    'permission: workspace-write',
    'status: idle',
    'ctx: 13k/64k (20%)',
  ].join('\n'))
})

test('/status renders every missing field as -- without an extra error bubble', async () => {
  const host = createHost()
  host.fields.sessionId = null
  host.fields.cwd = null
  host.fields.model = null
  host.fields.effort = null
  host.fields.permission = null
  host.fields.running = null
  await host.controller.handleInput('/status')
  assert.equal(host.sends().at(-1), [
    'session: --',
    'cwd: --',
    'model: --',
    'effort: --',
    'permission: --',
    'status: --',
    'ctx: 13k/64k (20%)',
  ].join('\n'))
  assert.equal(host.sends().length, 1)
})

test('/status running flag maps to running/idle', async () => {
  const host = createHost()
  host.fields.running = true
  await host.controller.handleInput('/status')
  assert.match(host.sends().at(-1), /\nstatus: running\n/)
})

test('/status ctx uses the injected formatCtx and tolerates a throwing formatter', async () => {
  const host = createHost({ presentation: { formatCtx: () => { throw new Error('fmt boom') } } })
  await host.controller.handleInput('/status')
  assert.match(host.sends().at(-1), /\nctx: --\/-- \(--%\)$/)
})

test('/status tolerates currentCtx throwing (ctx placeholder, rest of lines intact)', async () => {
  const host = createHost({ output: { currentCtx: () => { throw new Error('ctx boom') } } })
  await host.controller.handleInput('/status')
  assert.match(host.sends().at(-1), /\nctx: --\/-- \(--%\)$/)
  assert.match(host.sends().at(-1), /^session: s-1/)
})

test('/status statusFields throw is a UB-style command error', async () => {
  const host = createHost({ session: { statusFields: () => { throw new Error('fields boom') } } })
  await host.controller.handleInput('/status')
  assert.equal(host.sends().at(-1), '[错误] 命令执行失败。')
})
