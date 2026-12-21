// Shared waitFor for L4 black-box tests.
//
// One implementation instead of the per-file copies. The timeout error can
// carry a `describe()` snapshot so callers can dump their state (for the
// bubble log: the bubbles actually received).

export interface WaitOptions {
  timeoutMs?: number
  intervalMs?: number
  /** Optional state snapshot appended to the timeout error message. */
  describe?(): string
}

/** Resolves with the first truthy value of `predicate`; rejects on timeout or a throwing predicate. */
export function waitFor<T>(
  predicate: () => T,
  { timeoutMs = 15_000, intervalMs = 10, describe }: WaitOptions = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  return new Promise<T>((resolve, reject) => {
    const tick = () => {
      let matched: T | undefined
      try {
        matched = predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (matched) {
        resolve(matched)
        return
      }
      if (Date.now() >= deadline) {
        const detail = describe ? `\n${describe()}` : ''
        reject(new Error(`L4 wait timed out after ${timeoutMs}ms${detail}`))
        return
      }
      setTimeout(tick, intervalMs)
    }
    tick()
  })
}
