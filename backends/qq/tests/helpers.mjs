// Shared QQ backend test helpers. All tests inject a fake bot and never touch
// the network. Do not bind the process-wide core input port here.

import { createRuntime } from '../src/runtime.mjs'

export function silentLogger() {
  const entries = []
  const push = (level) => (...args) => entries.push({ level, args })
  return {
    entries,
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
  }
}

export function baseConfig(overrides = {}) {
  return {
    appId: 'app-1',
    appSecret: 'test-secret',
    appIdEnv: 'DSH_IMI_QQ_APP_ID',
    appSecretEnv: 'DSH_IMI_QQ_APP_SECRET',
    allowedUsers: [],
    outboundQuote: 'none',
    connectTimeoutMs: 20,
    sendTimeoutMs: 50,
    ...overrides,
  }
}

export function createFakeBot({ onStart, onSend, onStop, autoReady = true, readyData } = {}) {
  const handlers = new Map()
  const state = {
    options: null,
    started: false,
    startCalls: 0,
    stopped: false,
    aborted: false,
    signal: null,
    sends: [],
  }

  const bot = {
    on(event, handler) {
      handlers.set(event, handler)
      return bot
    },
    off(event, handler) {
      if (handlers.get(event) === handler) handlers.delete(event)
      return bot
    },
    start(signal) {
      state.started = true
      state.startCalls += 1
      state.signal = signal
      signal?.addEventListener?.('abort', () => {
        state.aborted = true
      })
      if (autoReady) {
        queueMicrotask(() => {
          handlers.get('ready')?.(readyData ?? { user: { id: 'bot-1' } })
        })
      }
      if (onStart) return onStart(signal, state, handlers)
      return new Promise(() => {}) // real SDK start() resolves only on stop
    },
    stop() {
      state.stopped = true
      if (onStop) return onStop(state)
      return undefined
    },
    sendText(target, content) {
      state.sends.push({ target: { ...target }, content })
      if (onSend) return onSend(target, content, state)
      return Promise.resolve({ id: `sent-${state.sends.length}` })
    },
  }

  return {
    bot,
    handlers,
    state,
    factory(options) {
      state.options = options
      return bot
    },
  }
}

export function emit(fake, event, ...args) {
  const handler = fake.handlers.get(event)
  if (!handler) throw new Error(`fake bot has no handler for ${event}`)
  return handler(...args)
}

export function emitMessage(fake, message) {
  return emit(fake, 'message', {}, message)
}

export async function startRuntime(t, options = {}) {
  const core = []
  const logger = options.logger ?? silentLogger()
  const fake = createFakeBot({
    onSend: options.onSend,
    onStart: options.onStart,
    onStop: options.onStop,
    autoReady: options.autoReady,
    readyData: options.readyData,
  })
  const runtime = createRuntime({
    config: baseConfig(options.config),
    logger,
    sendInput: options.sendInput ?? ((text) => core.push(text)),
    createBot: fake.factory,
    now: options.now,
    replyTimeoutMs: options.replyTimeoutMs,
  })
  await runtime.start()
  t.after(() => runtime.stop())
  return { runtime, fake, core, logger }
}

export function c2c(message = {}) {
  return {
    kind: 'c2c',
    rawEventType: 'C2C_MESSAGE_CREATE',
    senderId: 'user-1',
    author: { id: 'user-1' },
    content: 'hello',
    messageId: 'm-1',
    timestamp: '2026-01-01T00:00:00Z',
    ...message,
  }
}

export function group(message = {}) {
  return {
    kind: 'group',
    rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    senderId: 'user-1',
    author: { id: 'user-1' },
    groupOpenid: 'group-1',
    content: '<@!bot-1> hi',
    messageId: 'gm-1',
    mentions: [{ id: 'bot-1', is_you: true }],
    timestamp: '2026-01-01T00:00:00Z',
    ...message,
  }
}

export function waitFor(check, timeout = 500, interval = 5) {
  const started = Date.now()
  return (async () => {
    for (;;) {
      const value = await check()
      if (value) return value
      if (Date.now() - started > timeout) throw new Error('waitFor timeout')
      await new Promise((resolve) => setTimeout(resolve, interval))
    }
  })()
}
