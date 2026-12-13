// Shared Discord backend test helpers. All tests inject fake api/gateway/
// socket/scheduler/fetch and never touch the network or the process-wide core
// input port.

import { createRuntime } from '../src/runtime.mjs'

export const BOT = Object.freeze({
  id: '777000000000000001',
  username: 'dsh_test_bot',
})

export const CHANNEL = '123456789012345678'
export const USER = '223456789012345678'
export const OTHER_USER = '323456789012345678'
export const GUILD = '423456789012345678'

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

/**
 * The real DSH/Cordis `ctx.logger` shape: a callable function object with the
 * level methods attached (`typeof ctx.logger === 'function'`), not a plain
 * object. Calling it returns a named child logger with the same shape.
 */
export function callableLogger(name = 'dsh-imi') {
  const entries = []
  const make = (label) => {
    const push = (level) => (...args) => entries.push({ level, label, args })
    const logger = () => make(`${label}.child`)
    return Object.assign(logger, {
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
      debug: push('debug'),
    })
  }
  return Object.assign(make(name), { entries })
}

export function baseConfig(overrides = {}) {
  return {
    token: 'TESTTOKEN.abcdefghijklmnopqrstuvwxyz.0123456789',
    botTokenEnv: 'DSH_IMI_DISCORD_BOT_TOKEN',
    allowedUsers: [],
    outboundQuote: 'none',
    sendTimeoutMs: 200,
    connectTimeoutMs: 100,
    gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json',
    apiBaseUrl: 'https://discord.com/api/v10/',
    ...overrides,
  }
}

export function createClock(start = 0) {
  const clock = {
    value: start,
    sleeps: [],
    now() {
      return clock.value
    },
    async sleep(ms) {
      clock.sleeps.push(ms)
      clock.value += ms
    },
    advance(ms) {
      clock.value += ms
    },
  }
  return clock
}

export function createFakeScheduler() {
  let nextId = 0
  const timers = new Map()
  const scheduler = {
    delays: [],
    setTimeout(fn, ms) {
      nextId += 1
      scheduler.delays.push(ms)
      timers.set(nextId, { fn, ms })
      return nextId
    },
    clearTimeout(timer) {
      timers.delete(timer)
    },
    runNext() {
      const first = timers.entries().next()
      if (first.done) return false
      const [id, entry] = first.value
      timers.delete(id)
      entry.fn()
      return true
    },
    runLast() {
      const keys = [...timers.keys()]
      if (keys.length === 0) return false
      const id = keys.at(-1)
      const entry = timers.get(id)
      timers.delete(id)
      entry.fn()
      return true
    },
    runAll(limit = 100) {
      let count = 0
      while (scheduler.runNext()) {
        count += 1
        if (count > limit) throw new Error('FakeScheduler.runAll exceeded limit')
      }
      return count
    },
    clear() {
      timers.clear()
    },
    get size() {
      return timers.size
    },
  }
  return scheduler
}

export class FakeWebSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0 // CONNECTING
    this.sent = []
    this.listeners = new Map()
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type)
    if (!list) return
    this.listeners.set(type, list.filter((entry) => entry !== listener))
  }

  emit(type, event) {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  open() {
    this.readyState = 1 // OPEN
    this.emit('open', {})
  }

  send(data) {
    this.sent.push(JSON.parse(data))
  }

  message(packet) {
    this.emit('message', {
      data: typeof packet === 'string' ? packet : JSON.stringify(packet),
    })
  }

  messageRaw(raw) {
    this.emit('message', { data: raw })
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 3) return
    this.readyState = 3 // CLOSED
    this.closedWith = { code, reason }
    this.emit('close', { code, reason })
  }

  fail() {
    this.emit('error', { error: new Error('socket failed') })
  }

  lastSent() {
    return this.sent.at(-1)
  }
}

export function createFakeApi({ onCreateMessage, createError } = {}) {
  const state = {
    createCalls: [],
  }
  const api = {
    async createMessage(params) {
      const { signal: _signal, ...payload } = params
      state.createCalls.push(structuredClone(payload))
      if (onCreateMessage) return onCreateMessage(params, state)
      if (createError) throw createError
      return { id: `sent-${state.createCalls.length}`, channel_id: params.channelId }
    },
  }
  return { api, state }
}

export function createFakeGateway({ start } = {}) {
  const state = {
    startCalls: 0,
    stopCalls: 0,
  }
  let messageHandler = null
  let readyHandler = null
  const gateway = {
    async start() {
      state.startCalls += 1
      if (start) return start(state)
    },
    stop() {
      state.stopCalls += 1
    },
    setMessageHandler(handler) {
      messageHandler = handler
    },
    setReadyHandler(handler) {
      readyHandler = handler
    },
  }

  function emitMessage(message) {
    if (!messageHandler) throw new Error('emitMessage: no message handler')
    return messageHandler(message)
  }

  function emitReady(user) {
    if (!readyHandler) throw new Error('emitReady: no ready handler')
    return readyHandler(user)
  }

  return { gateway, state, emitMessage, emitReady }
}

export function makeRuntime({
  config,
  api,
  gateway,
  clock,
  scheduler,
  logger = silentLogger(),
  sendInput,
} = {}) {
  const core = []
  const fakeApi = api ?? createFakeApi()
  const fakeGateway = gateway ?? createFakeGateway()
  const runtime = createRuntime({
    config: baseConfig(config),
    logger,
    sendInput: sendInput ?? ((text) => core.push(text)),
    api: fakeApi.api ?? fakeApi,
    gateway: fakeGateway.gateway ?? fakeGateway,
    ...(clock ? { now: clock.now, sleep: clock.sleep } : {}),
    ...(scheduler ? {
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    } : {}),
  })
  return { runtime, api: fakeApi, gateway: fakeGateway, core, logger }
}

export async function startRuntime(runtime, user = BOT) {
  await runtime.start()
  runtime.handleReady({ id: user.id, username: user.username })
  return runtime
}

export function waitFor(check, { timeout = 1_000, interval = 2 } = {}) {
  const startedAt = Date.now()
  return (async () => {
    for (;;) {
      const value = await check()
      if (value) return value
      if (Date.now() - startedAt > timeout) throw new Error('waitFor timeout')
      await new Promise((resolve) => setTimeout(resolve, interval))
    }
  })()
}

export function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

export function dmMessage({
  id = '900000000000000001',
  channelId = CHANNEL,
  authorId = USER,
  content = 'hello',
  type = 0,
  ...extra
} = {}) {
  return {
    id,
    channel_id: channelId,
    author: { id: authorId, username: 'user', bot: false },
    content,
    type,
    ...extra,
  }
}

export function guildMessage({
  id = '900000000000000002',
  channelId = CHANNEL,
  guildId = GUILD,
  authorId = USER,
  content = `<@${BOT.id}> hello`,
  mentions = [{ id: BOT.id, username: BOT.username }],
  type = 0,
  ...extra
} = {}) {
  return {
    id,
    channel_id: channelId,
    guild_id: guildId,
    author: { id: authorId, username: 'user', bot: false },
    content,
    mentions,
    type,
    ...extra,
  }
}

export function replyMessage({
  referencedContent = 'quoted text',
  referencedChannelId = CHANNEL,
  ...overrides
} = {}) {
  const base = overrides.guild_id === undefined && overrides.guildId === undefined
    ? dmMessage(overrides)
    : guildMessage(overrides)
  base.type = 19
  base.message_reference = { message_id: '800000000000000001', channel_id: base.channel_id }
  base.referenced_message = {
    id: '800000000000000001',
    channel_id: referencedChannelId,
    content: referencedContent,
    author: { id: OTHER_USER },
  }
  return base
}

export function createFakeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const call = {
      url: String(url),
      method: options.method,
      headers: { ...(options.headers ?? {}) },
      body: options.body === undefined ? undefined : JSON.parse(options.body),
      redirect: options.redirect,
      signal: options.signal,
    }
    calls.push(call)
    return handler(call, calls.length)
  }
  return { fetchImpl, calls }
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  )
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return lower[String(name).toLowerCase()] ?? null
      },
    },
    async json() {
      return body
    },
  }
}
