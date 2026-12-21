// QQ backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback through the start context. The
// backend imports no core runtime module, and the platform SDK is imported
// lazily inside `imi_backend_start` (via `createQqBot`), so this module loads
// even when the SDK is not installed.

import type { Bubble, StageFn } from '../../../src/backends.js'
import { parseConfig } from './config.js'
import { createQqBot, verifyCredentials, type QqLogger } from './platform.js'
import { createRuntime, type Runtime } from './runtime.js'

export interface BackendContext {
  logger: QqLogger
  /** 入站回调（合同 §2）：一次用户气泡 = 一次调用；quote 是被引用消息的气泡，不加 `> `。 */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** 入站媒体暂存（合同 §16）：入站文件的下载流经它由核心落盘，本 backend 自己不写磁盘。 */
  stage: StageFn
}

let runtime: Runtime | null = null
let starting = false

export async function imi_backend_start(config: unknown, context?: BackendContext): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  const stage = context?.stage
  if (typeof logger?.info !== 'function' || typeof logger.warn !== 'function') {
    throw new Error('imi_backend_start: missing context.logger')
  }
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (typeof stage !== 'function') throw new Error('imi_backend_start: missing context.stage')
  if (runtime || starting) throw new Error('dsh-imi qq: backend already started')

  starting = true
  try {
    const parsed = parseConfig(config)
    // Bad credentials fail the plugin load; network trouble is logged and left to the SDK's retries.
    await verifyCredentials(parsed.appId, parsed.appSecret, logger)
    const next = createRuntime({ config: parsed, logger, input, stage, createBot: createQqBot })
    try {
      await next.start()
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
  runtime = null // later sends observe "not running" immediately
  await current?.stop()
}

/** 一条逻辑气泡（合同 §1 / §16）：部件按序发出，文字分段，每个图片 / 文件各成一条消息；媒体发不出去时原位换成占位文字继续。 */
export async function imi_backend_send(bubble: Bubble): Promise<boolean> {
  if (!runtime) return false
  return runtime.send(bubble)
}
