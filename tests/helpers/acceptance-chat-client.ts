// Minimal fake-tui NDJSON protocol client for the L3 real-chain smoke.
// Uses the same protocol helpers as the server/backend; no production import
// beyond the backend's protocol module (tests only).

import net from 'node:net'

import {
  createLineDecoder,
  encode,
  req,
} from '../../dist/backends/fake-tui/src/protocol/index.js'
import type {
  EvtFrame, Group, GroupMessage, LineDecoder, ResFrame,
} from '../../backends/fake-tui/src/protocol/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/** 服务器广播的一帧事件（frame.e / frame.data 原样）。 */
export interface ChatEvent {
  event: string
  data: unknown
}

/** 一个在途请求的结算句柄（超时定时器 + resolve/reject）。 */
interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

/** 连接后的聊天客户端（fake-tui NDJSON 协议）。 */
export interface ChatClient {
  host: string
  port: number
  /** groups.create / groups.open 之外的方法返回服务器原始 data。 */
  request(type: 'groups.create', data?: unknown): Promise<{ group: Group }>
  request(type: 'groups.open', data?: unknown): Promise<{ messages?: GroupMessage[] }>
  request(type: string, data?: unknown): Promise<unknown>
  events: ChatEvent[]
  waitForEvent(
    predicate: (event: ChatEvent) => boolean,
    options?: { timeoutMs?: number; fromIndex?: number },
  ): Promise<ChatEvent>
  close(): Promise<void>
}

export async function connectChat({
  host, port, requestTimeoutMs = 10_000,
}: { host: string; port: number; requestTimeoutMs?: number }): Promise<ChatClient> {
  // connect promise resolve 时两者均已赋值（socket 在回调里赋值，decoder 在 await 之后直接赋值）。
  let socket!: net.Socket
  let decoder: LineDecoder
  let seq = 0
  let closed = false
  const pending = new Map<string, PendingRequest>()
  const events: ChatEvent[] = []
  const listeners = new Set<(event: ChatEvent) => void>()

  await new Promise((resolve, reject) => {
    socket = net.connect({ host, port })
    socket.setEncoding('utf8')
    socket.setNoDelay(true)
    socket.once('connect', resolve)
    socket.once('error', reject)
  })

  function settlePending(error: unknown): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }

  decoder = createLineDecoder((raw) => {
    if (!raw || typeof raw !== 'object') return
    // 服务器只回 res/evt 帧（协议 ResFrame / EvtFrame）；其它形状按旧行为忽略。
    const frame = raw as ResFrame | EvtFrame
    if (frame.t === 'res') {
      // rid 为 null 的非应答帧没有在途请求：与旧行为（get(null) → undefined → return）一致。
      if (frame.rid === null) return
      const entry = pending.get(frame.rid)
      if (entry === undefined) return
      pending.delete(frame.rid)
      clearTimeout(entry.timer)
      if (frame.ok) entry.resolve(frame.data ?? {})
      else {
        entry.reject(Object.assign(
          new Error(frame.err?.message ?? 'chat request failed'),
          { code: frame.err?.code ?? 'REQUEST_FAILED' },
        ))
      }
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
    // setEncoding('utf8') 后 data 回调拿到的是 string（net 的类型仍标 Buffer）。
    try { decoder.push(chunk as unknown as string) } catch (error) {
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

  function request(type: 'groups.create', data?: unknown): Promise<{ group: Group }>
  function request(type: 'groups.open', data?: unknown): Promise<{ messages?: GroupMessage[] }>
  function request(type: string, data?: unknown): Promise<unknown> {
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

  async function waitForEvent(
    predicate: (event: ChatEvent) => boolean,
    { timeoutMs = 30_000, fromIndex = 0 }: { timeoutMs?: number; fromIndex?: number } = {},
  ): Promise<ChatEvent> {
    for (const event of events.slice(fromIndex)) {
      if (predicate(event)) return event
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(listener)
        reject(new Error('chat event wait timed out'))
      }, timeoutMs)
      const listener = (event: ChatEvent) => {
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
export async function waitForBotMessage(
  client: ChatClient,
  groupId: string,
  predicate: (message: GroupMessage) => boolean,
  {
    username = 'dshbot', timeoutMs = 30_000, intervalMs = 100,
  }: { username?: string; timeoutMs?: number; intervalMs?: number } = {},
): Promise<GroupMessage> {
  const deadline = Date.now() + timeoutMs
  let last: { messages?: GroupMessage[] } | undefined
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

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 30_000, intervalMs = 100 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error('wait timed out')
}
