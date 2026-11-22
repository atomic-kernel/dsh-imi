// Minimal TUI TCP client: NDJSON requests/events over one connection.

import net from 'node:net'
import readline from 'node:readline'
import {
  createLineDecoder,
  encode,
  parseAddress,
  req,
} from '../../../src/protocol/index.mjs'

export class ChatConnection {
  constructor(address) {
    this.host = address.host
    this.port = address.port
    this.pending = new Map()
    this.handlers = new Set()
    this.closeHandlers = new Set()
    this.rid = 0
    this.closed = false
  }

  async connect() {
    this.socket = net.connect({ host: this.host, port: this.port })
    this.socket.setEncoding('utf8')
    this.socket.setNoDelay(true)
    const decoder = createLineDecoder((frame) => this.#onFrame(frame))
    this.socket.on('data', (chunk) => {
      try {
        decoder.push(chunk)
      } catch (error) {
        this.#failAll(error)
        this.close(error.message)
      }
    })
    this.socket.on('error', (error) => {
      this.#failAll(error)
      this.close(error.message)
    })
    this.socket.on('close', () => this.close('连接已关闭'))
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve)
      this.socket.once('error', reject)
    })
    return this
  }

  #onFrame(frame) {
    if (frame.t === 'res' && frame.rid != null && this.pending.has(frame.rid)) {
      const { resolve, reject, timer } = this.pending.get(frame.rid)
      this.pending.delete(frame.rid)
      clearTimeout(timer)
      if (frame.ok) resolve(frame.data ?? {})
      else reject(Object.assign(new Error(frame.err?.message ?? '请求失败'), frame.err ?? {}))
      return
    }
    if (frame.t === 'evt') {
      for (const handler of this.handlers) handler(frame)
    }
  }

  #failAll(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.pending.clear()
  }

  request(type, data, timeoutMs = 8_000) {
    if (this.closed) return Promise.reject(new Error('连接已关闭'))
    const rid = `c${++this.rid}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(rid)) return
        this.pending.delete(rid)
        reject(new Error(`请求超时：${type}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(rid, { resolve, reject, timer })
      try {
        this.socket.write(encode(req(rid, type, data)))
      } catch (error) {
        this.pending.delete(rid)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  onEvent(handler) {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  onClose(handler) {
    this.closeHandlers.add(handler)
    return () => this.closeHandlers.delete(handler)
  }

  close(reason) {
    if (this.closed) return
    this.closed = true
    this.socket?.destroy()
    this.#failAll(new Error(reason ?? '连接已关闭'))
    for (const handler of this.closeHandlers) handler(reason ?? '连接已关闭')
  }
}

function ask(rl, question) {
  return new Promise((resolve) => rl.question(question, resolve))
}

/** Interactive login or registration; credentials can be pre-filled by CLI. */
export async function openSession({ server, user, pass, register, displayName }) {
  const address = parseAddress(server)
  const connection = await new ChatConnection(address).connect()
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    let username = user
    if (!username) username = (await ask(rl, '用户名: ')).trim()
    if (!username) throw new Error('用户名不能为空')

    if (register) {
      const name = displayName || (await ask(rl, '显示名: ')).trim()
      const password = pass || (await ask(rl, '密码: '))
      const result = await connection.request('auth.register', {
        username,
        displayName: name,
        password,
      })
      return { connection, ...result }
    }

    const password = pass || (await ask(rl, '密码: '))
    const result = await connection.request('auth.login', { username, password })
    return { connection, ...result }
  } catch (error) {
    connection.close(error.message)
    throw error
  } finally {
    rl.close()
  }
}
