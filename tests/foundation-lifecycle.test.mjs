import assert from 'node:assert/strict'
import test from 'node:test'

import { createInstanceGuard, createRuntime } from '../dist/lifecycle.js'
import { createEventQueue } from '../dist/events/queue.js'
import { createEventLoop } from '../dist/events/loop.js'

const CORE = Object.freeze({
  backend: 'fake-tui',
  toolSettleDelayMs: 500,
  outputIntervalSec: 0,
  argsLineWidth: 150,
  toolResultsLineWidth: 500,
  textResultsLineWidth: 10000,
  separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
  markdown: false,
})
const RAW = Object.freeze({ backend: 'fake-tui', server: '127.0.0.1:1' })

function streamApi() {
  return {
    expandAssistantStream: () => [],
    isTokenDelta: () => false,
    firstRecordTime: () => undefined,
    firstTokenTime: () => undefined,
  }
}

function metricsApi() {
  return { computeTtft: () => undefined, computeTps: () => undefined, computeThinkingMs: () => undefined }
}

function createHarness({ startError = null, onStart = null, failInit = false } = {}) {
  const calls = []
  const warnings = []
  const state = { inputCallback: null }

  const logger = {
    warn: (message) => warnings.push(String(message)),
    info: () => {},
  }

  const backend = {
    async imi_backend_start(raw, context) {
      calls.push('backend.start')
      assert.equal(raw, RAW)
      assert.equal(context.logger, logger)
      assert.equal(typeof context.input, 'function')
      state.inputCallback = context.input
      onStart?.(state.inputCallback)
      if (startError !== null) throw startError
    },
    async imi_backend_stop() {
      calls.push('backend.stop')
    },
    async imi_backend_send(text) {
      calls.push(`send:${text}`)
      return true
    },
  }

  const machine = {
    wire() {
      calls.push('wireMachine')
      return () => calls.push('unwireMachine')
    },
    closeOutput() {
      calls.push('closeOutput')
    },
    attachMainAgent() {},
    handleHostEvent(event) {
      calls.push(`host:${event.name}`)
    },
    handleTick(event) {
      calls.push(`tick:${event.kind}`)
    },
    onSent(seq, ok) {
      calls.push(`sent:${seq}:${ok}`)
    },
    sendRealtimeSeq() {
      calls.push('sendRealtimeSeq')
      return { seq: 1, promise: Promise.resolve(true) }
    },
    sendRealtime() {
      return Promise.resolve(true)
    },
    beginInputLossBatch() {
      calls.push('beginLoss')
    },
    endInputLossBatch() {
      calls.push('endLoss')
    },
  }

  const session = {
    async init() {
      calls.push('session.init')
      if (failInit) throw new Error('init failed')
    },
    async release() {
      calls.push('session.release')
    },
    prefsSnapshot() {
      return { showTools: { pattern: /.*/, maxArgLines: 1 } }
    },
    currentAgent() {
      return null
    },
  }

  const interactions = {
    wire() {
      calls.push('wireInteractions')
      return () => calls.push('unwireInteractions')
    },
    reset() {
      calls.push('interactions.reset')
    },
    async handleInput() {
      return false
    },
    isActive() {
      return false
    },
    onSent(seq, ok) {
      calls.push(`interactions.onSent:${seq}:${ok}`)
    },
    pump() {
      calls.push('interactions.pump')
    },
  }

  const input = {
    async handleInput(text) {
      calls.push(`input:${text}`)
    },
    close() {
      calls.push('input.close')
    },
  }

  const modules = {
    async loadBackend(name) {
      calls.push(`load:${name}`)
      return backend
    },
    createEventQueue,
    createEventLoop,
    createMachine(deps) {
      calls.push('machine')
      state.machineDeps = deps
      return machine
    },
    createSessionController({ ctx, config, output }) {
      calls.push('session')
      assert.equal(ctx, fakeCtx)
      assert.equal(config, CORE)
      assert.equal(output, machine)
      return session
    },
    createInteractions(deps) {
      calls.push('interactions')
      state.interactionsDeps = deps
      return interactions
    },
    createInputController(deps) {
      calls.push('input')
      state.inputDeps = deps
      return input
    },
    render: () => '',
    footer: () => '',
    formatCtx: () => '--/-- (--%)',
    stream: streamApi(),
    metrics: metricsApi(),
  }

  const fakeCtx = { logger }
  return {
    ctx: fakeCtx,
    logger,
    calls,
    warnings,
    state,
    backend,
    machine,
    session,
    interactions,
    input,
    modules,
  }
}

async function settle(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

function order(calls, label) {
  return calls.indexOf(label)
}

test('assembly order: load -> machine/session.init -> interactions/input -> wire -> backend.start', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  try {
    const expected = [
      'load:fake-tui',
      'machine',
      'session',
      'session.init',
      'interactions',
      'input',
      'wireMachine',
      'wireInteractions',
      'backend.start',
    ]
    assert.deepEqual(h.calls, expected)

    // machine deps wired from foundation.
    assert.equal(h.state.machineDeps.logger, h.logger)
    assert.deepEqual(h.state.machineDeps.config, { toolSettleDelayMs: 500, outputIntervalSec: 0 })
    assert.equal(h.state.machineDeps.prefsSnapshot().showTools.maxArgLines, 1)
    assert.equal(typeof h.state.machineDeps.pushEvent, 'function')
    assert.equal(await h.state.machineDeps.send('hi'), true)
    assert.deepEqual(h.calls.slice(-1), ['send:hi'])

    // interactions get the frozen deps shape.
    assert.equal(h.state.interactionsDeps.machine, h.machine)
    assert.equal(h.state.interactionsDeps.logger, h.logger)
    assert.equal(h.state.interactionsDeps.getMainAgent(), null)

    // input gets the final frozen deps shape (no config; presentation.formatCtx only).
    assert.equal(h.state.inputDeps.session, h.session)
    assert.equal(h.state.inputDeps.output, h.machine)
    assert.equal(h.state.inputDeps.interactions, h.interactions)
    assert.equal(h.state.inputDeps.config, undefined)
    assert.deepEqual(Object.keys(h.state.inputDeps.presentation), ['formatCtx'])
    assert.equal(h.state.inputDeps.presentation.formatCtx(1, 2), '--/-- (--%)')

    // pushEvent feeds the event queue; M3 dispatch routes host/tick/sent to the
    // machine consumption methods (inbound keeps going to input.handleInput);
    // M4 routes sent onward to interactions.onSent (machine first) and marker
    // to the loss-batch methods.
    h.state.machineDeps.pushEvent({ type: 'host', name: 'agent/status', args: [{}] })
    h.state.machineDeps.pushEvent({ type: 'tick', kind: 'flush' })
    h.state.machineDeps.pushEvent({ type: 'sent', seq: 7, ok: false })
    // M4：marker（BeginLoss/EndLoss 批量丢弃括号）分发到 machine 批方法。
    h.state.machineDeps.pushEvent({ type: 'marker', marker: 'BeginLoss' })
    h.state.machineDeps.pushEvent({ type: 'marker', marker: 'EndLoss' })
    await settle()
    assert.deepEqual(h.calls.slice(-6), [
      'host:agent/status',
      'tick:flush',
      'sent:7:false',
      'interactions.onSent:7:false',
      'beginLoss',
      'endLoss',
    ])
    assert.equal(h.calls.includes('input:undefined'), false)
  } finally {
    await runtime.shutdown()
  }
})

test('inbound arriving during backend.start is processed in arrival order', async () => {
  const h = createHarness({
    onStart: (input) => {
      input('first')
      input('second')
    },
  })
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  try {
    await settle()
    assert.deepEqual(h.calls.slice(-3), ['backend.start', 'input:first', 'input:second'])
  } finally {
    await runtime.shutdown()
  }
})

test('input callback ignores non-strings with a warning and never throws', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  try {
    const before = h.calls.length
    h.state.inputCallback(42)
    h.state.inputCallback(null)
    await settle()
    assert.equal(h.calls.length, before)
    assert.match(h.warnings.join('\n'), /input callback expects a string/)
  } finally {
    await runtime.shutdown()
  }
})

test('late inbound after shutdown is a no-op (closed queue)', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  await runtime.shutdown()
  const before = h.calls.length
  h.state.inputCallback('late')
  await settle()
  assert.equal(h.calls.length, before)
})

test('unprocessed events at shutdown are dropped and counted in one warning', async () => {
  const h = createHarness({
    onStart: (input) => {
      input('one')
      input('two')
      input('three')
    },
  })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  h.input.handleInput = async (text) => {
    h.calls.push(`input:${text}`)
    if (text === 'one') await gate
  }
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  // 'one' is in-flight (gated); 'two'/'three' are still queued behind it.
  await settle()
  const shutdownDone = runtime.shutdown()
  assert.match(h.warnings.join('\n'), /dropped 2 unprocessed event\(s\)/)
  release()
  await shutdownDone
  assert.deepEqual(h.calls.filter((call) => call.startsWith('input:')), ['input:one'])
})

test('backend.start failure cleans up without stop and rethrows the original error', async () => {
  const original = new Error('start failed')
  const h = createHarness({
    startError: original,
    onStart: (input) => input('queued-before-failure'),
  })
  await assert.rejects(
    createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules }),
    (error) => error === original,
  )
  // The inbound event was already in flight to the loop when start failed; the
  // cleanup awaits the loop exit, so it is delivered (not dropped).
  assert.equal(h.calls.includes('input:queued-before-failure'), true)
  const cleanup = h.calls.filter((call) => call !== 'backend.start' && !call.startsWith('input:'))
  assert.deepEqual(cleanup, [
    'load:fake-tui',
    'machine',
    'session',
    'session.init',
    'interactions',
    'input',
    'wireMachine',
    'wireInteractions',
    'input.close',
    'closeOutput',
    'interactions.reset',
    'unwireInteractions',
    'unwireMachine',
    'session.release',
  ])
  assert.equal(h.calls.includes('backend.stop'), false)
})

test('machine construction failure is contained and rethrown without later side effects', async () => {
  const h = createHarness()
  h.modules.createMachine = () => { throw new Error('machine broke') }
  await assert.rejects(
    createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules }),
    /machine broke/,
  )
  assert.deepEqual(h.calls, ['load:fake-tui'])
})

test('session.init failure also cleans up and never starts the backend', async () => {
  const h = createHarness({ failInit: true })
  await assert.rejects(
    createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules }),
    /init failed/,
  )
  assert.equal(h.calls.includes('backend.start'), false)
  assert.equal(h.calls.includes('session.release'), true)
  assert.equal(h.calls.includes('closeOutput'), true)
})

test('shutdown order is fixed, idempotent and reports closed', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  h.calls.length = 0
  await runtime.shutdown()
  assert.deepEqual(h.calls, [
    'input.close',
    'closeOutput',
    'interactions.reset',
    'unwireInteractions',
    'unwireMachine',
    'backend.stop',
    'session.release',
  ])
  assert.equal(runtime.isClosed(), true)

  h.calls.length = 0
  await runtime.shutdown()
  assert.deepEqual(h.calls, [])
})

test('shutdown continues after a failing step and logs it', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  h.machine.closeOutput = () => { throw new Error('close broke') }
  h.calls.length = 0
  await runtime.shutdown()
  assert.match(h.warnings.join('\n'), /machine.closeOutput failed: close broke/)
  assert.equal(h.calls.includes('backend.stop'), true)
  assert.equal(h.calls.includes('session.release'), true)
})

test('missing logger and missing module factories fail before side effects', async () => {
  await assert.rejects(
    createRuntime({ ctx: {}, raw: RAW, core: CORE, modules: createHarness().modules }),
    /missing ctx.logger/,
  )
  await assert.rejects(
    createRuntime({ ctx: createHarness().ctx, raw: RAW, core: CORE, modules: {} }),
    /missing module factory loadBackend/,
  )
  const h = createHarness()
  h.modules.stream = {}
  await assert.rejects(
    createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules }),
    /missing stream\.expandAssistantStream/,
  )
  assert.equal(h.calls.length, 0)
})

test('instance guard rejects concurrent/duplicate claims and allows re-entry after release', () => {
  const guard = createInstanceGuard()
  guard.claim()
  assert.equal(guard.isActive(), true)
  assert.throws(() => guard.claim(), /already loaded/)
  guard.release()
  assert.equal(guard.isActive(), false)
  guard.claim()
  guard.release()
})
