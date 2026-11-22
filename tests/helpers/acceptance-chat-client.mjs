// Minimal fake-tui NDJSON protocol client for the L3 real-chain smoke.
// Uses the same protocol helpers as the server/backend; no production import
// beyond the backend's protocol module (tests only).

import net from 'node:net'

import {
  createLineDecoder,
  encode,
  req,
} from '../../backends/fake-tui/src/protocol/index.mjs'

function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

export async function connectChat({ host, port, requestTimeoutMs = 10_000 } = {}) {
  let socket
  let decoder
  let seq = 0
  let closed = false
  const pending = new Map()
  const events = []
  const listeners = new Set()

  await new Promise((resolve, reject) => {
    socket = net.connect({ host, port })
    socket.setEncoding('utf8')
    socket.setNoDelay(true)
    socket.once('connect', resolve)
    socket.once('error', reject)
  })

  function settlePending(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }

  decoder = createLineDecoder((frame) => {
    if (!frame || typeof frame !== 'object') return
    if (frame.t === 'res') {
      const entry = pending.get(frame.rid)
      if (entry === undefined) return
      pending.delete(frame.rid)
      clearTimeout(entry.timer)
      if (frame.ok) entry.resolve(frame.data ?? {})
      else entry.reject(Object.assign(
        new Error(frame.err?.message ?? 'chat request failed'),
        { code: frame.err?.code ?? 'REQUEST_FAILED' },
      ))
      return
    }
    if (frame.t !== 'evt') return
    const event = { event: frame.e, data: frame.data }
    events.push(event)
    for (const listener of [...listeners]) {
      try { listener(event) } catch { /* test listener failures surface via wait */ }
    }
  })

  socket.on('data', (chunk) => {
    try { decoder.push(chunk) } catch (error) {
      settlePending(error)
      socket.destroy()
    }
  })
  socket.on('error', (error) => {
    if (!closed) settlePending(error)
  })
  socket.on('close', () => {
    if (closed) return
    settlePending(Object.assign(new Error('chat connection closed'), { code: 'CONNECTION_CLOSED' }))
  })

  function request(type, data) {
    if (closed) return Promise.reject(new Error('chat client closed'))
    const rid = `p${++seq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(rid)) return
        pending.delete(rid)
        reject(Object.assign(new Error(`chat request timed out: ${type}`), { code: 'TIMEOUT' }))
      }, requestTimeoutMs)
      pending.set(rid, { resolve, reject, timer })
      try {
        socket.write(encode(req(rid, type, data)))
      } catch (error) {
        pending.delete(rid)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  async function waitForEvent(predicate, { timeoutMs = 30_000, fromIndex = 0 } = {}) {
    for (const event of events.slice(fromIndex)) {
      if (predicate(event)) return event
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(listener)
        reject(new Error('chat event wait timed out'))
      }, timeoutMs)
      const listener = (event) => {
        let matched = false
        try { matched = predicate(event) } catch { matched = false }
        if (!matched) return
        clearTimeout(timer)
        listeners.delete(listener)
        resolve(event)
      }
      listeners.add(listener)
    })
  }

  return {
    host,
    port,
    request,
    events,
    waitForEvent,
    async close() {
      if (closed) return
      closed = true
      settlePending(Object.assign(new Error('chat client closed'), { code: 'CLOSED' }))
      socket.destroy()
    },
  }
}

/** Poll history until a bot message matches. Uses groups.open, no event race. */
export async function waitForBotMessage(client, groupId, predicate, {
  username = 'dshbot', timeoutMs = 30_000, intervalMs = 100,
} = {}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await client.request('groups.open', { groupId, limit: 200 })
    const found = (last.messages ?? []).find(message =>
      message.senderUsername === username
      && predicate(message),
    )
    if (found !== undefined) return found
    await sleep(intervalMs)
  }
  const tail = (last?.messages ?? []).slice(-5).map(message => ({
    sender: message.senderUsername,
    text: message.text,
  }))
  throw new Error(`bot message wait timed out; tail=${JSON.stringify(tail)}`)
}

export async function waitFor(predicate, { timeoutMs = 30_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error('wait timed out')
}
