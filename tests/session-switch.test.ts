import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { createMachine } from '../dist/src/output/machine.js'
import { bubbleToText } from '../dist/backends/shared/src/bubble.js'
import { DISCARD_TEXT } from '../dist/src/output/texts.js'
import { createSessionController } from '../dist/src/session/index.js'
import { createMachineEventPump } from './helpers/machine-event-pump.js'
import { makeAgent, makeCtx, makeHandle, tempDir } from './session-helpers.js'
import type { InspectView } from './session-helpers.js'
import type { HostContext } from '../src/host.js'
import type { ExpandedRecord } from '../src/output/stream.js'
import type { Logger } from '../src/host.js'

async function settle(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

function makeMachine(sent: string[]) {
  // M3：事件经同步泵消费（真实运行时归事件循环）。
  const pump = createMachineEventPump()
  const machine = createMachine({
    logger: { warn: () => {} } as unknown as Logger, // 假 logger：只有 warn（machine 只消费 warn）
    config: { toolSettleDelayMs: 0, outputIntervalSec: 0 },
    prefsSnapshot: () => ({}),
    send: async (bubble) => { sent.push(bubbleToText(bubble)); return true },
    pushEvent: pump.push,
    render: () => [],
    footer: () => '',
    stream: {
      // 假 stream 助手：原样透传（本文件没有流事件）。
      expandAssistantStream: records => records as ExpandedRecord[],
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
      // 与 src/output/machine.ts 同款：Node 的 clearTimeout 声明不含 unknown，运行时 no-op。
      clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
  })
  pump.attach(machine)
  return { machine, pump }
}

test('reset-first prepareNew emits one DISCARD per pending message via real output machine', async (t) => {
  const dir = tempDir(t)
  const startCwd = join(dir, 'work')
  const target = join(dir, 'target')
  mkdirSync(startCwd)
  mkdirSync(target)

  const sent: string[] = []
  const { machine } = makeMachine(sent)
  const agent = makeAgent({ id: 's1', cwd: startCwd }).agent
  const handle = makeHandle(agent)
  const ctx = makeCtx()
  ctx.agents = { create: async () => handle, resume: async () => handle }
  const controller = createSessionController({
    ctx: ctx as unknown as HostContext, // 假宿主 ctx（见 session-helpers 的 FakeCtx）
    config: {},
    output: machine,
    dirs: { prefsDir: join(dir, 'prefs'), startCwd },
    now: () => 1000,
  })
  await controller.init()

  machine.inputBegin('pending-1')
  machine.inputBegin('pending-2')
  await controller.ensureSession()
  const result = await controller.prepareNew(target)
  await settle()

  assert.equal(result.code, 'ok')
  assert.deepEqual(sent, [DISCARD_TEXT, DISCARD_TEXT])
  assert.equal((machine.inspect() as InspectView).mainAgent, null)
  assert.equal((machine.inspect() as InspectView).delivery.size, 0)
  assert.equal(controller.statusFields().hasSession, false)
})

test('reset-first resume emits exactly one DISCARD and attaches the target', async (t) => {
  const dir = tempDir(t)
  const startCwd = join(dir, 'work')
  const targetCwd = join(dir, 'resumed')
  mkdirSync(startCwd)
  mkdirSync(targetCwd)

  const sent: string[] = []
  const { machine } = makeMachine(sent)
  const oldAgent = makeAgent({ id: 'old', cwd: startCwd }).agent
  const oldHandle = makeHandle(oldAgent)
  const newAgent = makeAgent({ id: 'new', cwd: targetCwd, status: 'idle' }).agent
  const newHandle = makeHandle(newAgent)
  const ctx = makeCtx({})
  ctx.agents = { create: async () => oldHandle, resume: async () => newHandle }
  ctx.sessionPersistence = { list: async () => [], open: async () => ({ close: async () => {} }) }
  const controller = createSessionController({
    ctx: ctx as unknown as HostContext, // 假宿主 ctx（见 session-helpers 的 FakeCtx）
    config: {},
    output: machine,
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
  assert.equal((machine.inspect() as InspectView).mainAgent, newAgent)
  assert.equal(controller.statusFields().sessionId, 'new')
  assert.equal(controller.statusFields().cwd, targetCwd)
})
