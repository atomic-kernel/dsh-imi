// Shared waitFor for L4 black-box tests.
//
// One implementation instead of the per-file copies. The timeout error can
// carry a `describe()` snapshot so callers can dump their state (for the
// bubble log: the bubbles actually received).

export function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 10, describe } = {}) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      let matched = false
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
