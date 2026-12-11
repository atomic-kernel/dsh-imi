// Shared Telegram backend test helpers. All tests inject fake api/state/clock
// and never touch the network or the process-wide core input port.

import { createRuntime } from '../src/runtime.mjs'

export const BOT = Object.freeze({
  id: 777000,
  is_bot: true,
  username: 'dsh_test_bot',
  first_name: 'Dsh',
  last_name: 'Test',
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
    token: '123456:TESTTOKEN_abcdefghijklmnopqrstuvwxyz',
    botTokenEnv: 'DSH_IMI_TELEGRAM_BOT_TOKEN',
    allowedUsers: [],
    outboundQuote: 'none',
    stateFile: '/tmp/dsh-imi-telegram-test-state.json',
    baseUrl: 'https://api.telegram.org/',
    longPollTimeoutMs: 25_000,
    sendTimeoutMs: 100,
    sendLimitPerMinute: 15,
    ...overrides,
  }
}

export function abortedError() {
  return Object.assign(new Error('telegram request aborted'), { code: 'ABORTED' })
}

export function createFakeApi({
  bot = BOT,
  webhook = { url: '' },
  initial = [],
  getMeError,
  webhookError,
  updatesError,
  onUpdates,
  onSend,
} = {}) {
  const state = {
    getMeCalls: 0,
    webhookCalls: 0,
    getUpdatesCalls: [],
    sendCalls: [],
    aborted: false,
  }
  const pending = []
  let waiter = null

  function cleanup(entry) {
    entry.signal?.removeEventListener?.('abort', entry.onAbort)
  }

  function resolveWaiter(batch) {
    const entry = waiter
    waiter = null
    cleanup(entry)
    entry.resolve(batch)
  }

  const api = {
    async getMe() {
      state.getMeCalls += 1
      if (getMeError) throw getMeError
      return bot
    },

    async getWebhookInfo() {
      state.webhookCalls += 1
      if (webhookError) throw webhookError
      return webhook
    },

    async getUpdates({ offset, timeout, signal } = {}) {
      state.getUpdatesCalls.push({ offset, timeout })
      if (offset === -1) return Array.isArray(initial) ? initial : []
      if (updatesError) throw updatesError
      if (onUpdates) return onUpdates({ offset, timeout, signal, state })
      if (signal?.aborted) {
        state.aborted = true
        throw abortedError()
      }
      if (pending.length > 0) return pending.shift()
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal, onAbort: null }
        entry.onAbort = () => {
          state.aborted = true
          if (waiter === entry) waiter = null
          cleanup(entry)
          reject(abortedError())
        }
        signal?.addEventListener?.('abort', entry.onAbort, { once: true })
        waiter = entry
      })
    },

    async sendMessage(params) {
      // Keep the abort signal out of the stored snapshot: it is runtime
      // plumbing, not part of the Bot API payload.
      const { signal: _signal, ...payload } = params
      state.sendCalls.push(structuredClone(payload))
      if (onSend) return onSend(params, state)
      return { message_id: state.sendCalls.length, date: 0 }
    },
  }

  function pushUpdates(updates) {
    const batch = Array.isArray(updates) ? updates : [updates]
    if (waiter) resolveWaiter(batch)
    else pending.push(batch)
  }

  function close() {
    if (!waiter) return
    const entry = waiter
    waiter = null
    cleanup(entry)
    entry.reject(abortedError())
  }

  return { api, state, pushUpdates, close }
}

export function memoryState({ cursor = null, seen = [], initialLoad, saveError } = {}) {
  const state = {
    cursor,
    seen: [...seen],
    loadCalls: 0,
    saves: [],
    flushCalls: 0,
    saveError: saveError ?? null,
  }
  const store = {
    async load() {
      state.loadCalls += 1
      if (initialLoad) return initialLoad()
      return { cursor: state.cursor, seen: [...state.seen] }
    },
    async save(next) {
      if (state.saveError) throw state.saveError
      state.saves.push({ cursor: next.cursor, seen: [...next.seen] })
      state.cursor = next.cursor
      state.seen = [...next.seen]
    },
    async flush() {
      state.flushCalls += 1
    },
  }
  return { state, store }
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

export function makeFixture({
  config,
  apiOptions,
  api: injectedApi,
  stateOptions,
  state: injectedState,
  clock,
  logger = silentLogger(),
  sendInput,
  runtimeOptions = {},
} = {}) {
  const core = []
  const fakeApi = injectedApi ?? createFakeApi(apiOptions)
  const fakeState = injectedState ?? memoryState(stateOptions)
  const runtime = createRuntime({
    config: baseConfig(config),
    logger,
    sendInput: sendInput ?? ((text) => core.push(text)),
    api: fakeApi.api ?? fakeApi,
    state: fakeState.store ?? fakeState,
    ...(clock ? { now: clock.now, sleep: clock.sleep } : {}),
    retryBaseMs: runtimeOptions.retryBaseMs ?? 1,
    retryMaxMs: runtimeOptions.retryMaxMs ?? 2,
    stopWaitMs: runtimeOptions.stopWaitMs ?? 100,
    maxRateLimitRetries: runtimeOptions.maxRateLimitRetries ?? 3,
    replyTimeoutMs: runtimeOptions.replyTimeoutMs,
  })
  return { runtime, api: fakeApi, state: fakeState, core, logger }
}

export async function startFixture(t, options = {}) {
  const fixture = makeFixture(options)
  await fixture.runtime.start()
  t.after(async () => {
    await fixture.runtime.stop()
  })
  return fixture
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

export function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

export function mentionEntity(text, username = BOT.username) {
  const token = `@${username}`
  const offset = text.toLowerCase().indexOf(token.toLowerCase())
  if (offset === -1) throw new Error('mentionEntity: token not found')
  return { type: 'mention', offset, length: token.length }
}

export function botCommandEntity(text) {
  return { type: 'bot_command', offset: 0, length: text.length }
}

export function privateUpdate({
  updateId = 1,
  messageId = 1,
  chatId = 500,
  fromId = 1001,
  text = 'hello',
  message = {},
} = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: 0,
      chat: { id: chatId, type: 'private' },
      from: { id: fromId, is_bot: false, first_name: 'User' },
      ...(text === null ? {} : { text }),
      ...message,
    },
  }
}

export function groupUpdate({
  updateId = 2,
  messageId = 2,
  chatId = -100500,
  chatType = 'group',
  fromId = 2001,
  text = `@${BOT.username} hi`,
  entities,
  message = {},
} = {}) {
  const chosenText = message.text ?? text
  const chosenEntities = message.entities
    ?? entities
    ?? (typeof chosenText === 'string' && chosenText.toLowerCase().includes(`@${BOT.username}`)
      ? [mentionEntity(chosenText)]
      : [])
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: 0,
      chat: { id: chatId, type: chatType },
      from: { id: fromId, is_bot: false, first_name: 'Group User' },
      ...(chosenText === null ? {} : { text: chosenText }),
      entities: chosenEntities,
      ...message,
    },
  }
}
