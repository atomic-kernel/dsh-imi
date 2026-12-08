// Shared helpers for WeChat backend tests: no network, no global core binding.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseBackendConfig } from '../src/config.mjs'
import { createRuntime } from '../src/runtime.mjs'
import { writeTokenFile } from '../src/state.mjs'

export function silentLogger() {
  const entries = []
  const push = (level) => (...args) => entries.push({ level, args })
  return {
    entries,
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  }
}

export async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-wechat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitFor(check, timeout = 2_000, interval = 5) {
  const started = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error('waitFor timeout')
    await delay(interval)
  }
}

export function codedError(code, message = code) {
  return Object.assign(new Error(message), { code })
}

export async function writeCredentials(tokenFile, overrides = {}) {
  return writeTokenFile(tokenFile, {
    botToken: 'tok-secret',
    botId: 'bot-1',
    accountId: 'bot-1',
    ownerUserId: 'owner-1',
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    loggedInAt: '2026-12-07T00:00:00.000Z',
    ...overrides,
  })
}

export function createFakeState(initial = {}) {
  const saves = []
  let current = {
    getUpdatesBuf: typeof initial.getUpdatesBuf === 'string' ? initial.getUpdatesBuf : '',
    seen: Array.isArray(initial.seen) ? [...initial.seen] : [],
  }
  return {
    saves,
    get current() {
      return current
    },
    async load() {
      return { getUpdatesBuf: current.getUpdatesBuf, seen: [...current.seen] }
    },
    async save(snapshot) {
      current = {
        getUpdatesBuf: typeof snapshot?.getUpdatesBuf === 'string' ? snapshot.getUpdatesBuf : '',
        seen: Array.isArray(snapshot?.seen) ? [...snapshot.seen] : [],
      }
      saves.push({ ...current, seen: [...current.seen] })
    },
    async flush() {},
  }
}

/**
 * Tiny scripted getUpdates/sendText API. Batches are consumed in order; a
 * function is called and may throw/return a promise. After batches run out,
 * getUpdates waits until aborted (like a real long poll with no messages).
 */
export function createScriptedApi({
  batches = [],
  sendHandler,
  notifyStartHandler,
  notifyStopHandler,
} = {}) {
  let batchIndex = 0
  let sendIndex = 0
  const updatesCalls = []
  const sendCalls = []
  const notifyStartCalls = []
  const notifyStopCalls = []

  const api = {
    async getUpdates(args) {
      updatesCalls.push(args)
      if (batchIndex < batches.length) {
        const batch = batches[batchIndex]
        batchIndex += 1
        if (typeof batch === 'function') return batch(args)
        return { ret: 0, msgs: [], get_updates_buf: '', ...batch }
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(codedError('ABORTED', 'aborted'))
        if (args.signal?.aborted) {
          onAbort()
          return
        }
        args.signal?.addEventListener('abort', onAbort, { once: true })
      })
    },

    async sendText(args) {
      sendCalls.push(args)
      sendIndex += 1
      if (sendHandler) return sendHandler(args, sendIndex)
      return { ret: 0, clientId: args.clientId }
    },

    async notifyStart(args) {
      notifyStartCalls.push(args)
      if (notifyStartHandler) return notifyStartHandler(args)
      return { ret: 0 }
    },

    async notifyStop(args) {
      notifyStopCalls.push(args)
      if (notifyStopHandler) return notifyStopHandler(args)
      return { ret: 0 }
    },
  }

  return {
    api,
    updatesCalls,
    sendCalls,
    notifyStartCalls,
    notifyStopCalls,
  }
}

export function textMessage(overrides = {}) {
  const { text = 'hello', item_list, ...rest } = overrides
  return {
    message_id: 'm1',
    from_user_id: 'u1',
    to_user_id: 'bot-1',
    message_type: 1,
    seq: 1,
    create_time_ms: 1_000,
    context_token: 'ctx-1',
    ...rest,
    item_list: item_list ?? [{ type: 1, text_item: { text } }],
  }
}

export function msgBatch(msgs, getUpdatesBuf = '') {
  return { ret: 0, msgs, get_updates_buf: getUpdatesBuf }
}

/**
 * Start a runtime with temp credentials/state and a scripted API.
 * Returns the runtime plus all fakes so tests can assert on them.
 */
export async function startHarness(t, {
  allowedUsers = [],
  batches = [],
  sendHandler,
  notifyStartHandler,
  notifyStopHandler,
  sendInput,
  initialState = {},
  sendTimeoutMs = 500,
  longPollTimeoutMs = 50,
  retryBaseMs = 5,
  retryMaxMs = 20,
  maxConsecutiveFailures = 5,
  notifyStopTimeoutMs = 50,
  logger = silentLogger(),
} = {}) {
  const dir = await makeTempDir(t)
  const tokenFile = join(dir, 'wechat.json')
  const stateFile = join(dir, 'wechat-state.json')
  await writeCredentials(tokenFile)

  const state = createFakeState(initialState)
  const scripted = createScriptedApi({
    batches,
    sendHandler,
    notifyStartHandler,
    notifyStopHandler,
  })
  const config = parseBackendConfig({
    tokenFile,
    stateFile,
    allowedUsers,
    longPollTimeoutMs,
    sendTimeoutMs,
  })
  const core = []
  const runtime = createRuntime({
    config,
    logger,
    sendInput: sendInput ?? ((text) => core.push(text)),
    api: scripted.api,
    state,
    retryBaseMs,
    retryMaxMs,
    maxConsecutiveFailures,
    notifyStopTimeoutMs,
  })
  t.after(async () => {
    await runtime.stop()
  })
  await runtime.start()
  return { runtime, scripted, state, logger, core, dir, tokenFile, stateFile, config }
}
