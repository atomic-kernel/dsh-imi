// WeCom backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback through the start context. The
// backend imports no core runtime module, and the platform SDK is imported
// lazily inside `imi_backend_start` (via `createWecomClient`), so this module
// loads even when the SDK is not installed.

import { parseBackendConfig } from './config.js'
import { createWecomClient, type WecomLogger } from './platform.js'
import { createRuntime, type Runtime } from './runtime.js'

export interface BackendContext {
  logger: WecomLogger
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
  if (runtime || starting) throw new Error('dsh-imi wecom: backend already started')

  starting = true
  try {
    const parsed = parseBackendConfig(config) // bad config or credentials fail the plugin load
    const next = createRuntime({ config: parsed, logger, input, createClient: createWecomClient })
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

export async function imi_backend_send(text: string): Promise<boolean> {
  if (!runtime) return false
  return runtime.send(text)
}
