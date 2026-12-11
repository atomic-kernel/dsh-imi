import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { createMachine } from '../dist/output/machine.js'
import { DISCARD_TEXT } from '../dist/output/texts.js'
import { createSessionController } from '../dist/session/index.js'
import { createMachineEventPump } from './helpers/machine-event-pump.mjs'
import { makeAgent, makeCtx, makeHandle, tempDir } from './session-helpers.mjs'

async function settle(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

function makeMachine(sent) {
  // M3：事件经同步泵消费（真实运行时归事件循环）；M4：controller 的 marker
  // 也走同一泵（pushEvent）。
  const pump = createMachineEventPump()
  const machine = createMachine({
    logger: { warn: () => {} },
    config: { toolSettleDelayMs: 0, outputIntervalSec: 0 },
    prefsSnapshot: () => ({}),
    send: async (text) => { sent.push(text); return true },
    pushEvent: pump.push,
    render: () => '',
    footer: () => '',
    stream: {
      expandAssistantStream: records => records,
      isTokenDelta: () => false,
      firstRecordTime: () => undefined,
      firstTokenTime: () => undefined,
    },
    metrics: {
      computeTtft: () => undefined,
      computeTps: () => undefined,
      computeThinkingMs: () => undefined,
    },
    clock: {
      now: () => 1000,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: handle => clearTimeout(handle),
    },
  })
  pump.attach(machine)
  return { machine, pump }
}

test('reset-first prepareNew emits exactly one DISCARD via real output machine', async (t) => {
  const dir = tempDir(t)
  const startCwd = join(dir, 'work')
  const target = join(dir, 'target')
  mkdirSync(startCwd)
  mkdirSync(target)

  const sent = []
  const { machine, pump } = makeMachine(sent)
  const agent = makeAgent({ id: 's1', cwd: startCwd }).agent
  const handle = makeHandle(agent)
  const ctx = makeCtx()
  ctx.agents = { create: async () => handle, resume: async () => handle }
  const controller = createSessionController({
    ctx,
    config: {},
    output: machine,
    pushEvent: pump.push,
    dirs: { prefsDir: join(dir, 'prefs'), startCwd },
    now: () => 1000,
  })
  await controller.init()

  machine.inputBegin('pending-1')
  await controller.ensureSession()
  const result = await controller.prepareNew(target)
  await settle()

  assert.equal(result.code, 'ok')
  assert.equal(sent.filter(text => text === DISCARD_TEXT).length, 1)
  assert.equal(machine.inspect().mainAgent, null)
  assert.equal(machine.inspect().delivery.size, 0)
  assert.equal(controller.statusFields().hasSession, false)
})

test('reset-first resume emits exactly one DISCARD and attaches the target', async (t) => {
  const dir = tempDir(t)
  const startCwd = join(dir, 'work')
  const targetCwd = join(dir, 'resumed')
  mkdirSync(startCwd)
  mkdirSync(targetCwd)

  const sent = []
  const { machine, pump } = makeMachine(sent)
  const oldAgent = makeAgent({ id: 'old', cwd: startCwd }).agent
  const oldHandle = makeHandle(oldAgent)
  const newAgent = makeAgent({ id: 'new', cwd: targetCwd, status: 'idle' }).agent
  const newHandle = makeHandle(newAgent)
  const ctx = makeCtx({})
  ctx.agents = { create: async () => oldHandle, resume: async () => newHandle }
  ctx.sessionPersistence = { list: async () => [], open: async () => ({ close: async () => {} }) }
  const controller = createSessionController({
    ctx,
    config: {},
    output: machine,
    pushEvent: pump.push,
    dirs: { prefsDir: join(dir, 'prefs'), startCwd },
    now: () => 1000,
  })
  await controller.init()
  await controller.ensureSession()
  machine.inputBegin('pending')

  const result = await controller.resume('new')
  await settle()
  assert.equal(result.code, 'ok')
  assert.equal(sent.filter(text => text === DISCARD_TEXT).length, 1)
  assert.equal(oldHandle.disposed, 1)
  assert.equal(machine.inspect().mainAgent, newAgent)
  assert.equal(controller.statusFields().sessionId, 'new')
  assert.equal(controller.statusFields().cwd, targetCwd)
})
