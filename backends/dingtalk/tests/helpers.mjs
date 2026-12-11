// Shared offline test helpers. No network, no DingTalk SDK, no global core port.

import { createRuntime } from '../src/runtime.mjs'

export const ROBOT_TOPIC = '/v1.0/im/bot/messages/get'
export const SESSION_WEBHOOK = 'https://oapi.dingtalk.com/robot/send?session=ticket-1'

export function silentLogger() {
  const entries = []
  const logger = {
    entries,
    info(message) { entries.push(['info', message]) },
    warn(message) { entries.push(['warn', message]) },
    error(message) { entries.push(['error', message]) },
    debug(message) { entries.push(['debug', message]) },
  }
  return logger
}

export function throwingLogger() {
  const boom = () => { throw new Error('logger failed') }
  return { info: boom, warn: boom, error: boom, debug: boom }
}

export function entriesFor(logger, level) {
  return logger.entries.filter(([entryLevel]) => entryLevel === level).map(([, message]) => message)
}

export function createClock(start = 1_000_000) {
  let current = start
  return {
    now: () => current,
    advance(ms) { current += ms },
    set(value) { current = value },
  }
}

export function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export async function waitFor(check, {
  timeoutMs = 2000,
  intervalMs = 5,
  label = 'condition',
} = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(intervalMs)
  }
}

/** Leave one resolve() handle plus one reject() handle to the caller. */
export function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

export function createUnhandledGuard() {
  const errors = []
  const listener = (reason) => { errors.push(reason) }
  process.on('unhandledRejection', listener)
  return {
    errors,
    stop() { process.off('unhandledRejection', listener) },
  }
}

export function createFakeStreamClient({ connectImpl, ackThrows = false } = {}) {
  const client = {
    connected: false,
    registered: false,
    socket: null,
    events: [],
    acks: [],
    connectCalls: 0,
    disconnectCalls: 0,
    listeners: new Map(),

    registerCallbackListener(topic, callback) {
      this.events.push('register')
      this.listeners.set(topic, callback)
      return this
    },

    connect() {
      this.connectCalls += 1
      this.events.push('connect')
      if (connectImpl) return connectImpl(this)
      this.open()
      return Promise.resolve()
    },

    disconnect() {
      this.disconnectCalls += 1
      this.events.push('disconnect')
      this.connected = false
      if (this.socket) this.socket.readyState = 3
      return Promise.resolve()
    },

    socketCallBackResponse(messageId, result) {
      if (ackThrows) throw new Error('ack failed')
      this.acks.push({ messageId, result })
      this.events.push('ack')
    },

    open() {
      this.connected = true
      this.registered = true
      this.socket = { readyState: 1 }
      this.events.push('open')
    },

    close() {
      this.connected = false
      if (this.socket) this.socket.readyState = 3
      this.events.push('close')
    },

    /** Simulate the SDK SYSTEM disconnect: connected=false, socket still OPEN. */
    systemDisconnect() {
      this.connected = false
      this.events.push('system-disconnect')
    },

    emit(data, { messageId = 'stream-msg-1', topic = ROBOT_TOPIC } = {}) {
      const listener = this.listeners.get(topic)
      if (!listener) throw new Error('no callback listener registered')
      listener({ headers: { messageId, topic }, data })
    },
  }
  return client
}

export function createFakeStreamFactory(client, { topic = ROBOT_TOPIC } = {}) {
  const calls = []
  async function factory(options) {
    calls.push(options)
    return { client, topic }
  }
  factory.calls = calls
  return factory
}

export function createFakeApi({ sendImpl } = {}) {
  const calls = []
  return {
    calls,
    async sendText(options) {
      calls.push(options)
      if (sendImpl) return sendImpl(options, calls.length)
      return true
    },
  }
}

export function createRuntimeFixture({
  connectImpl,
  sendInput,
  api = createFakeApi(),
  logger = silentLogger(),
  allowedUsers = [],
  sendTimeoutMs = 100,
  connectTimeoutMs = 100,
  retryDelaysMs = [1],
  recoveryPollMs = 5,
  pollMs = 1,
  stopWaitMs = 50,
  now = () => Date.now(),
  ackThrows = false,
  replyTimeoutMs,
} = {}) {
  const client = createFakeStreamClient({ connectImpl, ackThrows })
  const factory = createFakeStreamFactory(client)
  const inputs = []
  const runtime = createRuntime({
    config: {
      clientId: 'client-id',
      clientSecret: 'client-secret',
      allowedUsers,
      sendTimeoutMs,
      connectTimeoutMs,
    },
    logger,
    sendInput: (text) => {
      inputs.push(text)
      if (sendInput) return sendInput(text)
      return undefined
    },
    api,
    streamFactory: factory,
    retryDelaysMs,
    recoveryPollMs,
    pollMs,
    stopWaitMs,
    now,
    replyTimeoutMs,
  })
  return { runtime, client, factory, api, logger, inputs }
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function emptyResponse(status = 200) {
  return new Response('', { status })
}

export function textResponse(text, status = 200) {
  return new Response(text, { status })
}

/**
 * Route token and sessionWebhook requests to fake responses. `tokenImpl` /
 * `webhookImpl` receive ({ url, options, body }) and the full call list.
 */
export function createFetchRouter({
  tokenBody = { accessToken: 'token-1', expireIn: 7200 },
  tokenStatus = 200,
  webhookBody = { errcode: 0 },
  webhookStatus = 200,
  tokenImpl,
  webhookImpl,
} = {}) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(String(url))
    let body = null
    try {
      body = options.body ? JSON.parse(options.body) : null
    } catch {
      body = null
    }
    const call = { url: parsed, href: String(url), options, body }
    calls.push(call)
    if (parsed.pathname.endsWith('/oauth2/accessToken')) {
      if (tokenImpl) return tokenImpl(call, calls)
      return jsonResponse(tokenBody, tokenStatus)
    }
    if (webhookImpl) return webhookImpl(call, calls)
    return jsonResponse(webhookBody, webhookStatus)
  }
  return { fetchImpl, calls }
}
