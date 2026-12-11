// Shared Feishu backend test helpers. All tests inject a fake SDK and never
// touch the network. Do not bind the process-wide core input port here.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

export async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-feishu-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

export function baseConfig(overrides = {}) {
  return {
    appId: 'app-1',
    appSecret: 'test-secret',
    domain: 'feishu',
    allowedUsers: [],
    outboundQuote: 'none',
    stateFile: '/tmp/dsh-imi-feishu-test-state.json',
    connectTimeoutMs: 200,
    sendTimeoutMs: 500,
    sendIntervalMs: 0,
    ...overrides,
  }
}

export function createMemoryState(initial = []) {
  let current = [...initial]
  const saves = []
  return {
    saves,
    get current() {
      return [...current]
    },
    async load() {
      return [...current]
    },
    async save(ids) {
      current = Array.isArray(ids) ? [...ids] : []
      saves.push([...current])
    },
    async flush() {},
  }
}

/**
 * Fake official SDK. Every method records its arguments on `state`; callbacks
 * may return custom responses (or promises that throw/hang).
 */
export function createFakeSdk({
  botInfo,
  onRequest,
  onCreate,
  onReply,
  onGet,
  onStart,
  onClose,
  autoReady = true,
} = {}) {
  const state = {
    clientOptions: null,
    requests: [],
    creates: [],
    replies: [],
    gets: [],
    closes: [],
    dispatcherOptions: null,
    handlers: null,
    wsOptions: null,
    wsStartArgs: null,
    wsStarted: false,
    wsClosed: false,
    ws: null,
    dispatcher: null,
  }

  const defaultCreate = () => ({
    code: 0,
    msg: 'ok',
    data: { message_id: `om-sent-${state.creates.length}` },
  })
  const defaultReply = () => ({
    code: 0,
    msg: 'ok',
    data: { message_id: `om-reply-${state.replies.length}` },
  })
  const defaultGet = (args) => ({
    code: 0,
    msg: 'ok',
    data: {
      items: [{
        message_id: args.path.message_id,
        body: { content: JSON.stringify({ text: 'quoted' }) },
      }],
    },
  })

  class Client {
    constructor(options) {
      state.clientOptions = options
      this.im = {
        v1: {
          message: {
            create: async (args) => {
              state.creates.push(args)
              if (onCreate) return onCreate(args, state.creates.length, state)
              return defaultCreate()
            },
            reply: async (args) => {
              state.replies.push(args)
              if (onReply) return onReply(args, state.replies.length, state)
              return defaultReply()
            },
            get: async (args) => {
              state.gets.push(args)
              if (onGet) return onGet(args, state.gets.length, state)
              return defaultGet(args)
            },
          },
        },
      }
    }

    async request(args) {
      state.requests.push(args)
      if (onRequest) return onRequest(args, state)
      if (botInfo !== undefined) return botInfo
      return { code: 0, msg: 'ok', bot: { open_id: 'bot-open', app_name: 'Test Bot' } }
    }
  }

  class EventDispatcher {
    constructor(options) {
      state.dispatcherOptions = options
    }

    register(handlers) {
      state.handlers = handlers
      state.dispatcher = this
      return this
    }
  }

  class WSClient {
    constructor(options) {
      state.wsOptions = options
      state.ws = this
    }

    start(args) {
      state.wsStarted = true
      state.wsStartArgs = args
      if (onStart) {
        const result = onStart(args, state)
        if (result && typeof result.then === 'function') {
          return result.then(() => {
            if (autoReady) queueMicrotask(() => state.wsOptions?.onReady?.())
          })
        }
      }
      if (autoReady) queueMicrotask(() => state.wsOptions?.onReady?.())
      return Promise.resolve()
    }

    close(args) {
      state.wsClosed = true
      state.closes.push(args)
      if (onClose) return onClose(args, state)
      return Promise.resolve()
    }
  }

  const sdk = {
    Client,
    EventDispatcher,
    WSClient,
    Domain: Object.freeze({
      Feishu: 'https://open.feishu.cn',
      Lark: 'https://open.larksuite.com',
    }),
  }

  return {
    sdk,
    state,
    loadSdk: async () => sdk,
  }
}

export function makeRuntime({
  config = {},
  logger = silentLogger(),
  state = createMemoryState(),
  fakeOptions = {},
  sendInput = () => {},
  now,
  sleep,
  quoteTimeoutMs = 50,
  replyTimeoutMs,
} = {}) {
  const fake = createFakeSdk(fakeOptions)
  const runtime = createRuntime({
    config: baseConfig(config),
    logger,
    sendInput,
    state,
    loadSdk: fake.loadSdk,
    ...(now ? { now } : {}),
    ...(sleep ? { sleep } : {}),
    quoteTimeoutMs,
    ...(replyTimeoutMs === undefined ? {} : { replyTimeoutMs }),
  })
  return { runtime, fake, logger, state }
}

export async function startHarness(t, {
  config = {},
  logger = silentLogger(),
  state = createMemoryState(),
  fakeOptions = {},
  sendInput,
  now,
  sleep,
  quoteTimeoutMs = 50,
  replyTimeoutMs,
} = {}) {
  const core = []
  const { runtime, fake } = makeRuntime({
    config,
    logger,
    state,
    fakeOptions,
    sendInput: sendInput ?? ((text) => core.push(text)),
    now,
    sleep,
    quoteTimeoutMs,
    replyTimeoutMs,
  })
  t.after(() => runtime.stop())
  await runtime.start()
  return { runtime, fake, core, logger, state }
}

export function mention(openId = 'bot-open', key = '@_user_1') {
  return { key, name: 'Bot', id: { open_id: openId } }
}

export function receiveEvent({
  messageId = 'om-1',
  chatId = 'oc-chat',
  chatType = 'p2p',
  text = 'hello',
  content,
  mentions = [],
  senderId = 'ou-user',
  senderType = 'user',
  messageType = 'text',
  threadId,
  parentId,
  rootId,
} = {}) {
  const message = {
    message_id: messageId,
    chat_id: chatId,
    chat_type: chatType,
    message_type: messageType,
    content: content ?? JSON.stringify({ text }),
  }
  if (mentions.length > 0) message.mentions = mentions
  if (threadId) message.thread_id = threadId
  if (parentId) message.parent_id = parentId
  if (rootId) message.root_id = rootId
  return {
    sender: { sender_type: senderType, sender_id: { open_id: senderId } },
    message,
  }
}

export function groupEvent(overrides = {}) {
  const customMentions = Object.hasOwn(overrides, 'mentions')
  return receiveEvent({
    chatType: 'group',
    mentions: customMentions ? overrides.mentions : [mention()],
    ...overrides,
  })
}

export function emit(fake, event) {
  const handler = fake.state.handlers?.['im.message.receive_v1']
  if (!handler) throw new Error('fake dispatcher has no im.message.receive_v1 handler')
  return handler(event)
}

export function waitFor(check, timeout = 1_000, interval = 5) {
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

export function delay(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
