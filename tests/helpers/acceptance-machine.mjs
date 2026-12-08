// L1 acceptance harness: real output machine + real presentation pure
// functions + fake context/agent/session/backend + virtual clock.
// Only the frozen Core API and DSH events are used; inspect() is debug-only.

import { createMachine } from '../../src/output/machine.mjs'
import { render } from '../../src/output/render.mjs'
import { footer, formatCtx } from '../../src/output/footer.mjs'
import {
  expandAssistantStream, isTokenDelta, firstRecordTime, firstTokenTime,
} from '../../src/output/stream.mjs'
import { computeTtft, computeTps, computeThinkingMs } from '../../src/output/metrics.mjs'
import { createClock, settleMicrotasks } from './acceptance-clock.mjs'
import { createFakeBackend } from './acceptance-backend.mjs'
import { createFakeCtx, createFakeAgent, createFakeSession } from './acceptance-context.mjs'

export function defaultPrefs() {
  return {
    showTools: { pattern: /.*/, maxArgLines: 1 },
    showToolsResult: { pattern: /.*/, maxResultLines: 20 },
    showThinking: { enabled: true, maxLines: 20 },
    showCompact: false,
    showSubagentResult: true,
    argsLineWidth: 150,
    toolResultsLineWidth: 500,
    textResultsLineWidth: 10000,
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
    markdown: false,
  }
}

export const STREAM = Object.freeze({
  expandAssistantStream,
  isTokenDelta,
  firstRecordTime,
  firstTokenTime,
})

export const METRICS = Object.freeze({ computeTtft, computeTps, computeThinkingMs })

/**
 * @param {{
 *   clock?: object,
 *   backend?: object,
 *   toolSettleDelayMs?: number,
 *   outputIntervalSec?: number,
 *   prefs?: object,
 *   projection?: object|Function,
 *   tokenMeter?: object|Function,
 *   agentStatus?: 'idle'|'running',
 *   attach?: boolean,
 *   session?: object,
 * }} options
 */
export function createMachineHarness(options = {}) {
  const clock = options.clock ?? createClock()
  const warnings = []
  const logger = {
    warn: (...args) => warnings.push(args.map(value => String(value)).join(' ')),
    info: () => {},
    debug: () => {},
  }
  const backend = options.backend ?? createFakeBackend({ clock })
  const ctx = createFakeCtx({
    projection: options.projection,
    tokenMeter: options.tokenMeter,
    logger,
  })
  const session = options.session ?? createFakeSession({ clock })
  const agent = createFakeAgent({ session, status: options.agentStatus ?? 'idle' })
  const prefs = options.prefs ?? defaultPrefs()

  const machine = createMachine({
    logger,
    config: {
      toolSettleDelayMs: options.toolSettleDelayMs ?? 500,
      outputIntervalSec: options.outputIntervalSec ?? 0,
    },
    prefsSnapshot: () => prefs,
    send: text => backend.send(text),
    clock,
    render,
    footer,
    stream: STREAM,
    metrics: METRICS,
  })

  machine.wire(ctx)
  session.onEvent = (current, event) => ctx.dispatch('session/event', current, event)
  if (options.attach !== false) machine.attachMainAgent(agent)

  const emit = (event) => {
    if (!event || typeof event.type !== 'string') throw new Error('emit: invalid event')
    return session.append(event.type, event.data, { time: event.time })
  }

  const harness = {
    machine,
    ctx,
    session,
    agent,
    backend,
    clock,
    prefs,
    warnings,
    emit,
    append: (type, data, time) => session.append(type, data, { time }),
    status(next) {
      if (agent.status === next) return
      agent.status = next
      ctx.dispatch('agent/status', { agent, status: next })
    },
    claimed(id, turn = 1) {
      ctx.dispatch('agent/inbox/claimed', { agent, message: { id }, turn })
    },
    discarded(id) {
      ctx.dispatch('agent/inbox/discarded', { agent, message: { id } })
    },
    disposed() {
      ctx.dispatch('agent/disposed', { agent })
    },
    agentError(turn = 1, step = 1, error = new Error('boom')) {
      ctx.dispatch('agent/error', { agent, turn, step, error })
    },
    async settle() {
      await settleMicrotasks(24)
    },
    async advance(ms) {
      clock.advance(ms)
      await harness.settle()
      if (clock.errors.length > 0) throw clock.errors[0]
    },
    texts: () => backend.texts(),
    sendCalls: () => backend.calls,
    inspect: () => machine.inspect(),
    assertNoHandlerErrors() {
      if (ctx.errors.length > 0) throw ctx.errors[0].error
    },
  }
  return harness
}
