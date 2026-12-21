// Minimal Cordis-like context and session for acceptance tests.
// Events are synchronous (as in DSH's session/event broadcast); listener errors
// are captured so the test can assert no production handler threw.

import type { Logger, PressureView, SessionRef } from '../../src/host.js'
import type { FakeClock } from './acceptance-clock.js'

/** dispatch 捕获的 listener 异常（测试据此断言没有 production handler 抛错）。 */
export interface FakeListenerError {
  name: string
  error: unknown
}

/** ctx.on 注册的监听器：dispatch 原样透传参数；waterfall 形态为 (req, next)。 */
export type FakeListener = (...args: unknown[]) => unknown

/** projection/tokenMeter 既可给固定值，也可给按 session 计算的函数。 */
export interface FakeCtxOptions {
  projection?: PressureView | ((session: SessionRef, keys: string[]) => PressureView | undefined)
  tokenMeter?: PressureView | ((session: SessionRef) => PressureView | undefined)
  logger?: Logger
}

/** 假 ctx 的事件面 + machine 读 ctx 的两个投影服务（其余宿主服务由 acceptance-host 叠加）。 */
export interface FakeCtx {
  logger: Logger | undefined
  on(name: string, fn: FakeListener, options?: { prepend?: boolean }): () => void
  dispatch(name: string, ...args: unknown[]): void
  /** Cordis waterfall approximation: listener(req, next). */
  waterfall(name: string, request: unknown, finalNext?: (req: unknown) => unknown): Promise<unknown>
  listeners(name: string): FakeListener[]
  hasListener(name: string): boolean
  errors: FakeListenerError[]
  sessionProjections: { snapshot(session: SessionRef, keys: string[]): PressureView | undefined }
  tokenMeter: { contextPressure(session: SessionRef): PressureView | undefined }
}

export function createFakeCtx({ projection, tokenMeter, logger }: FakeCtxOptions = {}): FakeCtx {
  const handlers = new Map<string, FakeListener[]>()
  const errors: FakeListenerError[] = []

  function list(name: string): FakeListener[] {
    return handlers.get(name) ?? []
  }

  const ctx: FakeCtx = {
    logger,
    on(name, fn, options) {
      const entries = list(name)
      if (options?.prepend === true) entries.unshift(fn)
      else entries.push(fn)
      handlers.set(name, entries)
      return () => {
        const index = entries.indexOf(fn)
        if (index !== -1) entries.splice(index, 1)
      }
    },
    dispatch(name, ...args) {
      for (const fn of [...list(name)]) {
        try {
          fn(...args)
        } catch (error) {
          errors.push({ name, error })
        }
      }
    },
    /** Cordis waterfall approximation: listener(req, next). */
    waterfall(name, request, finalNext = () => undefined) {
      const chain = [...list(name)]
      const invoke = (index: number, req: unknown): unknown => {
        if (index >= chain.length) return finalNext(req)
        return chain[index](req, () => invoke(index + 1, req))
      }
      // answerer / 链尾按宿主合同返回 promise（fake 不校验，交给调用方 await）。
      return invoke(0, request) as Promise<unknown>
    },
    listeners: (name) => [...list(name)],
    hasListener: (name) => list(name).length > 0,
    errors,
    sessionProjections: {
      snapshot(session, keys) {
        if (typeof projection === 'function') return projection(session, keys)
        if (projection && typeof projection === 'object') return projection
        return { values: {} }
      },
    },
    tokenMeter: {
      contextPressure(session) {
        if (typeof tokenMeter === 'function') return tokenMeter(session)
        return tokenMeter
      },
    },
  }
  return ctx
}

/** fake session 追加的事件（seq = 数组下标，与真实宿主 `seq = log.length` 同口径）。 */
export interface FakeSessionEvent {
  seq: number
  type: string
  time: number
  data: unknown
}

/** fake session 的事件回调（onEvent 由 harness/host 接到 ctx.dispatch('session/event')）。 */
export type FakeSessionListener = (session: FakeSession, event: FakeSessionEvent) => void

export interface FakeSessionOptions {
  id?: string
  cwd?: string
  origin?: string
  clock?: FakeClock
  /** initialEvents（seed 复制）自带 seq；追加从 events.length 续编。 */
  events?: FakeSessionEvent[]
  header?: Partial<SessionRef['header']>
  inheritedEventCount?: number
}

/** 假会话：SessionRef 只读面 + 同步 append（事件即时广播给 onEvent）。 */
export interface FakeSession extends SessionRef {
  header: SessionRef['header'] & { id: string }
  events: FakeSessionEvent[]
  inheritedEventCount: number
  onEvent: FakeSessionListener | null
  append(type: string, data?: unknown, options?: { time?: number }): FakeSessionEvent
  snapshotEvents(): FakeSessionEvent[]
}

export function createFakeSession({
  id = 'session-main',
  cwd = '/tmp/dsh-imi-acceptance',
  origin = 'main',
  clock,
  events: initialEvents,
  header: headerOverrides = {},
  inheritedEventCount = 0,
}: FakeSessionOptions = {}): FakeSession {
  // 事件 seq 与真实宿主同口径：从 0 连续（seq = 数组下标）。
  // initialEvents（seed 复制）自带 seq，追加从 events.length 续编。
  const events: FakeSessionEvent[] = initialEvents !== undefined ? [...initialEvents] : []
  let appending = false

  // append 内回调 session.onEvent：显式注解避免自引用推断（ts7022/7023）。
  const session: FakeSession = {
    header: { id, cwd, origin, createdAt: clock?.now?.() ?? 0, ...headerOverrides },
    get id() { return id },
    events,
    inheritedEventCount,
    onEvent: null,
    append(type, data, { time } = {}) {
      if (appending) throw new Error('fake session: append reentered')
      appending = true
      try {
        // 未传 time 时与旧行为一致直接读 clock（没有 clock 则抛 TypeError，既有 fail-fast）。
        const event = { seq: events.length, type, time: time ?? clock!.now(), data }
        events.push(event)
        session.onEvent?.(session, event)
        return event
      } finally {
        appending = false
      }
    },
    snapshotEvents() { return [...events] },
  }
  return session
}

/** L1 最小 agent：只有身份/状态（machine 的 attachMainAgent 只读 id/status/session）。 */
export interface FakeAgentIdentity {
  session: FakeSession | undefined
  status: string
  id: string
}

export function createFakeAgent({ session, status = 'idle' }: { session?: FakeSession; status?: string } = {}): FakeAgentIdentity {
  return {
    session,
    status,
    id: session?.header?.id ?? 'agent-main',
    // L1 only needs identity/status; L2 FakeHost decorates this with
    // steer/followup/cancel/model methods in acceptance-host.ts.
  }
}
