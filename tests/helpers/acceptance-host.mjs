// L2 FakeHost: assemble the real window core (session + interactions + input +
// output machine + presentation) against a fake DSH ctx. No real dsh process,
// no network, no real timers.
//
// The fake side only emulates host contracts documented in docs/research:
// session event broadcast, agent status/inbox notifications, waterfall
// answerers, services used by session/input.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMachine } from '../../dist/output/machine.js'
import { render } from '../../dist/output/render.js'
import { footer, formatCtx } from '../../dist/output/footer.js'
import {
  expandAssistantStream, isTokenDelta, firstRecordTime, firstTokenTime,
} from '../../dist/output/stream.js'
import { computeTtft, computeTps, computeThinkingMs } from '../../dist/output/metrics.js'
import { createSessionController } from '../../dist/session/index.js'
import { createInteractions } from '../../dist/interactions/index.js'
import { createInputController } from '../../dist/input/index.js'
import { createClock, settleMicrotasks } from './acceptance-clock.mjs'
import { createFakeBackend } from './acceptance-backend.mjs'
import { createFakeCtx, createFakeSession } from './acceptance-context.mjs'
import { createMachineEventPump } from './machine-event-pump.mjs'
import { assistantMessage, turnStart } from './acceptance-events.mjs'

const DEFAULT_CORE = {
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  reasoningEffort: 'high',
  permissionPreset: 'workspace-write',
  toolSettleDelayMs: 500,
  outputIntervalSec: 0,
  argsLineWidth: 150,
  toolResultsLineWidth: 500,
  textResultsLineWidth: 10000,
  separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
  markdown: false,
}

const STREAM = { expandAssistantStream, isTokenDelta, firstRecordTime, firstTokenTime }
const METRICS = { computeTtft, computeTps, computeThinkingMs }

function makeAgent({ session, host, selection }) {
  const agent = {
    session,
    id: session.header.id,
    status: 'idle',
    turnSeq: 0,
    inbox: {
      nextStep: [],
      nextTurn: [],
      byId: new Map(),
      cleared: 0,
      clear() {
        agent.inbox.cleared += 1
        const queued = [...agent.inbox.nextStep.splice(0), ...agent.inbox.nextTurn.splice(0)]
        for (const message of queued) agent.inbox.byId.delete(message.id)
      },
      // 与真实 DSH 同形：remove 只删仍未领取的消息，并同步 emit discarded（status-flow §3.3）。
      remove(id) {
        const message = agent.inbox.byId.get(id)
        if (message === undefined) return false
        for (const queue of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
          const index = queue.findIndex(item => item.id === id)
          if (index !== -1) queue.splice(index, 1)
        }
        agent.inbox.byId.delete(id)
        host.ctx.dispatch('agent/inbox/discarded', { agent, message })
        return true
      },
    },
    selection: { ...selection },
    steerCalls: [],
    followupCalls: [],
    cancelCalls: [],
    model: {
      current: () => ({ ...agent.selection }),
      select(next) {
        agent.selection = { ...agent.selection, ...next }
        host.log.push(['model.select', agent.id, next])
      },
    },
    steer(message) {
      agent.steerCalls.push(message)
      agent.inbox.byId.set(message.id, message)
      agent.inbox.nextStep.push(message)
    },
    followup(message) {
      agent.followupCalls.push(message)
      agent.inbox.byId.set(message.id, message)
      agent.inbox.nextTurn.push(message)
      if (agent.status === 'idle') {
        host.setAgentStatus(agent, 'running')
        agent.turnSeq += 1
        host.emitAgent(agent, turnStart(agent.turnSeq, host.clock.now()))
      }
    },
    cancel(cause, { keepInbox } = {}) {
      agent.cancelCalls.push(cause)
      if (keepInbox === true) return
      const queued = [...agent.inbox.nextStep.splice(0), ...agent.inbox.nextTurn.splice(0)]
      for (const message of queued) {
        agent.inbox.byId.delete(message.id)
        host.ctx.dispatch('agent/inbox/discarded', { agent, message })
      }
    },
  }
  return agent
}

/**
 * @param {{
 *   config?: object, dirs?: object, clock?: object, backend?: object,
 *   agentOptions?: object, snapshots?: object[], skills?: object[],
 *   commandScript?: object, hostOptions?: object,
 * }} options
 */
export async function createWindowHost(options = {}) {
  const clock = options.clock ?? createClock()
  const backend = options.backend ?? createFakeBackend({ clock })
  const config = { ...DEFAULT_CORE, ...(options.config ?? {}) }
  const root = options.dirs?.root ?? await mkdtemp(join(tmpdir(), 'dsh-imi-acceptance-'))
  const dirs = {
    root,
    prefsDir: options.dirs?.prefsDir ?? join(root, 'prefs'),
    mruFile: options.dirs?.mruFile ?? join(root, 'mru.json'),
    startCwd: options.dirs?.startCwd ?? root,
    home: options.dirs?.home ?? root,
  }

  const warnings = []
  const log = []
  const logger = {
    warn: (...args) => { warnings.push(args.map(String).join(' ')); log.push(['warn', ...args]) },
    info: (...args) => { log.push(['info', ...args]) },
    debug: (...args) => { log.push(['debug', ...args]) },
  }

  const services = createHostServices({
    clock, config, dirs, skills: options.skills,
    projection: options.projection, tokenMeter: options.tokenMeter,
  })
  const ctx = createFakeCtx({ projection: options.projection, tokenMeter: options.tokenMeter, logger })
  Object.assign(ctx, services.ctx)
  ctx.llm = {
    ...ctx.llm,
    listProviders: () => [
      { id: 'deepseek-official', name: 'DeepSeek' },
      { id: 'myds', name: 'MYDS' },
    ],
    listModels: async (provider) => [{ provider, id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }],
  }

  // M3：machine 事件经同步泵消费（真实运行时归事件循环；见 machine-event-pump.mjs）
  // M4：最终在 interactions 创建后 pump.attach(machine, interactions) 绑定 Sent 消费。
  const pump = createMachineEventPump()
  const machine = createMachine({
    logger,
    config: {
      toolSettleDelayMs: config.toolSettleDelayMs,
      outputIntervalSec: config.outputIntervalSec,
    },
    prefsSnapshot: () => session.prefsSnapshot(),
    send: text => backend.send(text),
    pushEvent: pump.push,
    clock,
    render,
    footer,
    stream: STREAM,
    metrics: METRICS,
    // 与 lifecycle 同样的装配：回合异常结束时经当前 agent 的 inbox.remove 撤回（status-flow §3.3）。
    withdraw: (id) => {
      const inbox = session.currentAgent()?.inbox
      return typeof inbox?.remove === 'function' ? inbox.remove(id) === true : false
    },
  })

  const session = createSessionController({
    ctx,
    config,
    output: machine,
    dirs,
    now: () => clock.now(),
  })
  await session.init()

  const interactions = createInteractions({
    ctx,
    machine,
    getMainAgent: () => session.currentAgent(),
    logger,
    pushEvent: pump.push,
  })
  const input = createInputController({
    ctx,
    logger,
    session,
    output: machine,
    interactions,
    presentation: { formatCtx },
  })

  const unwireMachine = machine.wire(ctx)
  const unwireInteractions = interactions.wire()
  // M4：pump 绑定 interactions（Sent 事件的 fail-closed 消费）。
  pump.attach(machine, interactions)

  function findAgent() {
    return session.currentAgent()
  }

  function setAgentStatus(agent, next) {
    if (agent.status === next) return
    agent.status = next
    ctx.dispatch('agent/status', { agent, status: next })
  }

  function emitAgent(agent, event) {
    if (event === undefined) return
    // Session events are delivered through the agent session, not agent event bus.
    if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'step/start'
        || event.type === 'assistant/message' || event.type === 'tool/call'
        || event.type === 'tool/result' || event.type === 'user/message'
        || event.type.startsWith('compaction/')) {
      agent.session.append(event.type, event.data, { time: event.time })
      return
    }
    ctx.dispatch(event.type, event)
  }

  function claimNext(agent, { turn = agent.turnSeq, count } = {}) {
    const claimed = [...agent.inbox.nextStep.splice(0)]
    if (agent.inbox.nextTurn.length > 0) claimed.push(agent.inbox.nextTurn.shift())
    const take = count === undefined ? claimed : claimed.slice(0, count)
    for (const message of take) {
      ctx.dispatch('agent/inbox/claimed', { agent, message, turn })
    }
    return take
  }

  function showMessage(agent, message) {
    const actual = typeof message === 'string' ? agent.inbox.byId.get(message) : message
    if (actual === undefined) throw new Error(`unknown message: ${String(message)}`)
    agent.session.append('user/message', {
      id: actual.id,
      role: 'user',
      content: actual.content,
      source: actual.source ?? { kind: 'user' },
    }, { time: clock.now() })
    agent.inbox.byId.delete(actual.id)
    return actual
  }

  function finishTurn(agent, reason = 'completed', { idle = true } = {}) {
    const turn = agent.turnSeq
    agent.session.append('turn/end', { turn, reason: { kind: reason } }, { time: clock.now() })
    if (idle) setAgentStatus(agent, 'idle')
  }

  function finishAbort(agent) {
    const turn = agent.turnSeq
    // 与真实 DSH 同形：/esc 取消的 reason 带 user 原因。
    agent.session.append('turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } }, { time: clock.now() })
    setAgentStatus(agent, 'idle')
  }

  async function settle() {
    await settleMicrotasks(24)
  }

  async function advance(ms) {
    clock.advance(ms)
    await settle()
    if (clock.errors.length > 0) throw clock.errors[0]
  }

  function makeRequestAgent(agent) {
    return agent ?? findAgent()
  }

  function approval({ toolName = 'bash', reason, displayReason, agent, signal } = {}) {
    const request = {
      agent: makeRequestAgent(agent),
      toolName,
      reason,
      ...(displayReason === undefined ? {} : { displayReason }),
    }
    if (signal !== undefined) request.signal = signal
    const promise = ctx.waterfall(
      'approval/request',
      request,
      () => Promise.resolve('unavailable'),
    )
    return { request, promise }
  }

  function question({ questions, agent, signal } = {}) {
    const request = {
      agent: makeRequestAgent(agent),
      questions: questions ?? [],
    }
    if (signal !== undefined) request.signal = signal
    const promise = ctx.waterfall(
      'user-questions/request',
      request,
      () => Promise.reject(Object.assign(new Error('NO_PROVIDER'), { code: 'NO_PROVIDER' })),
    )
    return { request, promise }
  }

  const host = {
    clock,
    config,
    dirs,
    root,
    ctx,
    services,
    backend,
    session,
    machine,
    interactions,
    input,
    warnings,
    log,
    get agent() { return findAgent() },
    get texts() { return backend.texts() },
    get sendCalls() { return backend.calls },
    async inputText(text) {
      await input.handleInput(text)
      await settle()
    },
    async settle() { await settle() },
    async advance(ms) { await advance(ms) },
    setAgentStatus,
    emitAgent,
    claimNext,
    showMessage,
    finishTurn,
    finishAbort,
    approval,
    question,
    assistant(agent, inputEvent) {
      const actual = makeRequestAgent(agent)
      const event = inputEvent ?? assistantMessage({})
      actual.session.append(event.type, event.data, { time: event.time })
    },
    step(agent, { turn, step } = {}) {
      const actual = makeRequestAgent(agent)
      const t = turn ?? actual.turnSeq
      const s = step ?? 1
      actual.session.append('step/start', { turn: t, step: s }, { time: clock.now() })
    },
    turnStart(agent) {
      const actual = makeRequestAgent(agent)
      actual.turnSeq += 1
      actual.session.append('turn/start', { turn: actual.turnSeq }, { time: clock.now() })
    },
    async close() {
      let firstError
      const attempt = async (fn, label) => {
        try { await fn() } catch (error) { firstError ??= error; logger.warn(`close ${label}: ${error}`) }
      }
      await attempt(() => { input.close() }, 'input.close')
      await attempt(() => { machine.closeOutput() }, 'machine.closeOutput')
      await attempt(() => { interactions.reset() }, 'interactions.reset')
      await attempt(() => { unwireMachine() }, 'unwireMachine')
      await attempt(() => { unwireInteractions() }, 'unwireInteractions')
      await attempt(() => session.release(), 'session.release')
      if (options.dirs?.root === undefined) {
        await rm(root, { recursive: true, force: true })
      }
      if (firstError) throw firstError
    },
  }

  // Services need the live host for agent creation helpers.
  services.attach(host)
  return host
}

function createHostServices({ clock, config, dirs, skills, projection, tokenMeter }) {
  const state = {
    host: null,
    agents: new Map(),
    sessions: new Map(),
    snapshots: [],
    disposable: [],
    executeCalls: [],
    openCalls: [],
    disposeCalls: [],
    setupCalls: [],
    goalResult: { kind: 'success', text: 'Goal set.' },
    goalError: null,
    compactMode: 'auto',
    compactText: 'Compacted 1 history item.',
    skills: skills ?? [],
    skillListError: null,
    modelInfoError: null,
    callConfigError: null,
    permissionValues: new Map(),
    currentPreset: config.permissionPreset ?? 'workspace-write',
    createError: null,
    resumeError: null,
    openError: null,
    listError: null,
  }

  function attach(host) { state.host = host }

  function addSession({ id, cwd = dirs.startCwd, origin = 'main', createdAt = clock.now() } = {}) {
    const session = createFakeSession({ id, cwd, origin, clock, header: { createdAt } })
    state.sessions.set(id, session)
    state.snapshots.push({ id, header: session.header })
    return session
  }

  function createAgent({ id, cwd, agentOptions = {}, origin = 'main', meta = {}, seed, inheritedEventCount }) {
    // seed/meta 与宿主合同同形：复制 seed 为初始事件、记 inheritedEventCount、
    // header 带 parentSession/agentPreset（家族树可见）。
    const session = createFakeSession({
      id,
      cwd,
      origin,
      clock,
      events: Array.isArray(seed) ? seed.map(event => ({ ...event })) : undefined,
      header: {
        ...(meta.parentSession !== undefined ? { parentSession: meta.parentSession } : {}),
        ...(meta.agentPreset !== undefined ? { agentPreset: meta.agentPreset } : {}),
      },
      inheritedEventCount: inheritedEventCount ?? 0,
    })
    session.onEvent = (current, event) => state.host.ctx.dispatch('session/event', current, event)
    const selection = {
      provider: agentOptions.provider ?? config.provider,
      model: agentOptions.model ?? config.model,
      reasoningEffort: agentOptions.reasoningEffort ?? config.reasoningEffort,
    }
    const agent = makeAgent({ session, host: state.host, selection })
    state.sessions.set(id, session)
    state.agents.set(id, agent)
    if (!state.snapshots.some(snapshot => snapshot.id === id)) {
      state.snapshots.push({ id, header: { ...session.header } })
    }
    return agent
  }

  const ctx = {
    commands: {
      async execute(agent, line, attachments, signal) {
        state.executeCalls.push({ agent, line, attachments, signal })
        if (line.startsWith('/goal')) {
          if (state.goalError !== null) throw state.goalError
          if (state.goalResult === undefined) return undefined
          return { commandId: 'cmd-goal', result: state.goalResult }
        }
        if (line === '/compact') {
          const mode = state.compactMode
          agent.session.append('compaction/start', { compactionId: 'comp-1', turn: null }, { time: clock.now() })
          if (mode === 'hang') {
            return new Promise(resolve => {
              const onAbort = () => {
                signal?.removeEventListener('abort', onAbort)
                agent.session.append('compaction/end', {
                  compactionId: 'comp-1', turn: null, error: 'cancelled',
                }, { time: clock.now() })
                resolve({ commandId: 'cmd-compact', result: { kind: 'error', text: 'Compaction cancelled.' } })
              }
              signal?.addEventListener('abort', onAbort, { once: true })
            })
          }
          if (mode === 'no-end') {
            return { commandId: 'cmd-compact', result: { kind: 'success', text: '' } }
          }
          agent.session.append('compaction/summary', {
            compactionId: 'comp-1',
            summary: [{ type: 'text', text: 'summary' }],
            shadowedRange: { start: 0, end: 0 },
          }, { time: clock.now() })
          agent.session.append('compaction/end', { compactionId: 'comp-1', turn: null }, { time: clock.now() })
          return { commandId: 'cmd-compact', result: { kind: 'success', text: state.compactText } }
        }
        return undefined
      },
    },
    skills: {
      async list() {
        if (state.skillListError !== null) throw state.skillListError
        return state.skills.map(skill => ({ ...skill }))
      },
    },
    agents: {
      async create(args) {
        if (state.createError !== null) throw state.createError
        const id = args.sessionId ?? `session-${state.agents.size + 1}`
        const cwd = args.meta?.cwd ?? dirs.startCwd
        const agent = createAgent({
          id,
          cwd,
          agentOptions: args.agentOptions,
          meta: args.meta ?? {},
          seed: args.seed,
          inheritedEventCount: args.inheritedEventCount,
        })
        if (typeof args.setup === 'function') {
          state.setupCalls.push(id)
          await args.setup({}, agent)
        }
        let disposed = false
        return {
          agent,
          async dispose() {
            if (disposed) return
            disposed = true
            state.disposeCalls.push(id)
            state.agents.delete(id)
          },
        }
      },
      async resume(args) {
        if (state.resumeError !== null) throw state.resumeError
        const id = args.resumeSessionId
        const snapshot = state.snapshots.find(item => item.id === id)
        const cwd = snapshot?.header?.cwd ?? dirs.startCwd
        const agent = createAgent({ id, cwd, agentOptions: args.agentOptions })
        let disposed = false
        return {
          agent,
          async dispose() {
            if (disposed) return
            disposed = true
            state.disposeCalls.push(id)
            state.agents.delete(id)
          },
        }
      },
      get(id) { return state.agents.get(id) ?? null },
      // 与真实 DSH 投影同形：turn/start 置 openTurnStartSeq = seq、turn/end 置 null；
      // lastTurn = 最近 turn/start 的 turn。presets/index.ts 的 sessionStarted 与 /pending 门禁都读它。
      turnBoundaryOf(session) {
        let openTurnStartSeq = null
        let lastTurn = 0
        for (const event of session?.events ?? []) {
          if (event.type === 'turn/start') {
            openTurnStartSeq = event.seq
            lastTurn = event.data?.turn ?? lastTurn
          } else if (event.type === 'turn/end') {
            openTurnStartSeq = null
          }
        }
        return { openTurnStartSeq, lastTurn }
      },
    },
    sessionPersistence: {
      async list() {
        if (state.listError !== null) throw state.listError
        return state.snapshots.map(snapshot => ({
          id: snapshot.id,
          header: { ...snapshot.header },
        }))
      },
      async stat(id) {
        const snapshot = state.snapshots.find(item => item.id === id)
        return snapshot === undefined ? undefined : { id, header: { ...snapshot.header } }
      },
      async open(id, access = 'read') {
        state.openCalls.push(id)
        if (state.openError !== null) throw state.openError
        if (!state.snapshots.some(item => item.id === id) && !state.sessions.has(id)) {
          const error = new Error(`session not found: ${id}`)
          error.name = 'SessionPersistenceNotFoundError'
          throw error
        }
        const session = state.sessions.get(id)
        if (session !== undefined && access === 'read') {
          return {
            header: { ...session.header },
            inheritedEventCount: session.inheritedEventCount ?? 0,
            async read() { return { events: session.events.map(event => ({ ...event })) } },
            close: async () => {},
          }
        }
        return { close: async () => {} }
      },
    },
    permissionPresets: {
      names: ['read-only', 'workspace-write', 'danger-full-access'],
      defaultPreset: 'workspace-write',
      current(session) {
        return state.permissionValues.get(session?.header?.id) ?? state.currentPreset
      },
      set(session, name) {
        state.permissionValues.set(session?.header?.id, name)
        state.currentPreset = name
      },
      resolve(name) {
        if (!['read-only', 'workspace-write', 'danger-full-access'].includes(name)) {
          throw new Error(`unknown permission: ${name}`)
        }
        return name
      },
    },
    workingDirectory: {
      get(session) { return session?.header?.cwd ?? dirs.startCwd },
    },
    llm: {
      async resolveModelInfo(provider, model) {
        if (state.modelInfoError !== null) throw state.modelInfoError
        if (!provider || !model) throw new Error('invalid route')
        return { provider, model }
      },
      async resolveCallConfig(options) {
        if (state.callConfigError !== null) throw state.callConfigError
        return options
      },
    },
    agentDefaultModel: {
      currentSelection() {
        return { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort }
      },
    },
    sessionProjections: projection === undefined ? ctxProjectionStub() : {
      snapshot: () => projection,
    },
    tokenMeter: tokenMeter === undefined ? ctxTokenMeterStub() : {
      contextPressure: () => tokenMeter,
    },
  }

  function ctxProjectionStub() {
    return { snapshot: () => ({ values: {} }) }
  }
  function ctxTokenMeterStub() {
    return { contextPressure: () => undefined }
  }

  return {
    ctx,
    state,
    attach,
    addSession,
    createAgent,
    state,
    get snapshots() { return state.snapshots },
    set snapshots(value) { state.snapshots = value },
    get executeCalls() { return state.executeCalls },
    get disposeCalls() { return state.disposeCalls },
    get setupCalls() { return state.setupCalls },
  }
}
