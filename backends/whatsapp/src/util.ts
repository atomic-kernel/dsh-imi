// 各模块共用的几个小工具：读取不可信的数据、描述错误、限时、可中止的等待。

/** 是不是普通的对象（不是 null、数组或其它类型）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 错误的简短描述，用于日志和错误信息；不假设 error 是 Error。 */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `promise` 在 `timeoutMs` 内没有结束时，以错误拒绝；被拒绝的值不是 Error 时包成 Error。 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`操作超过 ${timeoutMs}ms 没有完成`))
    }, timeoutMs)
    timer.unref?.()
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(reasonOf(error)))
      },
    )
  })
}

/** 等待 `ms`；`signal` 中止时提前结束。计时器不阻止进程退出。测试里注入虚拟时钟替身。 */
export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    signal?.addEventListener('abort', done, { once: true })
  })
}
