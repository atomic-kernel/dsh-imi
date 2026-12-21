// foundation 装配与生命周期：把 ctx、事件队列/处理循环、输出状态机、
// session/input/interactions/backend 接成一个运行时，并负责失败清理与一次性的 shutdown。
//
// 装配顺序（design output-flow §4 / backend-contract §10）：
//   装配完成（含事件队列与处理循环已启动）→ backend.start(config, { logger, input, stage })。
//   早到的入站消息在 start 期间只入队，排在队列头按序处理（取代旧 startup gate 与
//   port.mjs bind/unbind 机制；TS 化后同路径不变）。
// 入站回调（backend-contract §2）：气泡 / 引用非法 → 先删两者里合法 path 部件的暂存文件再 warn + 忽略；
// 已关闭 → 忽略并删暂存文件；合法 → 同步入队 { type:'inbound', bubble, quote }（quote 缺省归一为 []）。
//
// 零 DSH import：全部宿主能力经 ctx 与 modules 注入。模块工厂由 src/index.mjs
// 组装（composition root）；单测传入 fake modules，不加载真实 session/input/interactions。

import type { HostContext, Logger } from './host.js'
import type { CoreEvent, EventQueue, HostEvent, TickEvent } from './events/queue.js'
import type { Core } from './output/machine.js'
import type { SessionController } from './session/controller.js'
import type { Interactions } from './interactions/index.js'
import type { InputController } from './input/index.js'
import type { PresetController } from './presets/index.js'
import type { CuaController } from './cua.js'
import { createStage, type Stage } from './input/stage.js'
import { isBubble, type BackendModule } from './backends.js'
import type { ParsedConfig } from './config.js'
import type { RenderFn } from './output/machine.js'
import type { FooterFn } from './output/machine.js'
import type { StreamHelpers, MetricsHelpers } from './output/machine.js'

/** composition root 注入的模块工厂集合（src/index.ts 组装；单测传 fake）。 */
export interface ModuleFactories {
  loadBackend: (name: string) => Promise<BackendModule>
  createEventQueue: typeof import('./events/queue.js').createEventQueue
  createEventLoop: typeof import('./events/loop.js').createEventLoop
  createMachine: typeof import('./output/machine.js').createMachine
  createSessionController: typeof import('./session/controller.js').createSessionController
  createInteractions: typeof import('./interactions/index.js').createInteractions
  createInputController: typeof import('./input/index.js').createInputController
  createPresetController?: typeof import('./presets/index.js').createPresetController
  createCuaController: typeof import('./cua.js').createCuaController
  /** 入站媒体暂存（media.md §4.4）；缺省真实实现，测试注入临时目录。 */
  createStage?: typeof createStage
  render: RenderFn
  footer: FooterFn
  formatCtx: (used: number | undefined, window: number | undefined) => string
  stream: StreamHelpers
  metrics: MetricsHelpers
}

const REQUIRED_FACTORIES = Object.freeze([
  'loadBackend',
  'createEventQueue',
  'createEventLoop',
  'createMachine',
  'createSessionController',
  'createInteractions',
  'createInputController',
  'createCuaController',
  'render',
  'footer',
  'formatCtx',
])

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function assertLogger(ctx: HostContext | undefined): Logger {
  const logger = ctx?.logger
  if (logger === undefined || logger === null || typeof logger.warn !== 'function') {
    throw new Error('dsh-imi: missing ctx.logger')
  }
  return logger
}

function assertModules(modules: ModuleFactories): void {
  if (modules === null || typeof modules !== 'object') {
    throw new Error('dsh-imi: missing module factories')
  }
  for (const name of REQUIRED_FACTORIES) {
    if (typeof (modules as unknown as Record<string, unknown>)[name] !== 'function') {
      throw new Error(`dsh-imi: missing module factory ${name}`)
    }
  }
  const stream = modules.stream
  for (const name of ['expandAssistantStream', 'isTokenDelta', 'firstRecordTime', 'firstTokenTime']) {
    if (typeof (stream as unknown as Record<string, unknown> | undefined)?.[name] !== 'function') throw new Error(`dsh-imi: missing stream.${name}`)
  }
  const metrics = modules.metrics
  for (const name of ['computeTtft', 'computeTps', 'computeThinkingMs']) {
    if (typeof (metrics as unknown as Record<string, unknown> | undefined)?.[name] !== 'function') throw new Error(`dsh-imi: missing metrics.${name}`)
  }
}

function assertRuntimePieces({ machine, session, interactions, input }: {
  machine: Core | undefined
  session: SessionController | undefined
  interactions: Interactions | undefined
  input: InputController | undefined
}): void {
  for (const name of [
    'wire', 'closeOutput', 'attachMainAgent',
    'handleHostEvent', 'handleTick', 'onSent', 'sendRealtimeSeq',
  ]) {
    if (typeof (machine as unknown as Record<string, unknown> | undefined)?.[name] !== 'function') throw new Error(`dsh-imi: machine missing ${name}()`)
  }
  for (const name of ['init', 'release', 'prefsSnapshot', 'currentAgent']) {
    if (typeof (session as unknown as Record<string, unknown> | undefined)?.[name] !== 'function') throw new Error(`dsh-imi: session missing ${name}()`)
  }
  for (const name of ['wire', 'handleInput', 'isActive', 'onSent', 'pump', 'reset']) {
    if (typeof (interactions as unknown as Record<string, unknown> | undefined)?.[name] !== 'function') throw new Error(`dsh-imi: interactions missing ${name}()`)
  }
  for (const name of ['handleInput', 'close']) {
    if (typeof (input as unknown as Record<string, unknown> | undefined)?.[name] !== 'function') throw new Error(`dsh-imi: input missing ${name}()`)
  }
}

/** One process-wide plugin instance guard (module-level in src/index.mjs). */
export function createInstanceGuard() {
  let active = false
  return {
    claim() {
      if (active) throw new Error('dsh-imi: already loaded in this process')
      active = true
    },
    release() {
      active = false
    },
    isActive() {
      return active
    },
  }
}

/**
 * Build one dsh-imi runtime. On failure all resources created so far are
 * cleaned up and the original error is rethrown (plugin load failure).
 *
 * @param {{
 *   ctx: object,
 *   raw: object,
 *   core: object,
 *   modules: object,
 * }} options
 * @returns {Promise<{ shutdown: () => Promise<void>, isClosed: () => boolean }>}
 */
export async function createRuntime({ ctx, raw, core, modules }: {
  ctx: HostContext
  raw: Readonly<Record<string, unknown>>
  core: ParsedConfig['core']
  modules: ModuleFactories
}): Promise<{ shutdown: () => Promise<void>; isClosed: () => boolean; isStarted: () => boolean }> {
  const logger = assertLogger(ctx)
  assertModules(modules)

  // 先加载 backend：失败时还没有监听/session。
  const backend = await modules.loadBackend(core.backend)

  // 事件队列先行：machine 的 send actor 完成结果要 pushEvent 回队（design §5）。
  const events = modules.createEventQueue()
  // 入站暂存目录归属本进程；shutdown 在 backend.stop() 之后整目录删（否则在途 stage 会在删除后重建文件）。
  const stage: Stage = (modules.createStage ?? createStage)()

  let machine: Core | undefined
  let session: SessionController | undefined
  let presets: PresetController | null = null
  let cua: CuaController | null = null

  let interactions: Interactions | undefined
  let input: InputController | undefined
  let unwireMachine: (() => void) | undefined
  let unwireInteractions: (() => void) | undefined
  let loopDone: Promise<void> | undefined
  let started = false

  let closed = false
  let closing: Promise<void> | null = null

  const warn = (message: string) => {
    try {
      logger.warn(message)
    } catch {
      // Logging must not break teardown.
    }
  }

  const step = (fn: (() => void) | undefined, label: string) => {
    if (typeof fn !== 'function') return
    try {
      fn()
    } catch (error) {
      warn(`dsh-imi: ${label} failed: ${reasonOf(error)}`)
    }
  }

  const stepAsync = async (fn: (() => Promise<void> | undefined) | undefined | null, label: string) => {
    if (typeof fn !== 'function') return
    try {
      await fn()
    } catch (error) {
      warn(`dsh-imi: ${label} failed: ${reasonOf(error)}`)
    }
  }

  // ---------------------------------------------------------------- 事件分发

  /**
   * loop 的 dispatch 表（design §2）。inbound → input.handleInput（其内部
   * tail 串行已随 M4 删除，串行化由 loop 保证）；host/tick → machine 消费
   * （M3 语义事件化，machine 内做 mainAgent/main session 过滤）；sent →
   * machine.onSent（M3 空钩子）+ interactions.onSent（M4 交互 fail-closed，
   * 排在 machine 之后）；marker → interactions.pump（M4 交互提升）。
   * closed guard 对齐 inbound 既有语义：shutdown 置位后 in-flight 事件丢弃。
   */
  function dispatchEvent(event: CoreEvent): unknown {
    switch (event?.type) {
      case 'inbound':
        if (closed) return undefined
        return input!.handleInput(event.bubble, event.quote)
      case 'host':
        if (closed) return undefined
        return machine!.handleHostEvent(event as HostEvent)
      case 'tick':
        if (closed) return undefined
        return machine!.handleTick(event as TickEvent)
      case 'sent': {
        if (closed) return undefined
        machine!.onSent(event.seq, event.ok)
        return interactions!.onSent(event.seq, event.ok)
      }
      case 'marker': {
        if (closed) return undefined
        if (event.marker === 'PromoteInteraction') return interactions!.pump()
        return undefined
      }
      default:
        return undefined
    }
  }

  /** 单个事件处理失败的可见提示（design §4：warn + 继续并发一条 ERROR_TEXT）。 */
  function notifyError(text: string) {
    step(() => machine?.sendRealtime(text), 'event loop error bubble')
  }

  /** backend input 回调（backend-contract §2）：同步入队、永不 reject；非法气泡 warn + 忽略，暂存文件都删。 */
  function inputCallback(bubble: unknown, quote?: unknown): void {
    if (closed) {
      stage.discardStaged(bubble, quote)
      return
    }
    if (!isBubble(bubble) || (quote !== undefined && !isBubble(quote))) {
      stage.discardStaged(bubble, quote)
      warn('dsh-imi: input callback expects a bubble; ignored')
      return
    }
    events.push({ type: 'inbound', bubble, quote: quote ?? [] })
  }

  const loop = modules.createEventLoop({
    queue: events,
    dispatch: dispatchEvent,
    notifyError,
    logger,
  })

  const stopEventLoop = async () => {
    const dropped = events.close()
    if (dropped.length > 0) {
      warn(`dsh-imi: dropped ${dropped.length} unprocessed event(s)`)
    }
    await stepAsync(() => loopDone ?? Promise.resolve(), 'event loop exit')
  }

  const cleanupPartial = async () => {
    await stopEventLoop()
    step(() => input?.close(), 'input.close')
    step(() => machine?.closeOutput(), 'machine.closeOutput')
    step(() => interactions?.reset(), 'interactions.reset')
    step(unwireInteractions, 'interactions.unwire')
    step(unwireMachine, 'machine.unwire')
    await stepAsync(() => session?.release(), 'session.release')
    await stepAsync(() => stage.cleanup(), 'stage.cleanup')
  }

  try {
    machine = modules.createMachine({
      logger,
      config: { toolSettleDelayMs: core.toolSettleDelayMs, outputIntervalSec: core.outputIntervalSec },
      prefsSnapshot: () => session!.prefsSnapshot(),
      send: (bubble) => backend.imi_backend_send(bubble),
      pushEvent: (event) => events.push(event),
      render: modules.render,
      footer: modules.footer,
      stream: modules.stream,
      metrics: modules.metrics,
      // 回合异常结束时撤回未领取的消息（status-flow §3.3）：宿主 inbox.remove 同步 emit
      // agent/inbox/discarded，经队列排在当前事件之后处理。
      withdraw: (id) => {
        const inbox = session!.currentAgent()?.inbox
        return typeof inbox?.remove === 'function' ? inbox.remove(id) === true : false
      },
    })
    // Preset registration must finish before the first session is created:
    // dsh-imi moves the model-facing tool set into the preset roster, and the
    // session's setup hook mounts the selected preset.
    if (modules.createPresetController !== undefined) {
      presets = modules.createPresetController({ ctx, logger, config: core })
      await presets.init()
    }
    // cua rows mount before the first session too: the provider registers its tools per Agent.
    cua = modules.createCuaController({ ctx, logger })
    await cua.init()
    session = modules.createSessionController({
      ctx,
      config: core,
      output: machine,
      presets: presets as unknown as import('./session/controller.js').PresetControllerLike | null,
    })
    await session.init()

    interactions = modules.createInteractions({
      ctx,
      machine,
      getMainAgent: () => session!.currentAgent(),
      logger,
      pushEvent: (event) => events.push(event),
      getDangerFullAccess: () => cua?.dangerFullAccess() ?? false,
    })
    input = modules.createInputController({
      ctx,
      logger,
      session,
      output: machine,
      interactions,
      presentation: { formatCtx: modules.formatCtx },
      discardStaged: stage.discardStaged,
      cua,
    })
    assertRuntimePieces({ machine, session, interactions, input })

    unwireMachine = machine.wire(ctx)
    unwireInteractions = interactions.wire()

    // 装配完成：启动处理循环，然后才 start backend（backend-contract §0）。
    // start 期间（含 resolve 前）收到的入站消息经 inputCallback 入队，按到达序处理。
    loopDone = loop.loop()
    void loopDone.catch((error) => {
      warn(`dsh-imi: event loop crashed: ${reasonOf(error)}`)
    })

    await backend.imi_backend_start(raw, { logger, input: inputCallback, stage: stage.stage })
    started = true
  } catch (error) {
    await cleanupPartial()
    throw error
  }

  const shutdown = () => {
    if (closing !== null) return closing
    closing = (async () => {
      if (closed) return
      closed = true
      // 先关事件队列：在途 handler 处理完退出，剩余事件丢弃并 warn 总数。
      await stopEventLoop()
      step(() => input?.close(), 'input.close')
      step(() => machine?.closeOutput(), 'machine.closeOutput')
      step(() => interactions?.reset(), 'interactions.reset')
      step(unwireInteractions, 'interactions.unwire')
      step(unwireMachine, 'machine.unwire')
      await stepAsync(() => backend.imi_backend_stop(), 'backend.stop')
      await stepAsync(() => stage.cleanup(), 'stage.cleanup') // backend.stop 之后：不再有在途 stage
      await stepAsync(() => session?.release(), 'session.release')
    })()
    return closing
  }

  return {
    shutdown,
    isClosed: () => closed,
    // Test/debug only; not part of the frozen cross-module interface.
    isStarted: () => started,
  }
}
