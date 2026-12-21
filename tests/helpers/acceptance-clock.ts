// Deterministic virtual clock for acceptance tests.
// All machine timers and session `now` hooks must use this clock; tests must
// never rely on real setTimeout/sleep.

/** Let queued promise jobs (send chain, input FIFO) settle without real time. */
export async function settleMicrotasks(rounds = 24): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve()
  }
}

/** 已触发的 timer 记录（advance 按 (due time, insertion) 顺序记录）。 */
export interface FiredTimer {
  handle: number
  at: number
  delay: number
}

/**
 * 虚拟时钟（machine 的 Clock 注入面 + 测试控制面）。timer 句柄是递增整数，
 * 测试可用 forceFire(handle) 证明过期回调是 no-op。
 */
export interface FakeClock {
  now(): number
  setTimeout(fn: () => void, ms: number): number
  clearTimeout(handle: number): void
  /** Fire all timers due within `ms`, in (due time, insertion) order. */
  advance(ms: number): number
  /** Force-run a still-pending handle (used to prove stale callbacks are no-ops). */
  forceFire(handle: number): boolean
  pending(): number
  fired: FiredTimer[]
  /** timer 回调抛出的错误（advance 不吞错，由调用方检查）。 */
  errors: unknown[]
}

interface PendingTimer {
  at: number
  fn: () => void
  delay: number
}

export function createClock({ start = 1000 }: { start?: number } = {}): FakeClock {
  let now = start
  let seq = 0
  const timers = new Map<number, PendingTimer>()
  const fired: FiredTimer[] = []

  function nextDue(limit = now): { handle: number; timer: PendingTimer } | undefined {
    let due: { handle: number; timer: PendingTimer } | undefined
    for (const [handle, timer] of timers) {
      if (timer.at > limit) continue
      if (due === undefined || timer.at < due.timer.at
          || (timer.at === due.timer.at && handle < due.handle)) {
        due = { handle, timer }
      }
    }
    return due
  }

  // advance 内引用 clock.errors：显式注解避免自引用推断（ts7022/7023）。
  const clock: FakeClock = {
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
