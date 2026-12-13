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

export function createFakeSession({
  id = 'session-main',
  cwd = '/tmp/dsh-imi-acceptance',
  origin = 'main',
  clock,
} = {}) {
  const events = []
  let seq = 0
  let appending = false

  const session = {
    header: { id, cwd, origin, createdAt: clock?.now?.() ?? 0 },
    get id() { return id },
    events,
    onEvent: null,
    append(type, data, { time } = {}) {
      if (appending) throw new Error('fake session: append reentered')
      appending = true
      try {
        const event = { seq: ++seq, type, time: time ?? clock.now(), data }
        events.push(event)
        session.onEvent?.(session, event)
        return event
      } finally {
        appending = false
      }
    },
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
