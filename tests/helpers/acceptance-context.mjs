// Minimal Cordis-like context and session for acceptance tests.
// Events are synchronous (as in DSH's session/event broadcast); listener errors
// are captured so the test can assert no production handler threw.

export function createFakeCtx({ projection, tokenMeter, logger } = {}) {
  const handlers = new Map()
  const errors = []

  function list(name) {
    return handlers.get(name) ?? []
  }

  const ctx = {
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
      const invoke = (index, req) => {
        if (index >= chain.length) return finalNext(req)
        return chain[index](req, () => invoke(index + 1, req))
      }
      return invoke(0, request)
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

export function createFakeSession({
  id = 'session-main',
  cwd = '/tmp/dsh-imi-acceptance',
  origin = 'main',
  clock,
  events: initialEvents,
  header: headerOverrides = {},
  inheritedEventCount = 0,
} = {}) {
  // 事件 seq 与真实宿主同口径：从 0 连续（seq = 数组下标）。
  // initialEvents（seed 复制）自带 seq，追加从 events.length 续编。
  const events = initialEvents !== undefined ? [...initialEvents] : []
  let appending = false

  const session = {
    header: { id, cwd, origin, createdAt: clock?.now?.() ?? 0, ...headerOverrides },
    get id() { return id },
    events,
    inheritedEventCount,
    onEvent: null,
    append(type, data, { time } = {}) {
      if (appending) throw new Error('fake session: append reentered')
      appending = true
      try {
        const event = { seq: events.length, type, time: time ?? clock.now(), data }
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

export function createFakeAgent({ session, status = 'idle' } = {}) {
  return {
    session,
    status,
    id: session?.header?.id ?? 'agent-main',
    // L1 only needs identity/status; L2 FakeHost decorates this with
    // steer/followup/cancel/model methods in acceptance-host.mjs.
  }
}
