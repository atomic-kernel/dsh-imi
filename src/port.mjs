// 核心输入端口。backend 通过相对路径 import { imi_core_input } 调用。
//
// - 一次用户气泡 = 一次 imi_core_input(text)；
// - 未绑定/已解绑/非字符串：logger.warn + 忽略，绝不向 backend 抛；
// - handler 同步抛错或异步 reject：捕获并 warn，不冒泡；
// - 不打印消息正文。

let binding = null
// Keep the last logger so late calls after unbind can still warn (the port
// outlives the plugin during teardown).
let lastLogger = null

function warn(message) {
  try {
    lastLogger?.warn?.(message)
  } catch {
    // A logging failure must never reach the backend.
  }
}

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Bind the core input handler. Internal to foundation; not exported by package.
 * @param {(text: string) => unknown} handler
 * @param {object} logger - ctx.logger
 * @returns {() => void} idempotent unbind
 */
export function bindCoreInput(handler, logger) {
  if (typeof handler !== 'function') throw new TypeError('dsh-imi: core input handler must be a function')
  if (binding !== null) throw new Error('dsh-imi: core input already bound')
  const own = { handler }
  binding = own
  lastLogger = logger ?? lastLogger
  return function unbind() {
    if (binding === own) binding = null
  }
}

/**
 * Backend-facing entry point. Async and always resolves (never rejects);
 * handler failures are logged. Backends may `void imi_core_input(text)`.
 * @param {string} text - one user bubble after backend filtering/quote assembly.
 * @returns {Promise<void>}
 */
export async function imi_core_input(text) {
  if (typeof text !== 'string') {
    warn('dsh-imi: imi_core_input expects a string; ignored')
    return
  }
  const current = binding
  if (current === null) {
    warn('dsh-imi: imi_core_input before bind/after unbind; ignored')
    return
  }
  try {
    await current.handler(text)
  } catch (error) {
    warn(`dsh-imi: core input failed: ${reasonOf(error)}`)
  }
}
