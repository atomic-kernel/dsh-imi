import { EventEmitter } from 'node:events'

import { createRuntime } from '../src/runtime.mjs'

export function silentLogger() {
  const entries = []
  const make = (level) => (...args) => entries.push({ level, args })
  return {
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
    entries,
  }
}

export class FakeClient extends EventEmitter {
  constructor({ autoAuthenticate = false } = {}) {
    super()
    this.autoAuthenticate = autoAuthenticate
    this.sent = []
    this.connectCalls = 0
    this.disconnectCalls = 0
    this.removed = false
    this.pending = []
    this.sendHandler = null
  }

  connect() {
    this.connectCalls += 1
    if (this.autoAuthenticate) {
      queueMicrotask(() => this.emit('authenticated'))
    }
    return this
  }

  disconnect() {
    this.disconnectCalls += 1
    for (const pending of this.pending.splice(0)) {
      pending.reject?.(new Error('disconnected'))
    }
  }

  removeAllListeners(...args) {
    this.removed = true
    return super.removeAllListeners(...args)
  }

  sendMessage(chatId, body) {
    this.sent.push({ chatId, body })
    if (this.sendHandler) {
      return this.sendHandler(chatId, body, this.sent.length - 1)
    }
    return Promise.resolve({ errcode: 0 })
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

export async function waitFor(predicate, { timeout = 1_000, interval = 5 } = {}) {
  const started = Date.now()
  for (;;) {
    if (predicate()) return
    if (Date.now() - started >= timeout) {
      throw new Error('waitFor: condition not met within timeout')
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

export function makeConfig(overrides = {}) {
  return {
    botId: 'bot-id',
    secret: 'test-secret',
    allowedUsers: [],
    sendTimeoutMs: 1_000,
    maxReconnectAttempts: 10,
    wsUrl: null,
    ...overrides,
  }
}

export function createFixture({
  client = new FakeClient(),
  config = {},
  logger = silentLogger(),
  sendInput,
  now,
  replyTimeoutMs,
} = {}) {
  const core = []
  const input = sendInput ?? ((text) => {
    core.push(text)
  })
  const runtime = createRuntime({
    config: makeConfig(config),
    logger,
    sendInput: input,
    createClient: async () => client,
    ...(now ? { now } : {}),
    ...(replyTimeoutMs ? { replyTimeoutMs } : {}),
  })
  return { runtime, client, logger, core, input }
}

export async function startReady(fixture) {
  await fixture.runtime.start()
  fixture.client.emit('authenticated')
  return fixture
}

export function singleFrame({
  msgid = 'm1',
  userid = 'u1',
  text = 'hello',
  body = {},
} = {}) {
  return {
    cmd: 'aibot_msg_callback',
    body: {
      msgid,
      chattype: 'single',
      from: { userid },
      msgtype: 'text',
      text: { content: text },
      ...body,
    },
  }
}

export function groupFrame({
  msgid = 'm1',
  userid = 'u1',
  chatid = 'g1',
  text = '@机器人 hello',
  body = {},
} = {}) {
  return {
    cmd: 'aibot_msg_callback',
    body: {
      msgid,
      chatid,
      chattype: 'group',
      from: { userid },
      msgtype: 'text',
      text: { content: text },
      ...body,
    },
  }
}
