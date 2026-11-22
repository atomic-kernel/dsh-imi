// Shared test helpers for the fake-tui backend/server/TUI tests.

import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createLineDecoder,
  encode,
  req,
} from '../src/protocol/index.mjs'
import { createChatServer } from '../app/chat-server/src/server.mjs'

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

export async function makeTempDataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-fake-tui-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

export async function startTestServer(t, options = {}) {
  const dataDir = options.dataDir ?? (await makeTempDataDir(t))
  const logger = options.logger ?? silentLogger()
  const server = await createChatServer({ port: 0, dataDir, logger })
  t.after(async () => {
    await server.stop()
    if (!options.dataDir) await rm(dataDir, { recursive: true, force: true })
  })
  return { server, dataDir, logger }
}

export class PlainClient {
  constructor(port) {
    this.port = port
    this.pending = new Map()
    this.waiters = []
    this.events = []
    this.rid = 0
    this.closed = false
  }

  async connect() {
    this.socket = net.connect({ host: '127.0.0.1', port: this.port })
    this.socket.setEncoding('utf8')
    const decoder = createLineDecoder((frame) => this.#onFrame(frame))
    this.socket.on('data', (chunk) => {
      try {
        decoder.push(chunk)
      } catch (error) {
        this.close(error)
      }
    })
    this.socket.on('error', () => {})
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve)
      this.socket.once('error', reject)
    })
    return this
  }

  #onFrame(frame) {
    if (frame.t === 'res' && frame.rid != null && this.pending.has(frame.rid)) {
      const { resolve, reject } = this.pending.get(frame.rid)
      this.pending.delete(frame.rid)
      if (frame.ok) resolve(frame.data ?? {})
      else reject(Object.assign(new Error(frame.err?.message ?? '请求失败'), frame.err ?? {}))
      return
    }
    if (frame.t === 'evt') {
      this.events.push(frame)
      for (const waiter of [...this.waiters]) {
        if (waiter.event !== frame.e) continue
        this.waiters.splice(this.waiters.indexOf(waiter), 1)
        waiter.resolve(frame.data)
      }
    }
  }

  request(type, data, timeout = 4000) {
    if (this.closed) return Promise.reject(new Error('connection closed'))
    const rid = `r${++this.rid}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(rid)) return
        this.pending.delete(rid)
        reject(new Error(`timeout: ${type}`))
      }, timeout)
      timer.unref?.()
      this.pending.set(rid, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.socket.write(encode(req(rid, type, data)))
    })
  }

  nextEvent(event, timeout = 3000) {
    const index = this.events.findIndex((frame) => frame.e === event)
    if (index !== -1) return Promise.resolve(this.events.splice(index, 1)[0].data)
    return new Promise((resolve, reject) => {
      const waiter = { event, resolve }
      this.waiters.push(waiter)
      const timer = setTimeout(() => {
        const at = this.waiters.indexOf(waiter)
        if (at !== -1) this.waiters.splice(at, 1)
        reject(new Error(`timeout waiting event: ${event}`))
      }, timeout)
      timer.unref?.()
      const original = waiter.resolve
      waiter.resolve = (value) => {
        clearTimeout(timer)
        original(value)
      }
    })
  }

  close(error) {
    if (this.closed) return
    this.closed = true
    this.socket?.destroy()
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve = () => {}
    }
    for (const { reject } of this.pending.values()) reject(error ?? new Error('connection closed'))
    this.pending.clear()
  }
}

export async function register(client, username, displayName, password) {
  return client.request('auth.register', { username, displayName, password })
}

export async function login(client, username, password) {
  return client.request('auth.login', { username, password })
}

export async function makeUser(port, username, displayName = '用户' + username, password = 'pass1234') {
  const client = await new PlainClient(port).connect()
  const result = await register(client, username, displayName, password)
  return { client, ...result }
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitFor(check, timeout = 4000, interval = 20) {
  const started = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error('waitFor timeout')
    await delay(interval)
  }
}

/** Fake transport client used to test the runtime without network I/O. */
export function createFakeClient({ onSend } = {}) {
  const state = {
    handlers: null,
    started: false,
    stopped: false,
    sends: [],
    pending: [],
  }

  function record(call) {
    state.sends.push(call)
    if (onSend) {
      const result = onSend(call, state)
      if (result !== undefined) return result
    }
    return Promise.resolve({ id: `srv-${state.sends.length}` })
  }

  const client = {
    start() {
      state.started = true
    },
    stop() {
      state.stopped = true
      for (const entry of state.pending.splice(0)) entry.reject(Object.assign(new Error('stopped'), { code: 'STOPPED' }))
    },
    sendGroup(groupId, text, replyTo) {
      return record({ kind: 'group', groupId, text, replyTo })
    },
    sendDm(conversationId, text, replyTo) {
      return record({ kind: 'dm', conversationId, text, replyTo })
    },
  }

  function factory(options) {
    state.handlers = options.handlers
    return client
  }

  return { factory, state }
}

export function emitReady(fake, account = { id: 'bot-1', username: 'dshbot', displayName: '机器人' }) {
  fake.state.handlers.onReady(account)
}

export function emitGroup(fake, message = {}) {
  fake.state.handlers.onMessage({
    id: 'm1',
    groupId: 'g1',
    senderId: 'u1',
    senderUsername: 'alice',
    senderName: '爱丽丝',
    text: '@dshbot hi',
    mentions: ['bot-1'],
    replyTo: null,
    ...message,
  })
}

export function emitDm(fake, data = {}) {
  fake.state.handlers.onDirectMessage({
    conversation: { id: 'dm_1', peer: { id: 'u2', username: 'bob', displayName: '鲍勃' } },
    message: {
      id: 'd1',
      senderId: 'u2',
      senderUsername: 'bob',
      senderName: '鲍勃',
      text: 'hello',
      mentions: [],
      replyTo: null,
    },
    ...data,
  })
}
