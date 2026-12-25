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
  sessionProjections: { getProjections(session: SessionRef, keys: string[]): PressureView | undefined }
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
      getProjections(session, keys) {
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
  /** 旧宿主形态：只有 snapshotEvents（gated 回退路径），无 readEvents/readonlyView。 */
  preFork?: boolean
}

/** fork 数据视图（宿主 ReadonlySessionData 的 fake 形状）。 */
export interface FakeSessionView {
  header: { id?: string; cwd?: string; createdAt?: number; parentSession?: string; agentPreset?: string }
  inheritedEventCount: number
  readEvents(): Promise<readonly ForkEventLike[]>
  fork(childId: string, options: { at: number; meta?: Record<string, unknown> }): Promise<unknown>
}

/** 假会话：SessionRef 只读面 + 同步 append（事件即时广播给 onEvent）。
 *  live 读取走 readEvents()（宿主新接口）；snapshotEvents 保留（旧宿主 gated 回退路径，
 *  pre-fork 形态的会话只有它）。 */
export interface FakeSession extends SessionRef {
  header: SessionRef['header'] & { id: string }
  events: FakeSessionEvent[]
  inheritedEventCount: number
  onEvent: FakeSessionListener | null
  append(type: string, data?: unknown, options?: { time?: number }): FakeSessionEvent
  readEvents?(): Promise<FakeSessionEvent[]>
  snapshotEvents(): FakeSessionEvent[]
  readonlyView?(): FakeSessionView
}

export function createFakeSession({
  id = 'session-main',
  cwd = '/tmp/dsh-imi-acceptance',
  origin = 'main',
  clock,
  events: initialEvents,
  header: headerOverrides = {},
  inheritedEventCount = 0,
  preFork = false,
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
    ...(preFork ? {} : {
      readEvents() { return Promise.resolve([...events]) },
      readonlyView() {
        return {
          header: session.header,
          inheritedEventCount,
          readEvents: () => session.readEvents?.() ?? Promise.resolve([...events]),
          fork: (childId: string, options: { at: number; meta?: Record<string, unknown> }) =>
            fakeFork({ id, events, header: session.header }, childId, options),
        }
      },
    }),
  }
  return session
}

/**
 * fake fork：复刻宿主 buildForkSeed 形状（前缀 [0..at] + session/end-seed{inherited:true}
 * + 前缀停在开轮内时合成 step/end/turn/end{forked}），返回带完整子日志的数据视图。
 * at 越界（含空日志的 -1）或 seq 与下标不符时抛（宿主 buildForkCreation 的
 * INVALID_BOUNDARY 合同同款）。
 */
/** fakeFork 可接受的最小事件形状（FamilyEvent/BuilderEvent/FakeSessionEvent 都结构兼容）。 */
export type ForkEventLike = { seq: number; type: string; time: number; data?: unknown }

const numberField = (data: unknown, key: string): number | undefined => {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const value = (data as Record<string, unknown>)[key]
    return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
  }
  return undefined
}

export function fakeFork(
  source: { id: string; events: readonly ForkEventLike[]; header: { cwd?: string } },
  childId: string,
  { at, meta }: { at: number; meta?: Record<string, unknown> },
): Promise<FakeSessionView> {
  const events = source.events
  if (!Number.isSafeInteger(at) || at < 0 || at >= events.length || events[at]!.seq !== at) {
    return Promise.reject(Object.assign(
      new Error(`fork boundary ${String(at)} does not match a contiguous event seq in session "${source.id}"`),
      { name: 'SessionForkError', code: 'INVALID_BOUNDARY' },
    ))
  }
  const prefix = events.slice(0, at + 1).map(event => ({ ...event }))
  const last = prefix.at(-1)!
  const seed: ForkEventLike[] = [
    ...prefix,
    { type: 'session/end-seed', seq: prefix.length, time: last.time, data: { inherited: true } },
  ]
  // 前缀停在开轮内 → 合成闭合（step/end + turn/end{forked}；无悬空工具调用的简化版）。
  let openTurn: number | undefined
  let openStep: number | undefined
  for (const event of prefix) {
    if (event.type === 'turn/start') openTurn = numberField(event.data, 'turn')
    else if (event.type === 'turn/end') { openTurn = undefined; openStep = undefined }
    else if (event.type === 'step/start') openStep = numberField(event.data, 'step')
    else if (event.type === 'step/end') openStep = undefined
  }
  if (openTurn !== undefined) {
    if (openStep !== undefined) {
      seed.push({ type: 'step/end', seq: seed.length, time: last.time, data: { turn: openTurn, step: openStep } })
    }
    seed.push({
      type: 'turn/end', seq: seed.length, time: last.time,
      data: { turn: openTurn, reason: { kind: 'forked' } },
    })
  }
  const header = {
    id: childId,
    cwd: (meta?.cwd === undefined ? source.header.cwd : String(meta.cwd)) ?? '/tmp/dsh-imi-acceptance',
    createdAt: Date.now(),
    ...(meta?.parentSession !== undefined ? { parentSession: String(meta.parentSession) } : {}),
    ...(meta?.agentPreset !== undefined ? { agentPreset: String(meta.agentPreset) } : {}),
  }
  const view: FakeSessionView = {
    header,
    inheritedEventCount: at + 1,
    readEvents: () => Promise.resolve(seed.map(event => ({ ...event }))),
    fork: (grandchildId, options) => fakeFork({ id: childId, events: seed, header }, grandchildId, options),
  }
  return Promise.resolve(view)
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
