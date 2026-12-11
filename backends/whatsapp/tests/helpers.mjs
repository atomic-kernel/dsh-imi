// Shared WhatsApp backend test helpers. All tests inject fake sessions,
// sockets, auth state and timers; nothing here touches the network, Baileys or
// the process-wide core input port.

import { createRuntime } from '../src/runtime.mjs'

export const AUTH_DIR = '/tmp/dsh-imi-whatsapp-test-auth'
export const USER = Object.freeze({
  id: '1234567890:7@s.whatsapp.net',
  lid: '987654321098765@lid',
  phoneNumber: '1234567890',
})
export const ACCOUNT = Object.freeze({
  jids: Object.freeze(['1234567890@s.whatsapp.net', '987654321098765@lid']),
  userParts: Object.freeze(['1234567890', '987654321098765']),
})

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
    authDir: AUTH_DIR,
    accessMode: 'self-only',
    allowedUsers: [],
    sendTimeoutMs: 100,
    ...overrides,
  }
}

export function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

export function waitFor(check, { timeout = 1_000, interval = 2 } = {}) {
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

export function createFakeScheduler() {
  let nextId = 1
  const timers = []
  const scheduler = {
    timers,
    setTimeout(fn, ms) {
      const timer = {
        id: nextId,
        fn,
        ms,
        cleared: false,
        unref() { return this },
      }
      nextId += 1
      timers.push(timer)
      return timer
    },
    clearTimeout(timer) {
      if (!timer) return
      timer.cleared = true
      const index = timers.indexOf(timer)
      if (index !== -1) timers.splice(index, 1)
    },
    find(predicate) {
      return timers.find(predicate)
    },
    run(timer) {
      if (!timer || timer.cleared) return
      scheduler.clearTimeout(timer)
      timer.fn()
    },
    runAll() {
      for (const timer of [...timers]) scheduler.run(timer)
    },
    pending() {
      return timers.filter((timer) => !timer.cleared)
    },
  }
  return scheduler
}

export function createFakeSessionFactory({
  startError,
  onStart,
  sendImpl,
  closeImpl,
  closeDeferred,
} = {}) {
  const sessions = []
  const factory = (options) => {
    let pendingClose = null
    let pendingCloseResolver = null
    const session = {
      options,
      startCalls: 0,
      closeCalls: 0,
      sent: [],
      closed: false,
      async start() {
        session.startCalls += 1
        if (onStart) await onStart(session, sessions.length - 1, options)
        if (startError) {
          const error = typeof startError === 'function'
            ? startError(session, sessions.length - 1, options)
            : startError
          if (error) throw error
        }
      },
      async sendText(jid, text, sendOptions) {
        session.sent.push({ jid, text, messageId: sendOptions?.messageId })
        if (sendImpl) return sendImpl(session, { jid, text, sendOptions })
        return { key: { id: sendOptions?.messageId } }
      },
      async close() {
        session.closeCalls += 1
        session.closed = true
        if (closeImpl) {
          const result = await closeImpl(session)
          return result
        }
        if (pendingClose) return pendingClose
        return undefined
      },
      open(user = USER) {
        options.onOpen?.(user)
      },
      emitClose(info) {
        options.onClose?.(info)
      },
      emitMessage(raw) {
        options.onMessage?.(raw)
      },
      resolveClose() {
        const resolve = pendingCloseResolver
        pendingClose = null
        pendingCloseResolver = null
        resolve?.()
      },
    }
    if (closeDeferred) {
      pendingClose = new Promise((resolve) => {
        pendingCloseResolver = resolve
      })
    }
    sessions.push(session)
    return session
  }
  return { factory, sessions }
}

export function makeRuntimeFixture({
  config,
  fakeFactory = createFakeSessionFactory(),
  logger = silentLogger(),
  sendInput,
  scheduler = createFakeScheduler(),
  runtimeOptions = {},
  now = () => Date.now(),
} = {}) {
  const core = []
  const runtime = createRuntime({
    config: baseConfig(config),
    logger,
    sendInput: sendInput ?? ((text) => core.push(text)),
    createSession: fakeFactory.factory,
    now,
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
    reconnectBaseMs: runtimeOptions.reconnectBaseMs ?? 1,
    reconnectMaxMs: runtimeOptions.reconnectMaxMs ?? 2,
    stopWaitMs: runtimeOptions.stopWaitMs ?? 50,
    ...runtimeOptions,
  })
  return { runtime, sessions: fakeFactory.sessions, core, logger, scheduler, fakeFactory }
}

export async function startRuntimeFixture(options = {}) {
  const fixture = makeRuntimeFixture(options)
  await fixture.runtime.start()
  const session = fixture.sessions[0]
  session.open()
  await tick()
  return { ...fixture, session }
}

export function rawMessage({
  remoteJid = '1234567890@s.whatsapp.net',
  remoteJidAlt,
  fromMe = false,
  id = 'MSG-1',
  participant,
  participantAlt,
  message = { conversation: 'hello' },
  messageStubType,
  pushName = 'Tester',
} = {}) {
  return {
    key: {
      remoteJid,
      ...(remoteJidAlt ? { remoteJidAlt } : {}),
      fromMe,
      id,
      ...(participant ? { participant } : {}),
      ...(participantAlt ? { participantAlt } : {}),
    },
    ...(messageStubType === undefined ? {} : { messageStubType }),
    message,
    pushName,
    messageTimestamp: 1,
  }
}

export function selfMessage(text = 'hi', extra = {}) {
  return rawMessage({
    remoteJid: '1234567890@s.whatsapp.net',
    fromMe: true,
    message: { conversation: text },
    ...extra,
  })
}

export function dmMessage(text = 'hi', extra = {}) {
  return rawMessage({
    remoteJid: '5550001111@s.whatsapp.net',
    message: { conversation: text },
    ...extra,
  })
}

export function groupMessage(text = 'hi', {
  mentioned = true,
  mentionJid = '1234567890@s.whatsapp.net',
  participant = '5550001111@s.whatsapp.net',
  extraMessage = {},
  ...extra
} = {}) {
  return rawMessage({
    remoteJid: '120363000000000000@g.us',
    participant,
    message: {
      extendedTextMessage: {
        text,
        contextInfo: {
          ...(mentioned ? { mentionedJid: [mentionJid] } : {}),
        },
      },
      ...extraMessage,
    },
    ...extra,
  })
}

export function quoteMessage({
  text = 'answer',
  quoted = 'quoted line',
  remoteJid = '1234567890@s.whatsapp.net',
  fromMe = true,
  ...extra
} = {}) {
  return rawMessage({
    remoteJid,
    fromMe,
    message: {
      extendedTextMessage: {
        text,
        contextInfo: { quotedMessage: { conversation: quoted } },
      },
    },
    ...extra,
  })
}

export function createFakeEventEmitter() {
  const listeners = new Map()
  return {
    listeners,
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(handler)
    },
    off(event, handler) {
      listeners.get(event)?.delete(handler)
    },
    removeListener(event, handler) {
      listeners.get(event)?.delete(handler)
    },
    removeAllListeners(event) {
      if (event === undefined) listeners.clear()
      else listeners.delete(event)
    },
    emit(event, payload) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(payload)
    },
  }
}

export function createFakeSocket({ user = USER } = {}) {
  const ev = createFakeEventEmitter()
  const state = {
    sent: [],
    ended: 0,
    logoutCalls: 0,
  }
  const socket = {
    ev,
    user,
    async sendMessage(jid, content, options) {
      state.sent.push({ jid, content, options })
      return { key: { id: options?.messageId ?? 'SERVER-ID' } }
    },
    async end() {
      state.ended += 1
    },
    async logout() {
      state.logoutCalls += 1
    },
  }
  return { socket, ev, state }
}

export function createFakeAuthState({ creds = { me: USER } } = {}) {
  const state = {
    creds,
    keys: {
      writes: 0,
      async set() { this.writes += 1 },
    },
  }
  let saveCredsCalls = 0
  return {
    state,
    get saveCredsCalls() { return saveCredsCalls },
    async saveCreds() { saveCredsCalls += 1 },
  }
}

export function fakeSdk({
  socket,
  authState,
  makeSocketError,
  authStateError,
} = {}) {
  const sdk = {
    Browsers: { macOS: (name) => ['Mac', name] },
    async useMultiFileAuthState() {
      if (authStateError) throw authStateError
      return authState
    },
    default(options) {
      if (makeSocketError) throw makeSocketError
      sdk.lastOptions = options
      return socket
    },
  }
  return sdk
}
