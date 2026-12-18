// QQ backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback through the start context. The
// backend imports no core runtime module, and the platform SDK is imported
// lazily inside `imi_backend_start` (via `createQqBot`), so this module loads
// even when the SDK is not installed.

import { parseConfig } from './config.js'
import { createQqBot, verifyCredentials, type QqLogger } from './platform.js'
import { createRuntime, type Runtime } from './runtime.js'

export interface BackendContext {
  logger: QqLogger
  input: (text: string) => unknown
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
  if (runtime || starting) throw new Error('dsh-imi qq: backend already started')

  starting = true
  try {
    const parsed = parseConfig(config)
    // Bad credentials fail the plugin load; network trouble is logged and left to the SDK's retries.
    await verifyCredentials(parsed.appId, parsed.appSecret, logger)
    const next = createRuntime({ config: parsed, logger, input, createBot: createQqBot })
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

export async function imi_backend_send(text: string): Promise<boolean> {
  if (!runtime) return false
  return runtime.send(text)
}
