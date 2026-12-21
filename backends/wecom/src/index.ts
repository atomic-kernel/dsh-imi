// WeCom backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback and the `stage` stager through
// the start context. The backend imports no core runtime module, and the
// platform SDK is imported lazily inside `imi_backend_start` (via
// `createWecomClient`), so this module loads even when the SDK is not installed.

import type { Bubble, StageFn } from '../../../src/backends.js'
import { parseBackendConfig } from './config.js'
import { createWecomClient, type WecomLogger } from './platform.js'
import { createRuntime, type Runtime } from './runtime.js'

export interface BackendContext {
  logger: WecomLogger
  /** 入站回调（合同 §2）：一次用户气泡 = 一次调用；quote 是被引用消息的气泡，不加 `> `。 */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** 入站文件暂存（合同 §16）：解密后的下载流原样交给核心落盘。 */
  stage: StageFn
}

let runtime: Runtime | null = null
let starting = false

export async function imi_backend_start(config: unknown, context?: BackendContext): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  if (typeof logger?.info !== 'function' || typeof logger.warn !== 'function') {
    throw new Error('imi_backend_start: missing context.logger')
  }
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (typeof context?.stage !== 'function') throw new Error('imi_backend_start: missing context.stage')
  if (runtime || starting) throw new Error('dsh-imi wecom: backend already started')

  starting = true
  try {
    const parsed = parseBackendConfig(config) // bad config or credentials fail the plugin load
    const next = createRuntime({ config: parsed, logger, input, stage: context.stage, createClient: createWecomClient })
    try {
      await next.start() // a missing SDK fails here
      runtime = next
    } catch (error) {
      await next.stop()
      throw error
    }
  } finally {
    starting = false
  }
}

export async function imi_backend_stop(): Promise<void> {
  const current = runtime
  runtime = null // later sends observe "not running" at once
  await current?.stop()
}

/** One logical bubble (contract §1): the runtime sends its parts in order, media included. */
export async function imi_backend_send(bubble: Bubble): Promise<boolean> {
  if (!runtime) return false
  return runtime.send(bubble)
}
