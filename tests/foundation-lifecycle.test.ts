import assert from 'node:assert/strict'
import test from 'node:test'

import { createInstanceGuard, createRuntime } from '../dist/src/lifecycle.js'
import { createEventQueue } from '../dist/src/events/queue.js'
import { createEventLoop } from '../dist/src/events/loop.js'
import { textBubble } from '../dist/src/backends.js'
import { bubbleToText } from '../dist/backends/shared/src/bubble.js'
import type { ModuleFactories } from '../src/lifecycle.js'
import type { Stage } from '../src/input/stage.js'
import type { BackendContext, BackendModule, Bubble } from '../src/backends.js'
import type { ParsedConfig } from '../src/config.js'
import type { HostContext, Logger } from '../src/host.js'
import type { HostEvent, TickEvent } from '../src/events/queue.js'
import type { Core, MachineDeps, StreamHelpers, MetricsHelpers } from '../src/output/machine.js'
import type { RenderPrefs } from '../src/output/render.js'
import type { InputController, InputControllerDeps } from '../src/input/index.js'
import type { Interactions } from '../src/interactions/index.js'
import type { CuaController } from '../src/cua.js'
import type { SessionController } from '../src/session/controller.js'

/** 入站文本视图：fake input 收到 Bubble（合法入站）。 */
const textOf = (value: unknown): string => (Array.isArray(value) ? bubbleToText(value as Bubble) : String(value))

const CORE: ParsedConfig['core'] = Object.freeze({
  backend: 'telegram',
  toolSettleDelayMs: 500,
  outputIntervalSec: 0,
  argsLineWidth: 150,
  toolResultsLineWidth: 500,
  textResultsLineWidth: 10000,
  separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
  markdown: false,
})
const RAW: Readonly<Record<string, unknown>> = Object.freeze({ backend: 'telegram', platformOption: 'kept' })

/** createInteractions / createSessionController 的行内参数类型。 */
type InteractionsDeps = NonNullable<Parameters<typeof import('../src/interactions/index.js').createInteractions>[0]>
type SessionControllerDeps = NonNullable<Parameters<typeof import('../src/session/controller.js').createSessionController>[0]>

/** 假 machine：lifecycle 消费面（wire/closeOutput/attachMainAgent/事件消费/send）；缺 inputBegin 等，
 *  经工厂返回时按 Core 视图收窄。 */
interface FakeMachine {
  wire(): () => void
  closeOutput(): void
  attachMainAgent(): void
  handleHostEvent(event: HostEvent): void
  handleTick(event: TickEvent): void
  onSent(seq: number, ok: boolean): void
  sendRealtimeSeq(): { seq: number; promise: Promise<boolean> }
  sendRealtime(): Promise<boolean>
}

/** 假 session：lifecycle 消费面（init/release/prefsSnapshot/currentAgent）。 */
interface FakeSession {
  init(): Promise<void>
  release(): Promise<void>
  prefsSnapshot(): RenderPrefs
  currentAgent(): null
}


/** 侦察记录：input 回调 + 各工厂收到的 deps（按装配顺序陆续赋值）。 */
interface HarnessState {
  inputCallback: BackendContext['input'] | null
  machineDeps?: MachineDeps
  interactionsDeps?: InteractionsDeps
  inputDeps?: InputControllerDeps
  cuaDeps?: { ctx: HostContext; logger: Logger }
}

interface HarnessOptions {
  startError?: Error | null
  onStart?: ((input: BackendContext['input']) => void) | null
  failInit?: boolean
}

interface Harness {
  ctx: HostContext
  logger: Logger
  calls: string[]
  warnings: string[]
  state: HarnessState
  backend: BackendModule
  machine: FakeMachine
  session: FakeSession
  interactions: Interactions
  cua: CuaController
  input: InputController
  modules: ModuleFactories
}

function streamApi(): StreamHelpers {
  return {
    expandAssistantStream: () => [],
    isTokenDelta: () => false,
    firstRecordTime: () => undefined,
    firstTokenTime: () => undefined,
  }
}

function metricsApi(): MetricsHelpers {
  return { computeTtft: () => undefined, computeTps: () => undefined, computeThinkingMs: () => undefined }
}

function createHarness({ startError = null, onStart = null, failInit = false }: HarnessOptions = {}): Harness {
  const calls: string[] = []
  const warnings: string[] = []
  const state: HarnessState = { inputCallback: null }

  const logger: Logger = {
    warn: (message) => warnings.push(String(message)),
    info: () => {},
  }

  const backend: BackendModule = {
    async imi_backend_start(raw, context) {
      calls.push('backend.start')
      assert.equal(raw, RAW)
      assert.equal(context.logger, logger)
      assert.equal(typeof context.input, 'function')
      assert.equal(typeof context.stage, 'function')
      state.inputCallback = context.input
      onStart?.(state.inputCallback)
      if (startError !== null) throw startError
    },
    async imi_backend_stop() {
      calls.push('backend.stop')
    },
    async imi_backend_send(bubble) {
      calls.push(`send:${bubbleToText(bubble)}`)
      return true
    },
  }

  const machine: FakeMachine = {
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
  }

  const session: FakeSession = {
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

  const interactions: Interactions = {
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

  const input: InputController = {
    async handleInput(value) {
      calls.push(`input:${textOf(value)}`)
    },
    close() {
      calls.push('input.close')
    },
  }

  const cua: CuaController = {
    async init() { calls.push('cua.init') },
    status: () => ({ code: 'unavailable' }),
    async set() { return { code: 'unavailable' } },
    dangerFullAccess: () => false,
  }

  // 假模块工厂：machine/session 返回本文件的 fake（按 Core/SessionController 视图收窄）。
  const stage: Stage = {
    stage: async () => { calls.push('stage.stage'); return '/tmp/staged' },
    discardStaged: (...bubbles) => { calls.push(`stage.discardStaged:${bubbles.length}`) },
    cleanup: async () => { calls.push('stage.cleanup') },
  }

  const modules: ModuleFactories = {
    createStage: () => stage,
    async loadBackend(name) {
      calls.push(`load:${name}`)
      return backend
    },
    createEventQueue,
    createEventLoop,
    createMachine(deps) {
      calls.push('machine')
      state.machineDeps = deps
      return machine as unknown as Core
    },
    createSessionController(deps) {
      calls.push('session')
      // lifecycle 总是传完整 deps（参数类型因 src 的缺省值而可选）。
      const { ctx, config, output } = deps as SessionControllerDeps
      assert.equal(ctx, fakeCtx)
      assert.equal(config, CORE)
      assert.equal(output, machine)
      return session as unknown as SessionController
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
    createCuaController(deps) {
      calls.push('cua')
      state.cuaDeps = deps
      return cua
    },
    render: () => [],
    footer: () => '',
    formatCtx: () => '--/-- (--%)',
    stream: streamApi(),
    metrics: metricsApi(),
  }

  // 假宿主：ctx 只有 logger；modules 返回 fake machine/session（lifecycle 只按成员名校验）。
  const fakeCtx = { logger }
  return {
    ctx: fakeCtx as unknown as HostContext,
    logger,
    calls,
    warnings,
    state,
    backend,
    machine,
    session,
    interactions,
    cua,
    input,
    modules,
  }
}

async function settle(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

function order(calls: string[], label: string): number {
  return calls.indexOf(label)
}

test('assembly order: load -> machine/session.init -> interactions/input -> wire -> backend.start', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  try {
    const expected = [
      'load:telegram',
      'machine',
      'cua',
      'cua.init',
      'session',
      'session.init',
      'interactions',
      'input',
      'wireMachine',
      'wireInteractions',
      'backend.start',
    ]
    assert.deepEqual(h.calls, expected)

    // machine deps wired from foundation（装配已完成：三个 deps 都已赋值）。
    assert.ok(h.state.machineDeps && h.state.interactionsDeps && h.state.inputDeps)
    assert.equal(h.state.machineDeps.logger, h.logger)
    assert.deepEqual(h.state.machineDeps.config, { toolSettleDelayMs: 500, outputIntervalSec: 0 })
    assert.equal(h.state.machineDeps.prefsSnapshot().showTools?.maxArgLines, 1) // RenderPrefs 的展示项在类型上可选
    assert.equal(typeof h.state.machineDeps.pushEvent, 'function')
    assert.equal(await h.state.machineDeps.send(textBubble('hi')), true)
    assert.deepEqual(h.calls.slice(-1), ['send:hi'])

    // interactions get the frozen deps shape.
    assert.equal(h.state.interactionsDeps.machine, h.machine)
    assert.equal(h.state.interactionsDeps.logger, h.logger)
    assert.equal(h.state.interactionsDeps.getMainAgent(), null)
    // cua 在 session 之前装配（provider 按 Agent 注册工具），其“不再询问”开关接到 interactions，
    // 控制器本身接到 input（/cua）。
    assert.equal(h.state.cuaDeps?.ctx, h.ctx)
    assert.equal(h.state.cuaDeps?.logger, h.logger)
    assert.equal(h.state.interactionsDeps.getDangerFullAccess?.(), false)
    assert.equal(h.state.inputDeps.cua, h.cua)

    // input gets the final frozen deps shape (no config; presentation.formatCtx only).
    assert.equal(h.state.inputDeps.session, h.session)
    assert.equal(h.state.inputDeps.output, h.machine)
    assert.equal(h.state.inputDeps.interactions, h.interactions)
    // 断言 deps 不含 config（InputControllerDeps 类型上也没有该键）。
    assert.equal((h.state.inputDeps as { config?: unknown }).config, undefined)
    assert.deepEqual(Object.keys(h.state.inputDeps.presentation), ['formatCtx'])
    assert.equal(h.state.inputDeps.presentation.formatCtx(1, 2), '--/-- (--%)')

    // pushEvent feeds the event queue; M3 dispatch routes host/tick/sent to the
    // machine consumption methods (inbound keeps going to input.handleInput);
    // M4 routes sent onward to interactions.onSent (machine first).
    h.state.machineDeps.pushEvent({ type: 'host', name: 'agent/status', args: [{}] })
    h.state.machineDeps.pushEvent({ type: 'tick', kind: 'flush' })
    h.state.machineDeps.pushEvent({ type: 'sent', seq: 7, ok: false })
    await settle()
    assert.deepEqual(h.calls.slice(-4), [
      'host:agent/status',
      'tick:flush',
      'sent:7:false',
      'interactions.onSent:7:false',
    ])
    assert.equal(h.calls.includes('input:undefined'), false)
  } finally {
    await runtime.shutdown()
  }
})

test('inbound arriving during backend.start is processed in arrival order', async () => {
  const h = createHarness({
    onStart: (input) => {
      input(textBubble('first'), [])
      input(textBubble('second'), [])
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

test('input callback: a non-bubble or a non-bubble quote is discarded and ignored with one warning each', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  try {
    h.calls.length = 0
    assert.ok(h.state.inputCallback) // backend.start 已注入 input 回调
    // @ts-expect-error 故意传非气泡，验证 discard + warn + 忽略
    h.state.inputCallback(42)
    // @ts-expect-error 故意传 null，验证 warn + 忽略
    h.state.inputCallback(null)
    // 合法 bubble 配非法 quote：整条忽略，两者的合法 path 部件都删。
    // @ts-expect-error 故意传非法 quote
    h.state.inputCallback([{ type: 'file', path: '/tmp/a.pdf' }], [{ type: 'bogus', path: '/tmp/b.pdf' }])
    // 未知部件类型的 bubble 同样忽略。
    // @ts-expect-error 故意传未知部件
    h.state.inputCallback([{ type: 'text', text: 'x' }, { type: 'bogus' }])
    // 合法 bubble 但缺 quote（合同：两参必填）同样忽略。
    // @ts-expect-error 故意缺 quote
    h.state.inputCallback([{ type: 'text', text: 'x' }])
    await settle()
    assert.deepEqual(h.calls, ['stage.discardStaged:2', 'stage.discardStaged:2', 'stage.discardStaged:2', 'stage.discardStaged:2', 'stage.discardStaged:2'])
    assert.equal(h.warnings.filter((warning) => /input callback expects a bubble; ignored/u.test(warning)).length, 5)
  } finally {
    await runtime.shutdown()
  }
})

test('input callback: a valid bubble with a quote reaches input with both', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  try {
    assert.ok(h.state.inputCallback)
    h.state.inputCallback(textBubble('late'), textBubble('quote'))
    await settle()
    assert.deepEqual(h.calls.filter((call) => call.startsWith('input:')), ['input:late'])
  } finally {
    await runtime.shutdown()
  }
})

test('late inbound after shutdown is ignored and its staged files are discarded', async () => {
  const h = createHarness()
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  await runtime.shutdown()
  h.calls.length = 0
  assert.ok(h.state.inputCallback) // backend.start 已注入 input 回调
  h.state.inputCallback([{ type: 'file', path: '/tmp/late.pdf' }], [])
  await settle()
  assert.deepEqual(h.calls, ['stage.discardStaged:2'])
  assert.deepEqual(h.warnings, [])
})

test('unprocessed events at shutdown are dropped and counted in one warning', async () => {
  const h = createHarness({
    onStart: (input) => {
      input(textBubble('one'), [])
      input(textBubble('two'), [])
      input(textBubble('three'), [])
    },
  })
  let release: ((value?: unknown) => void) | undefined
  const gate = new Promise((resolve) => { release = resolve })
  h.input.handleInput = async (value) => {
    const text = textOf(value)
    h.calls.push(`input:${text}`)
    if (text === 'one') await gate
  }
  const runtime = await createRuntime({ ctx: h.ctx, raw: RAW, core: CORE, modules: h.modules })
  // 'one' is in-flight (gated); 'two'/'three' are still queued behind it.
  await settle()
  const shutdownDone = runtime.shutdown()
  assert.match(h.warnings.join('\n'), /dropped 2 unprocessed event\(s\)/)
  assert.ok(release) // gate executor 已同步赋值
  release()
  await shutdownDone
  assert.deepEqual(h.calls.filter((call) => call.startsWith('input:')), ['input:one'])
})

test('backend.start failure cleans up without stop and rethrows the original error', async () => {
  const original = new Error('start failed')
  const h = createHarness({
    startError: original,
    onStart: (input) => input(textBubble('queued-before-failure'), []),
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
    'load:telegram',
    'machine',
    'cua',
    'cua.init',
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
    'stage.cleanup', // 启动失败：暂存目录同样删掉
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
  // stage 在 try 之前创建：启动失败的 cleanupPartial 也会清它的（空）目录。
  assert.deepEqual(h.calls, ['load:telegram', 'stage.cleanup'])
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
    'stage.cleanup', // backend.stop 之后：不再有在途 stage 重建文件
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
    // @ts-expect-error 故意传缺 logger 的 ctx，验证 fail-fast
    createRuntime({ ctx: {}, raw: RAW, core: CORE, modules: createHarness().modules }),
    /missing ctx.logger/,
  )
  await assert.rejects(
    // @ts-expect-error 故意传空模块工厂，验证 fail-fast
    createRuntime({ ctx: createHarness().ctx, raw: RAW, core: CORE, modules: {} }),
    /missing module factory loadBackend/,
  )
  const h = createHarness()
  // @ts-expect-error 故意把 stream 助手置空，验证 fail-fast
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
