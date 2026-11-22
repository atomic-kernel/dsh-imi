// Deterministic virtual clock for acceptance tests.
// All machine timers and session `now` hooks must use this clock; tests must
// never rely on real setTimeout/sleep.

/** Let queued promise jobs (send chain, input FIFO) settle without real time. */
export async function settleMicrotasks(rounds = 24) {
  for (let i = 0; i < rounds; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve()
  }
}

export function createClock({ start = 1000 } = {}) {
  let now = start
  let seq = 0
  const timers = new Map()
  const fired = []

  function nextDue(limit = now) {
    let due
    for (const [handle, timer] of timers) {
      if (timer.at > limit) continue
      if (due === undefined || timer.at < due.timer.at
          || (timer.at === due.timer.at && handle < due.handle)) {
        due = { handle, timer }
      }
    }
    return due
  }

  const clock = {
    now: () => now,
    setTimeout(fn, ms) {
      const handle = ++seq
      const delay = Number.isFinite(ms) && ms > 0 ? ms : 0
      timers.set(handle, { at: now + delay, fn, delay })
      return handle
    },
    clearTimeout(handle) {
      timers.delete(handle)
    },
    /** Fire all timers due within `ms`, in (due time, insertion) order. */
    advance(ms) {
      const target = now + Math.max(0, Number(ms) || 0)
      for (;;) {
        const due = nextDue(target)
        if (due === undefined) break
        timers.delete(due.handle)
        now = due.timer.at
        fired.push({ handle: due.handle, at: now, delay: due.timer.delay })
        try {
          due.timer.fn()
        } catch (error) {
          // Surface timer callback failures to the test instead of swallowing.
          clock.errors.push(error)
        }
      }
      now = target
      return fired.length
    },
    /** Force-run a still-pending handle (used to prove stale callbacks are no-ops). */
    forceFire(handle) {
      const timer = timers.get(handle)
      if (timer === undefined) return false
      timers.delete(handle)
      timer.fn()
      return true
    },
    pending: () => timers.size,
    fired,
    errors: [],
  }
  return clock
}
