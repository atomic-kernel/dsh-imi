// foundation 装配与生命周期：把 ctx、输出状态机、session/input/interactions/backend
// 接成一个运行时，并负责 startup gate、失败清理与一次性的 shutdown。
//
// 零 DSH import：全部宿主能力经 ctx 与 modules 注入。模块工厂由 src/index.mjs
// 组装（composition root）；单测传入 fake modules，不加载真实 session/input/interactions。

const REQUIRED_FACTORIES = Object.freeze([
  'loadBackend',
  'bindCoreInput',
  'createMachine',
  'createSessionController',
  'createInteractions',
  'createInputController',
  'render',
  'footer',
  'formatCtx',
])

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function assertLogger(ctx) {
  const logger = ctx?.logger
  if (logger === undefined || logger === null || typeof logger.warn !== 'function') {
    throw new Error('dsh-imi: missing ctx.logger')
  }
  return logger
}

function assertModules(modules) {
  if (modules === null || typeof modules !== 'object') {
    throw new Error('dsh-imi: missing module factories')
  }
  for (const name of REQUIRED_FACTORIES) {
    if (typeof modules[name] !== 'function') {
      throw new Error(`dsh-imi: missing module factory ${name}`)
    }
  }
  const stream = modules.stream
  for (const name of ['expandAssistantStream', 'isTokenDelta', 'firstRecordTime', 'firstTokenTime']) {
    if (typeof stream?.[name] !== 'function') throw new Error(`dsh-imi: missing stream.${name}`)
  }
  const metrics = modules.metrics
  for (const name of ['computeTtft', 'computeTps', 'computeThinkingMs']) {
    if (typeof metrics?.[name] !== 'function') throw new Error(`dsh-imi: missing metrics.${name}`)
  }
}

function assertRuntimePieces({ machine, session, interactions, input }) {
  for (const name of ['wire', 'closeOutput', 'attachMainAgent']) {
    if (typeof machine?.[name] !== 'function') throw new Error(`dsh-imi: machine missing ${name}()`)
  }
  for (const name of ['init', 'release', 'prefsSnapshot', 'currentAgent']) {
    if (typeof session?.[name] !== 'function') throw new Error(`dsh-imi: session missing ${name}()`)
  }
  for (const name of ['wire', 'handleInput', 'isActive', 'reset']) {
    if (typeof interactions?.[name] !== 'function') throw new Error(`dsh-imi: interactions missing ${name}()`)
  }
  for (const name of ['handleInput', 'close']) {
    if (typeof input?.[name] !== 'function') throw new Error(`dsh-imi: input missing ${name}()`)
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
export async function createRuntime({ ctx, raw, core, modules }) {
  const logger = assertLogger(ctx)
  assertModules(modules)

  // 先加载 backend：失败时还没有 bind/监听/session。
  const backend = await modules.loadBackend(core.backend)

  let machine
  let session
  let presets = null

  let interactions
  let input
  let unwireMachine
  let unwireInteractions
  let unbind
  let started = false

  const pending = []
  let ready = false
  let closed = false
  let closing = null

  const warn = (message) => {
    try {
      logger.warn(message)
    } catch {
      // Logging must not break teardown.
    }
  }

  const step = (fn, label) => {
    if (typeof fn !== 'function') return
    try {
      fn()
    } catch (error) {
      warn(`dsh-imi: ${label} failed: ${reasonOf(error)}`)
    }
  }

  const stepAsync = async (fn, label) => {
    if (typeof fn !== 'function') return
    try {
      await fn()
    } catch (error) {
      warn(`dsh-imi: ${label} failed: ${reasonOf(error)}`)
    }
  }

  const dispatchInput = (text) => {
    try {
      const result = input.handleInput(text)
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        result.catch((error) => warn(`dsh-imi: core input failed: ${reasonOf(error)}`))
      }
    } catch (error) {
      warn(`dsh-imi: core input failed: ${reasonOf(error)}`)
    }
  }

  const cleanupPartial = async () => {
    step(unbind, 'unbindCoreInput')
    step(() => input?.close(), 'input.close')
    step(() => machine?.closeOutput(), 'machine.closeOutput')
    step(() => interactions?.reset(), 'interactions.reset')
    step(unwireInteractions, 'interactions.unwire')
    step(unwireMachine, 'machine.unwire')
    await stepAsync(() => session?.release(), 'session.release')
    if (pending.length > 0) {
      warn(`dsh-imi: startup failed; dropped ${pending.length} queued input(s)`)
    }
  }

  try {
    machine = modules.createMachine({
      logger,
      config: { toolSettleDelayMs: core.toolSettleDelayMs, outputIntervalSec: core.outputIntervalSec },
      prefsSnapshot: () => session.prefsSnapshot(),
      send: (text) => backend.imi_backend_send(text),
      render: modules.render,
      footer: modules.footer,
      stream: modules.stream,
      metrics: modules.metrics,
    })
    // Preset registration must finish before the first session is created:
    // dsh-imi moves the model-facing tool set into the preset roster, and the
    // session's setup hook mounts the selected preset.
    if (typeof modules.createPresetController === 'function') {
      presets = modules.createPresetController({ ctx, logger, config: core })
      await presets.init()
    }
    session = modules.createSessionController({ ctx, config: core, output: machine, presets })
    await session.init()

    interactions = modules.createInteractions({
      ctx,
      machine,
      getMainAgent: () => session.currentAgent(),
      logger,
    })
    input = modules.createInputController({
      ctx,
      logger,
      session,
      output: machine,
      interactions,
      presentation: { formatCtx: modules.formatCtx },
    })
    assertRuntimePieces({ machine, session, interactions, input })

    unwireMachine = machine.wire(ctx)
    unwireInteractions = interactions.wire()

    // Startup gate: imi_backend_start may deliver inbound text before it
    // resolves. Queue those inputs (never before session.init) and drain them
    // in arrival order once the backend is running.
    unbind = modules.bindCoreInput((text) => {
      if (closed) return
      if (!ready) {
        pending.push(text)
        return
      }
      dispatchInput(text)
    }, logger)

    await backend.imi_backend_start(raw, { logger })
    started = true
  } catch (error) {
    await cleanupPartial()
    throw error
  }

  ready = true
  for (const text of pending.splice(0)) dispatchInput(text)

  const shutdown = () => {
    if (closing !== null) return closing
    closing = (async () => {
      if (closed) return
      closed = true
      ready = false
      step(unbind, 'unbindCoreInput')
      step(() => input.close(), 'input.close')
      step(() => machine?.closeOutput(), 'machine.closeOutput')
      step(() => interactions.reset(), 'interactions.reset')
      step(unwireInteractions, 'interactions.unwire')
      step(unwireMachine, 'machine.unwire')
      await stepAsync(() => backend.imi_backend_stop(), 'backend.stop')
      await stepAsync(() => session.release(), 'session.release')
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
