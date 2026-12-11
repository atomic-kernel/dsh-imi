// Shared Slack backend test helpers. All tests inject fake api/WebSocket/clock
// and never touch the network or the process-wide core input port.

import { createRuntime } from '../src/runtime.mjs'

export const BOT_TOKEN = 'xoxb-1234567890abcdef'
export const APP_TOKEN = 'xapp-1234567890abcdef'
export const BOT_ENV = 'DSH_IMI_SLACK_TEST_BOT_TOKEN'
export const APP_ENV = 'DSH_IMI_SLACK_TEST_APP_TOKEN'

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
    botToken: BOT_TOKEN,
    appToken: APP_TOKEN,
    botTokenEnv: BOT_ENV,
    appTokenEnv: APP_ENV,
    allowedUsers: [],
    sendTimeoutMs: 5_000,
    connectTimeoutMs: 1_000,
    apiBaseUrl: 'https://slack.com/api/',
    ...overrides,
  }
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

export const tick = () => new Promise((resolve) => setImmediate(resolve))

export async function waitFor(predicate, { tries = 100 } = {}) {
  for (let index = 0; index < tries; index += 1) {
    if (predicate()) return true
    await tick()
  }
  return predicate()
}

export function createClock(start = 1_000) {
  let current = start
  const sleeps = []
  return {
    sleeps,
    now: () => current,
    sleep: async (ms) => {
      sleeps.push(ms)
      current += ms
    },
    advance: (ms) => {
      current += ms
    },
  }
}

export function createFakeTimers() {
  let nextId = 1
  const timers = new Map()
  return {
    setTimer(fn, ms) {
      const id = nextId
      nextId += 1
      timers.set(id, { fn, ms })
      return id
    },
    clearTimer(id) {
      timers.delete(id)
    },
    fire(id) {
      const timer = timers.get(id)
      if (!timer) return false
      timers.delete(id)
      timer.fn()
      return true
    },
    fireByMs(ms) {
      for (const [id, timer] of timers) {
        if (timer.ms !== ms) continue
        timers.delete(id)
        timer.fn()
        return true
      }
      return false
    },
    fireAll() {
      const pending = [...timers.values()]
      timers.clear()
      for (const timer of pending) timer.fn()
      return pending.length
    },
    pending() {
      return [...timers.values()]
    },
    size() {
      return timers.size
    },
  }
}

export function createFakeApi({
  identity = {
    team_id: 'T123',
    user_id: 'UBOT',
    bot_id: 'B123',
    user: 'dsh_slack_bot',
    oauthScopes: ['app_mentions:read', 'chat:write', 'im:history'],
  },
  openUrl = 'wss://example.invalid/link/?ticket=secret',
  authImpl,
  openImpl,
  postImpl,
} = {}) {
  const calls = { auth: [], open: [], post: [] }
  return {
    calls,
    api: {
      async authTest(options = {}) {
        calls.auth.push(options)
        if (authImpl) return authImpl(options, calls.auth.length)
        return { ...identity }
      },

      async openConnection(options = {}) {
        calls.open.push(options)
        if (openImpl) return openImpl(options, calls.open.length)
        return openUrl
      },

      async postMessage(options = {}) {
        calls.post.push(options)
        if (postImpl) return postImpl(options, calls.post.length)
        return { ok: true }
      },
    },
  }
}

export function createFakeWebSocketFactory() {
  const sockets = []

  function factory(url) {
    const listeners = new Map()
    const socket = {
      url,
      readyState: 0,
      sent: [],
      closeCalls: [],
      addEventListener(type, listener) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(listener)
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener)
      },
      send(raw) {
        if (socket.readyState !== 1) throw new Error('fake socket is not open')
        socket.sent.push(raw)
      },
      close(code = 1000, reason = '') {
        if (socket.readyState === 3) return
        socket.readyState = 3
        socket.closeCalls.push({ code, reason })
        socket.emit('close', { code, reason })
      },
      emit(type, event) {
        for (const listener of [...(listeners.get(type) ?? [])]) {
          listener(event)
        }
      },
      emitMessage(packet) {
        socket.emit('message', {
          data: typeof packet === 'string' ? packet : JSON.stringify(packet),
        })
      },
      open() {
        socket.readyState = 1
      },
      serverClose(code = 1006, reason = '') {
        socket.readyState = 3
        socket.emit('close', { code, reason })
      },
    }
    sockets.push(socket)
    return socket
  }

  factory.sockets = sockets
  factory.last = () => sockets[sockets.length - 1]
  return factory
}

export function helloPacket(appId = 'A123') {
  return {
    type: 'hello',
    connection_info: { app_id: appId },
    num_connections: 1,
  }
}

export function eventEnvelope({
  eventId = 'Ev123',
  envelopeId,
  event = {},
} = {}) {
  return {
    envelope_id: envelopeId ?? `Env-${eventId}`,
    type: 'events_api',
    accepts_response_payload: false,
    payload: {
      type: 'event_callback',
      event_id: eventId,
      event: {
        type: 'message',
        channel: 'D123',
        user: 'U123',
        ts: '100.001',
        text: 'hi',
        channel_type: 'im',
        ...event,
      },
    },
  }
}

export function ackEnvelopes(socket) {
  return socket.sent.map((raw) => JSON.parse(raw))
}

export async function startReadyRuntime({
  config = {},
  fakeApi = createFakeApi(),
  factory = createFakeWebSocketFactory(),
  logger = silentLogger(),
  clock = createClock(),
  timers = createFakeTimers(),
  sendInputCalls = [],
  sendInput: providedSendInput,
  replyTimeoutMs,
} = {}) {
  const sendInput = providedSendInput ?? ((text) => {
    sendInputCalls.push(text)
  })
  const runtime = createRuntime({
    config: baseConfig(config),
    logger,
    sendInput,
    api: fakeApi.api,
    createWebSocket: factory,
    now: clock.now,
    sleep: clock.sleep,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...(replyTimeoutMs === undefined ? {} : { replyTimeoutMs }),
  })

  await runtime.start()
  const hasSocket = await waitFor(() => factory.sockets.length > 0)
  if (!hasSocket) throw new Error('fake socket was not created')

  const socket = factory.last()
  socket.open()
  socket.emitMessage(helloPacket())
  await tick()

  return {
    runtime,
    socket,
    api: fakeApi.api,
    calls: fakeApi.calls,
    logger,
    clock,
    timers,
    factory,
    callsToCore: sendInputCalls,
  }
}
